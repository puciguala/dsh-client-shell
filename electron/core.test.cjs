const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { createServer } = require('node:http');
const { networkInterfaces, tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { WebSocketServer } = require('ws');
const { createCore } = require('./core.cjs');
const { normalizeHttpEndpoint, pairingHeader } = require('./core-endpoints.cjs');

function profile(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-node-core-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'state.json');
}

test('Endpoint policy and pairing cookie scope match the native core', async () => {
  for (const input of ['localhost.', 'a.LOCALHOST...', '127.1', '0x7f000001', '[::1]', '[::ffff:127.0.0.1]']) {
    assert.throws(() => normalizeHttpEndpoint(input), /回环/);
  }
  for (const input of ['http://user:pass@host', 'http://host/?', 'http://host/#', 'ws://host']) {
    assert.throws(() => normalizeHttpEndpoint(input), /请输入/);
  }
  assert.equal(normalizeHttpEndpoint(' host:3081/dsh/// '), 'http://host:3081/dsh');
  const signal = new AbortController().signal;
  const endpoint = 'http://192.168.31.238:3081';
  const args = { hostId: 'id', endpoint, cookieName: 'dsh-auth-cDaG4rxayY0KoNtvQeQJr22HzbJOq0TqWsN5YYB4bEA' };
  const requested = [];
  const mobile = { ...args, cookieName: 'dsh_mobile_token' };
  assert.equal(await pairingHeader((value) => { requested.push(value); return value.cookieName === args.cookieName ? 'fixture.token' : null; }, 'id', endpoint, signal), `${args.cookieName}=fixture.token`);
  assert.deepEqual(requested, [args, mobile]);
  assert.equal(await pairingHeader(({ cookieName }) => cookieName === mobile.cookieName ? 'fixture.mobile' : null, 'id', endpoint, signal), 'dsh_mobile_token=fixture.mobile');
  assert.equal(await pairingHeader(() => 'fixture.token', 'id', endpoint, signal), `${args.cookieName}=fixture.token; dsh_mobile_token=fixture.token`);
  for (const raw of ['', 'a=b; c=d', 'fixture\n', 'a b', 'ü', 'x'.repeat(4097)]) {
    assert.equal(await pairingHeader(() => raw, 'id', endpoint, signal), null);
  }
  for (const other of ['https://192.168.31.238:3081', 'http://192.168.31.238:8080']) {
    assert.notEqual(await pairingHeader(() => 'fixture.token', 'id', other, signal), `${args.cookieName}=fixture.token`);
  }
});

test('Core persists a new identity immediately and does not replace malformed stored data', async (t) => {
  const path = profile(t);
  const core = createCore(path);
  const identity = await core.call('get_client_identity');
  assert.match(identity.clientId, /^[\da-f-]{36}$/);
  assert.deepEqual(JSON.parse(readFileSync(path)).hosts, []);
  core.close();
  const reopened = createCore(path);
  assert.deepEqual(await reopened.call('get_client_identity'), identity);
  reopened.close();
  writeFileSync(path, '{not valid');
  assert.throws(() => createCore(path), /无法读取连接管理数据/);
  assert.equal(readFileSync(path, 'utf8'), '{not valid');
});

const ip = Object.values(networkInterfaces()).flat().find((item) => item?.family === 'IPv4' && !item.internal)?.address;
const hostId = '501bd648-9aba-40a7-8184-d3f139230abf';
const otherHostId = 'f4536ea4-e95e-4f91-a6e0-1b5187b5588e';

async function until(check, reason) {
  const deadline = Date.now() + 5500;
  while (Date.now() < deadline) {
    if (check()) return;
    await delay(20);
  }
  assert.fail(reason);
}

