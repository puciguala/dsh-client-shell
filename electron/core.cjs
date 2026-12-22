const { spawn } = require('node:child_process');
const { createInterface } = require('node:readline');

function startCore(binary, args, { onEvent, pairingCookie }) {
  const child = spawn(binary, args, { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
  const pending = new Map();
  let id = 0;
  let failure;

  function stopped(error) {
    failure ||= error;
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(failure);
    }
    pending.clear();
  }

  function send(value) {
    if (failure) return;
    child.stdin.write(`${JSON.stringify(value)}\n`);
  }

  child.once('error', stopped);
  child.stdin.on('error', stopped);
  child.once('exit', (code, signal) => stopped(new Error(`连接后台已退出（${code ?? signal}）`)));
  createInterface({ input: child.stdout, crlfDelay: Infinity }).on('line', (line) => {
    let reply;
    try { reply = JSON.parse(line); }
    catch {
      stopped(new Error('连接后台返回了无效数据'));
      child.kill();
      return;
    }
    if (reply?.method === 'pairing_cookie' && reply.requestId != null) {
      void Promise.resolve().then(() => pairingCookie(reply.args))
        .catch(() => null).then((result) => send({ requestId: reply.requestId, result }));
    } else if (typeof reply?.event === 'string') {
      onEvent(reply.event, reply.payload);
    } else {
      const item = pending.get(reply?.id);
      if (!item) return;
      clearTimeout(item.timer);
      pending.delete(reply.id);
      if (typeof reply.error === 'string') item.reject(new Error(reply.error));
      else item.resolve(reply.result);
    }
  });

  return {
    call(method, args = {}) {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        const requestId = ++id;
        const timer = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error('连接后台操作超时'));
        }, 60_000);
        pending.set(requestId, { resolve, reject, timer });
        send({ id: requestId, method, args });
      });
    },
    close() {
      child.stdin.end();
      child.kill();
    },
  };
}

module.exports = { startCore };
