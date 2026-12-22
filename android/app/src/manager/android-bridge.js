(() => {
  if (window !== window.top || location.origin !== 'https://appassets.androidplatform.net') return;
  const transport = window.__dshManagerTransport;
  if (!transport) return;
  const pending = new Map();
  const listeners = new Map();
  let nextId = 0;

  transport.onmessage = ({ data }) => {
    const message = JSON.parse(data);
    if (message.event) {
      for (const callback of listeners.get(message.event) ?? []) callback(message);
      return;
    }
    const reply = pending.get(message.id);
    if (!reply) return;
    pending.delete(message.id);
    if ('error' in message) reply.reject(new Error(message.error));
    else reply.resolve(message.result);
  };

  const invoke = (method, args = {}) => new Promise((resolve, reject) => {
    const id = ++nextId;
    pending.set(id, { resolve, reject });
    try { transport.postMessage(JSON.stringify({ id, method, args })); }
    catch (error) { pending.delete(id); reject(error); }
  });
  const listen = async (event, callback) => {
    if (!listeners.has(event)) listeners.set(event, new Set());
    const callbacks = listeners.get(event);
    callbacks.add(callback);
    return () => callbacks.delete(callback);
  };

  window.__DSH_MOBILE__ = Object.freeze({ core: Object.freeze({ invoke }), event: Object.freeze({ listen }) });
})();