test('Legacy store, paired navigation, WS identity, ACK/dedup and reconnect work over actual sockets', {
  skip: !ip && 'Host policy requires a non-loopback fixture address', timeout: 20_000,
}, async (t) => {
  const path = profile(t);
  const clientId = 'fixture-legacy-client';
  const token = 'fixture.saved-cookie';
  const backup = createServer((req, res) => {
    if (!backupOnline) return res.writeHead(503).end();
    res.end(JSON.stringify({ hostId, hostName: 'Backup', protocolVersion: 1, tcpPort: backup.address().port }));
  });
  let backupOnline = false;
  let routeHostId = hostId;
  let bypass = false;
  const primary = createServer((req, res) => {
    if (req.url !== '/dsh/_dsh-bridge/discover') return res.writeHead(404).end();
    if (!bypass && req.headers.cookie !== cookie) return res.writeHead(401).end();
    res.end(JSON.stringify({ hostId: routeHostId, hostName: 'Paired fixture', protocolVersion: 1, tcpPort: primary.address().port }));
  });
  const wss = new WebSocketServer({ server: primary });
  const peers = [];
  let welcomeHostId = hostId;
  wss.on('connection', (socket, request) => {
    const peer = { socket, request, messages: [] };
    peers.push(peer);
    socket.on('message', (raw) => {
      const msg = JSON.parse(raw);
      peer.messages.push(msg);
      if (msg.type === 'hello') socket.send(JSON.stringify({ type: 'welcome', hostId: welcomeHostId, protocolVersion: 1 }));
    });
  });
  t.after(() => {
    for (const { socket } of peers) socket.terminate();
    wss.close();
    for (const server of [primary, backup]) { server.closeAllConnections(); server.close(); }
  });
  await Promise.all([primary, backup].map((server) => once(server.listen(0, ip), 'listening')));
  const origin = `http://${ip}:${primary.address().port}`;
  const endpoint = `${origin}/dsh`;
  const alternate = `http://${ip}:${backup.address().port}`;
  const cookieName = `dsh-auth-${createHash('sha256').update(origin.slice('http://'.length)).digest('base64url')}`;
  const cookie = `${cookieName}=${token}`;
  writeFileSync(path, JSON.stringify({ clientId, clientName: 'Legacy name', hosts: [{
    hostId, hostName: 'Legacy Host', endpoint: alternate, source: 'tailscale', protocolVersion: 1,
    tcpPort: primary.address().port, online: true, lastError: 'stale', lastSeen: null, clientName: 'Legacy name',
    endpoints: [
      { url: alternate, source: 'tailscale', lastVerifiedAt: '1' },
      { url: `${endpoint}/`, source: 'lan' },
      { url: 'http://[::ffff:127.0.0.1]:3081', source: 'lan', lastVerifiedAt: '1' },
    ],
  }] }));
  let paired = false;
  const events = [], cookieRequests = [];
  const core = createCore(path, {
    onEvent: (event, payload) => events.push({ event, payload }),
    pairingCookie: (args) => { cookieRequests.push(args); return paired && args.endpoint === endpoint && args.cookieName === cookieName ? token : null; },
  });
  t.after(() => core.close());
  const call = core.call;
  const [saved] = await call('list_hosts');
  assert.equal(saved.online, false);
  assert.equal(saved.lastError, null);
  assert.equal(saved.displayName, null);
  assert.equal(saved.lastUsedAt, null);
  assert.equal(saved.endpoint, endpoint);
  assert.deepEqual(saved.endpoints.map((ep) => ep.url), [endpoint, alternate]);
  assert.deepEqual(await call('get_preferences'), {
    clientId, clientName: 'Legacy name', lastHostId: null, closeToTray: false, autoCheckUpdates: false, reopenLastHost: false,
  });

  await assert.rejects(call('validate_and_save_host', { endpoint }), /要求配对/);
  const manual = await call('validate_and_save_host', { endpoint, expectedHostId: `{${hostId.toUpperCase()}}`, displayName: '  Fixture alias  ' });
  assert.equal(manual.displayName, 'Fixture alias');
  assert.equal(manual.endpoints[0].lastVerifiedAt, null);
  assert.equal(manual.source, 'lan');
  assert.deepEqual(await call('resolve_workspace', { hostId }), { hostName: 'Fixture alias', clientId, url: `${endpoint}/` });
  const target = { hostId, sessionId: 'one&hostId=two ⚙' };
  await assert.rejects(call('resolve_workspace', target), /没有已配对/);
  backupOnline = true;
  await assert.rejects(call('validate_and_save_host', { endpoint: alternate, expectedHostId: otherHostId }), /另一个 Host/);
  assert.equal(new URL((await call('resolve_workspace', target)).url).origin, alternate);
  paired = true;
  routeHostId = otherHostId;
  assert.equal(new URL((await call('resolve_workspace', target)).url).origin, alternate);
  routeHostId = hostId;
  const selected = new URL((await call('resolve_workspace', target)).url);
  assert.equal(selected.origin, origin);
  assert.deepEqual([...selected.searchParams], [['dshOpenSession', target.sessionId]]);
  assert.equal(new URL((await call('resolve_workspace', { ...target, currentUrl: `${alternate}/active` })).url).origin, alternate);
  assert.deepEqual(cookieRequests.find((args) => args.endpoint === endpoint), { hostId, endpoint, cookieName });

  // A wrong first welcome never authorizes notifications or puts the saved Host online.
  welcomeHostId = otherHostId;
  assert.equal(await call('connect_host', { hostId }), null);
  await until(() => peers.length === 1 && peers[0].socket.readyState === peers[0].socket.CLOSED, 'bad welcome was not rejected');
  assert.equal(events.some(({ event, payload }) => event === 'host-status' && payload.online), false);
  welcomeHostId = hostId;
  await until(() => peers.length === 2 && peers[1].messages.some((msg) => msg.type === 'heartbeat'), 'no accepted reconnect/heartbeat');
  const first = peers[1];
  assert.equal(first.request.url, `/dsh/_dsh-bridge/ws?clientId=${clientId}`);
  assert.equal(first.request.headers.origin, origin);
  assert.equal(first.request.headers.cookie, cookie);
  assert.deepEqual(first.messages[0], {
    type: 'hello', protocolVersion: 1, expectedHostId: hostId, clientId, clientName: 'Legacy name',
    platform: { darwin: 'macos', win32: 'windows' }[process.platform] ?? process.platform,
    appVersion: require('../package.json').version,
  });
  assert.ok(events.some(({ event, payload }) => event === 'host-status' && payload.online && payload.lastError === null));
  const notice = { type: 'round-finished', hostId, eventId: 'fixture:finished', sessionId: target.sessionId, sound: true };
  const post = (peer, event) => peer.socket.send(JSON.stringify(event));
  const ackCount = (peer) => peer.messages.filter((msg) => msg.type === 'ack' && msg.eventId === notice.eventId).length;
  post(first, notice);
  post(first, notice);
  post(first, { type: 'needs-attention', hostId, test: true });
  post(first, { type: 'endpoints-updated', hostId, lanAddresses: [] });
  await until(() => ackCount(first) === 2 && events.some(({ event }) => event === 'bridge-event'), 'events were not acknowledged/forwarded');
  const notifications = () => events.filter(({ event }) => event === 'notification');
  assert.deepEqual(notifications().map(({ payload }) => [payload.host.hostId, payload.event]), [
    [hostId, notice], [hostId, { type: 'needs-attention', hostId, test: true }],
  ]);

  const preferences = { clientName: ' Updated name ', closeToTray: true, autoCheckUpdates: true, reopenLastHost: true };
  await assert.rejects(call('save_preferences', { ...preferences, reopenLastHost: 'yes' }), /参数无效/);
  await call('save_preferences', preferences);
  await until(() => first.messages.some((msg) => msg.type === 'setClientName' && msg.clientName === 'Updated name'), 'name update not sent');
  await call('remember_opened_host', { hostId });
  const used = events.find(({ event }) => event === 'host-used')?.payload;
  assert.equal(used.hostId, hostId);
  assert.match(used.lastUsedAt, /^\d+$/);
  assert.equal((await call('get_preferences')).lastHostId, hostId);
  const stored = readFileSync(path, 'utf8');
  assert.equal(stored.includes(token), false);
  assert.equal(JSON.parse(stored).hosts[0].lastUsedAt, used.lastUsedAt);

  first.socket.close();
  await until(() => peers.length === 3 && peers[2].messages.some((msg) => msg.type === 'heartbeat'), 'connection did not reconnect');
  assert.equal(peers[2].messages[0].clientName, 'Updated name');
  post(peers[2], notice);
  await until(() => ackCount(peers[2]) === 1, 'replayed event was not acknowledged');
  assert.equal(notifications().length, 2, 'duplicate notification replayed after reconnect');
  post(peers[2], { ...notice, hostId: otherHostId });
  await until(() => peers[2].socket.readyState === peers[2].socket.CLOSED, 'mismatched event Host did not end the connection');
  assert.equal(ackCount(peers[2]), 1);
  await call('disconnect_host', { hostId });
  // A saved address may have been pending before the operator enabled passwordless LAN access.
  paired = false;
  bypass = true;
  await call('connect_host', { hostId });
  await until(() => peers.length === 4 && peers[3].messages.some((msg) => msg.type === 'heartbeat'), 'disconnect did not release the connection');
  assert.equal(peers[3].request.headers.cookie, undefined);
  assert.deepEqual(await call('forget_host', { hostId }), []);
  post(peers[3], { ...notice, eventId: 'after-forget' });
  await until(() => peers[3].socket.readyState === peers[3].socket.CLOSED, 'forget did not close the active connection');
  assert.equal(notifications().length, 2);
  assert.equal((await call('get_preferences')).lastHostId, null);
  core.close();
  await assert.rejects(call('list_hosts'), /已关闭/);
});
