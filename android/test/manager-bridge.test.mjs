import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const code = readFileSync(new URL('../app/src/manager/android-bridge.js', import.meta.url), 'utf8');
function load(origin, main) {
  const sent = [];
  const transport = { postMessage: (message) => sent.push(JSON.parse(message)) };
  const window = { __dshManagerTransport: transport };
  window.top = main ? window : {};
  runInNewContext(code, { window, location: { origin } });
  return { bridge: window.__DSH_MOBILE__, transport, sent };
}

const origin = 'https://appassets.androidplatform.net';
assert.equal(load(origin, false).bridge, undefined);
assert.equal(load('https://other.example', true).bridge, undefined);

const { bridge, transport, sent } = load(origin, true);
const first = bridge.core.invoke('list_hosts');
const second = bridge.core.invoke('connect_host', { hostId: 'a' });
assert.deepEqual(sent.map(({ method, args }) => ({ method, args })), [
  { method: 'list_hosts', args: {} }, { method: 'connect_host', args: { hostId: 'a' } },
]);
const reply = (data) => transport.onmessage({ data: JSON.stringify(data) });
reply({ id: sent[1].id, error: 'offline' });
reply({ id: sent[0].id, result: [{ hostId: 'a' }] });
assert.equal((await first)[0].hostId, 'a');
await assert.rejects(second, /offline/);
const received = [];
const unlisten = await bridge.event.listen('host-status', ({ payload }) => received.push(payload));
reply({ event: 'host-status', payload: true });
unlisten();
reply({ event: 'host-status', payload: false });
assert.deepEqual(received, [true]);
