const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { once } = require('node:events');
const http = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { acceptUdpReply, probe, scan, tailscaleIpv4s } = require('./discovery.cjs');

const host = { hostId: '123e4567-e89b-12d3-a456-426614174000', hostName: 'fixture', protocolVersion: 1, tcpPort: 3081 };

test('UDP accepts only matching replies from eligible sources and deduplicates by address', () => {
  const nonce = 'f9d10947-99f7-4907-9240-c7175f1ed488';
  const source = '192.168.0.5';
  const found = new Map();
  function reply(fields, address = source, port = 3082, broadcast = false) {
    const bytes = Buffer.from(JSON.stringify({ ...host, type: 'discovered', nonce, ...fields }));
    acceptUdpReply(found, bytes, { address, port }, nonce, [source], broadcast);
  }
  reply({ nonce: host.hostId });
  reply({ nonce: null });
  reply({ protocolVersion: 2 });
  reply({ type: 'discover' });
  reply({ tcpPort: 3080 });
  reply({ hostId: 'not-a-uuid' });
  reply({ lanAddresses: ['::1'] });
  reply({ extra: 'x'.repeat(8192) });
  reply({}, source, 3081);
  reply({}, '192.168.0.6');
  reply({}, '127.0.0.2', 3082, true);
  assert.equal(found.size, 0);
  reply({ nonce: `{${nonce.toUpperCase()}}` });
  reply({ hostName: 'duplicate' });
  reply({}, '192.168.0.6', 3082, true);
  assert.deepEqual([...found], [
    [source, { ...host, lanAddresses: [] }],
    ['192.168.0.6', { ...host, lanAddresses: [] }],
  ]);
});

test('Tailscale includes self, deduplicates and sorts only CGNAT IPv4 nodes', () => {
  const self = { TailscaleIPs: ['100.64.0.1', 'fd00::1', '100.128.0.1'] };
  const running = { BackendState: 'Running', Self: self };
  assert.deepEqual(tailscaleIpv4s(running), ['100.64.0.1']);
  const status = {
    ...running,
    Peer: { fixture: { TailscaleIPs: ['100.64.0.1', '100.100.0.1', '100.80.0.2', '127.0.0.1', '100.63.255.255', null] } },
  };
  assert.deepEqual(tailscaleIpv4s(status), ['100.64.0.1', '100.80.0.2', '100.100.0.1']);
  assert.deepEqual(tailscaleIpv4s({ ...status, BackendState: 'Stopped' }), []);
});

async function serve(t, respond) {
  const server = http.createServer(respond);
  t.after(() => { server.closeAllConnections(); server.close(); });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

test('probe forwards the cookie only to the requested origin, validates discovery and caps the body', async (t) => {
  const payload = JSON.stringify(host).padEnd(8192);
  let redirected = false;
  const base = await serve(t, (request, response) => {
    switch (request.url) {
      case '/_dsh-bridge/discover':
        return request.headers.cookie === 'pair=fixture' ? response.end(payload) : response.writeHead(401).flushHeaders();
      case '/redirect/_dsh-bridge/discover':
        return response.writeHead(302, { Location: '/redirected' }).end();
      case '/redirected':
        redirected = true;
        return response.end(payload);
      case '/large/_dsh-bridge/discover':
        response.write(payload);
        return response.end(' ');
      default:
        return response.end(JSON.stringify({ ...host, lanAddresses: null }));
    }
  });
  assert.equal(await probe(base), null);
  assert.deepEqual(await probe(base, { cookie: 'pair=fixture' }), { ...host, lanAddresses: [] });
  await assert.rejects(probe(`${base}/redirect`, { cookie: 'pair=fixture' }), /HTTP 302 Found/);
  assert.equal(redirected, false);
  await assert.rejects(probe(`${base}/large`), /discovery response too large/);
  await assert.rejects(probe(`${base}/invalid`), /invalid discovery response/);
});

test('probe times out even while receiving chunks, and supports cancellation', { timeout: 5000 }, async (t) => {
  const controller = new AbortController();
  const base = await serve(t, (request, response) => {
    response.write(' ');
    const timer = setInterval(() => response.write(' '), 50);
    response.once('close', () => clearInterval(timer));
    if (request.url === '/cancel/_dsh-bridge/discover') controller.abort();
  });
  await assert.rejects(probe(base), { name: 'TimeoutError' });
  await assert.rejects(probe(`${base}/cancel`, { signal: controller.signal }), { name: 'AbortError' });
});

test('scan stops cleanly when aborted during a missing Tailscale CLI spawn', async (t) => {
  const path = process.env.PATH;
  process.env.PATH = join(tmpdir(), `missing-dsh-cli-${randomUUID()}`);
  t.after(() => {
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
  });
  const controller = new AbortController();
  const pending = scan({ signal: controller.signal });
  controller.abort(new Error('scan cancelled'));
  await assert.rejects(pending, /scan cancelled/);
});
