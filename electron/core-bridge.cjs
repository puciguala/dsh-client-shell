const WebSocket = require('ws');
const { systemTrust } = require('./core-endpoints.cjs');

function connectBridge({ endpoint, cookie, signal, hello, onWelcome, onEvent }) {
  const url = new URL(`${endpoint}/_dsh-bridge/ws`);
  const origin = url.origin;
  url.protocol = url.protocol === 'https:' ? 'wss:' : 'ws:';
  url.searchParams.set('clientId', hello.clientId);
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const socket = new WebSocket(url, {
      origin, headers: cookie ? { Cookie: cookie } : {}, maxPayload: 1024 * 1024, perMessageDeflate: false,
      agent: false, followRedirects: false, rejectUnauthorized: true,
      ca: url.protocol === 'wss:' ? systemTrust() : undefined,
    });
    let accepted = false;
    let finished = false;
    let heartbeat;
    let phase = setTimeout(() => finish(new Error('通知连接超时')), 4000);
    const abort = () => finish(signal.reason);
    function finish(error) {
      if (finished) return;
      finished = true;
      clearTimeout(phase);
      clearInterval(heartbeat);
      signal.removeEventListener('abort', abort);
      socket.terminate();
      if (error) reject(error);
      else resolve();
    }
    function send(event) {
      if (!finished && socket.readyState === WebSocket.OPEN) {
        socket.send(JSON.stringify(event), (error) => { if (error) finish(error); });
      }
    }
    signal.addEventListener('abort', abort, { once: true });
    socket.once('error', finish);
    socket.once('close', () => finish(accepted ? undefined : new Error('Host 未确认通知连接')));
    socket.once('open', () => {
      clearTimeout(phase);
      phase = setTimeout(() => finish(new Error('Host 未确认通知连接')), 4000);
      send(hello);
    });
    socket.on('message', (data, isBinary) => {
      if (finished) return;
      let event;
      try { if (!isBinary) event = JSON.parse(data.toString()); }
      catch (error) { if (!accepted) finish(error); return; }
      try {
        if (!accepted) {
          if (event?.type !== 'welcome' || event.hostId !== hello.expectedHostId || event.protocolVersion !== hello.protocolVersion) {
            throw new Error('Host 未通过通知连接身份校验');
          }
          accepted = true;
          clearTimeout(phase);
          const tick = () => send({ type: 'heartbeat' });
          heartbeat = setInterval(tick, 5000);
          onWelcome(send);
          tick();
        } else if (event && typeof event === 'object' && !Array.isArray(event)) {
          if (typeof event.hostId === 'string' && event.hostId !== hello.expectedHostId) {
            throw new Error('通知的 Host ID 与连接不匹配');
          }
          if (Object.hasOwn(event, 'eventId')) send({ type: 'ack', eventId: event.eventId });
          onEvent(event);
        }
      } catch (error) { finish(error); }
    });
  });
}

module.exports = { connectBridge };
