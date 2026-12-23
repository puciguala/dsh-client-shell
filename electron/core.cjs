const { createHash } = require('node:crypto');
const { isAbsolute } = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { version: appVersion } = require('../package.json');
const { PROTOCOL_VERSION, probe, scan } = require('./discovery.cjs');
const { connectBridge } = require('./core-bridge.cjs');
const { normalizeHttpEndpoint, normalizeUuid, pairingHeader, trim } = require('./core-endpoints.cjs');
const { choosePrimary, clientName, endpointPriority, isObject, isString, loadStore, maybeString, preferencesFrom, writeStore } = require('./core-store.cjs');

const now = () => String(Math.floor(Date.now() / 1000));

function argsOf(args, required, optional = []) {
  if (!isObject(args) || !required.every((key) => isString(args[key])) || !optional.every((key) => maybeString(args[key]))) {
    throw new Error('核心请求参数无效');
  }
  return args;
}

function cleanDisplayName(value) {
  const name = trim(value ?? '');
  if (/\p{Cc}/u.test(name) || [...name].length > 128) throw new Error('显示名称不能含有控制字符或超过 128 字');
  return name || null;
}

function record(info, endpoint, source, verified) {
  return {
    hostId: info.hostId, hostName: info.hostName, displayName: null, endpoint,
    endpoints: [{ url: endpoint, source, lastVerifiedAt: verified ? now() : null }],
    protocolVersion: info.protocolVersion, tcpPort: info.tcpPort, source, online: false, lastSeen: now(),
    lastUsedAt: null, lastError: null, clientName: '',
  };
}

function mergeHost(hosts, incoming) {
  const host = hosts.find(({ hostId }) => hostId === incoming.hostId);
  if (!host) {
    hosts.push(incoming);
    return;
  }
  if (incoming.endpoints.some((ep) => ep.lastVerifiedAt !== null)) host.hostName = incoming.hostName;
  if (incoming.displayName !== null) host.displayName = incoming.displayName;
  host.lastSeen = incoming.lastSeen;
  for (const ep of incoming.endpoints) {
    const existing = host.endpoints.find(({ url }) => url === ep.url);
    if (!existing) host.endpoints.push(ep);
    else {
      if (endpointPriority(ep.source) < endpointPriority(existing.source)) existing.source = ep.source;
      if (ep.lastVerifiedAt !== null) existing.lastVerifiedAt = ep.lastVerifiedAt;
    }
  }
  choosePrimary(host);
}

async function probeOrUnavailable(endpoint, options) {
  try { return await probe(endpoint, options); }
  catch { return undefined; } // null specifically means 401 (pairing required).
}

function createCore(statePath, { onEvent = () => {}, pairingCookie = () => null } = {}) {
  if (!isAbsolute(statePath)) throw new Error('连接管理数据路径必须为绝对路径');
  let store = loadStore(statePath);
  let discovered = [];
  const closed = new AbortController();
  const connections = new Map();
  const seenEvents = new Set();
  const savedHost = (id) => store.hosts.find(({ hostId }) => hostId === id);
  const getIdentity = () => ({ clientId: store.clientId, clientName: store.clientName });
  const getPreferences = () => ({ ...getIdentity(), ...store.preferences, lastHostId: store.lastHostId });
  const emit = (event, payload) => { if (!closed.signal.aborted) onEvent(event, payload); };

  // All mutations commit synchronously, after any network awaits, so a failed write leaves the old store active.
  function persist(edit) {
    const next = structuredClone(store);
    edit(next);
    writeStore(statePath, next);
    store = next;
  }

  async function discover(signal) {
    const { verified, pending, tailscale } = await scan({ signal });
    signal.throwIfAborted();
    const confirmedLan = new Set(verified.flatMap(([host]) => host.lanAddresses.map((ip) =>
      JSON.stringify([host.hostId, `http://${ip}:${host.tcpPort}`]))));
    const found = [];
    for (const [candidates, isVerified] of [[verified, true], [pending, false]]) {
      for (const [info, endpoint, source] of candidates) {
        mergeHost(found, record(info, normalizeHttpEndpoint(endpoint), source, isVerified));
      }
    }
    const updates = [];
    const suggestions = found.filter((host) => {
      const saved = savedHost(host.hostId);
      if (!saved) return true;
      const accepted = [];
      // An unverified UDP reply cannot replace a saved route on its own.
      host.endpoints = host.endpoints.filter((ep) => {
        if (ep.lastVerifiedAt !== null || saved.endpoints.some(({ url }) => url === ep.url) ||
            confirmedLan.has(JSON.stringify([host.hostId, ep.url]))) {
          accepted.push(ep);
          return false;
        }
        return true;
      });
      if (accepted.length) updates.push({ ...host, endpoints: accepted });
      choosePrimary(host);
      return host.endpoints.length > 0;
    });
    if (updates.length) persist((next) => { for (const host of updates) mergeHost(next.hosts, host); });
    discovered = suggestions;
    return { hosts: store.hosts, discovered, tailscale };
  }

  async function saveManual(args, signal) {
    const displayName = cleanDisplayName(args.displayName);
    const endpoint = normalizeHttpEndpoint(args.endpoint);
    const expected = trim(args.expectedHostId ?? '');
    const hostId = normalizeUuid(expected);
    if (expected && !hostId) throw new Error('Host ID 必须是 UUID');
    const info = await probe(endpoint, { signal });
    signal.throwIfAborted();
    if (info && hostId && hostId !== info.hostId) throw new Error('该地址属于另一个 Host');
    if (!info && !hostId) throw new Error('此地址要求配对。请填入主机「桥接管理」里的 Host ID，再打开 DSH 完成配对。');
    const url = new URL(endpoint);
    const incoming = record(info ?? {
      hostId, hostName: url.hostname, protocolVersion: PROTOCOL_VERSION,
      tcpPort: Number(url.port || (url.protocol === 'https:' ? 443 : 80)),
    }, endpoint, 'manual', !!info);
    Object.assign(incoming, { displayName, clientName: store.clientName });
    persist((next) => mergeHost(next.hosts, incoming));
    return savedHost(incoming.hostId);
  }

  async function resolveWorkspace({ hostId, sessionId, currentUrl }, signal) {
    const host = savedHost(hostId);
    if (!host) throw new Error('该 Host 不在已保存列表中');
    const target = URL.parse(currentUrl ?? '');
    const endpoints = [...host.endpoints];
    if (target) {
      const notCurrent = (ep) => Number(new URL(ep.url).origin !== target.origin);
      endpoints.sort((a, b) => notCurrent(a) - notCurrent(b));
    }
    for (const { url: endpoint } of endpoints) {
      const info = await probeOrUnavailable(endpoint, { signal });
      signal.throwIfAborted();
      if (info === null && sessionId != null) {
        const cookie = await pairingHeader(pairingCookie, hostId, endpoint, signal);
        if (!cookie || (await probeOrUnavailable(endpoint, { cookie, signal }))?.hostId !== hostId) continue;
      } else if (info !== null && info?.hostId !== hostId) continue;
      signal.throwIfAborted();
      const url = new URL(`${endpoint}/`);
      if (sessionId && Buffer.byteLength(sessionId) <= 128) url.searchParams.append('dshOpenSession', sessionId);
      return { url: url.href, clientId: store.clientId, hostName: host.displayName ?? host.hostName };
    }
    signal.throwIfAborted();
    throw new Error(sessionId != null
      ? '没有已配对的可用地址。请在连接管理中打开该 Host，完成配对后重试。'
      : '没有可用地址。请确认 Host 在线，并在连接管理中刷新发现。');
  }

  function setStatus(hostId, online, lastError) {
    const host = savedHost(hostId);
    if (!host || host.online === online && host.lastError === lastError) return;
    Object.assign(host, { online, lastError });
    emit('host-status', { hostId, online, lastError });
  }

  function dispatchBridgeEvent(host, event) {
    if (!['endpoints-updated', 'round-finished', 'needs-attention'].includes(event.type)) return;
    if (typeof event.eventId === 'string') {
      const id = createHash('sha256').update(JSON.stringify([host.hostId, event.eventId])).digest('base64url');
      if (seenEvents.has(id)) return;
      seenEvents.add(id);
      // ponytail: a bounded recent-event cache; size for the Host replay window if bursts exceed 4096 events.
      if (seenEvents.size > 4096) seenEvents.delete(seenEvents.values().next().value);
    }
    if (event.type === 'endpoints-updated') emit('bridge-event', event);
    else emit('notification', { host: structuredClone(host), event });
  }

  async function connectionLoop(hostId, channel) {
    const { signal } = channel.controller;
    let backoff = 1000;
    while (!signal.aborted) {
      const saved = savedHost(hostId);
      if (!saved) return;
      const host = structuredClone(saved);
      let lastError = null;
      for (const ep of host.endpoints) {
        try {
          signal.throwIfAborted();
          const cookie = await pairingHeader(pairingCookie, hostId, ep.url, signal);
          signal.throwIfAborted();
          if (ep.lastVerifiedAt === null) {
            const info = await probeOrUnavailable(ep.url, { cookie, signal });
            if (info === null) throw new Error('请先在 DSH 页面完成配对');
            if (info?.hostId !== hostId) {
              throw new Error('此地址未通过 Host 身份或配对校验');
            }
          }
          const hello = {
            type: 'hello', protocolVersion: PROTOCOL_VERSION, expectedHostId: hostId, ...getIdentity(),
            platform: { darwin: 'macos', win32: 'windows' }[process.platform] ?? process.platform, appVersion,
          };
          await connectBridge({
            endpoint: ep.url, cookie, signal, hello,
            onWelcome(send) {
              channel.send = send;
              setStatus(hostId, true, null);
              if (hello.clientName !== store.clientName) send({ type: 'setClientName', clientName: store.clientName });
            },
            onEvent: (event) => dispatchBridgeEvent(host, event),
          });
          backoff = 1000;
          lastError = null;
          break;
        } catch (error) {
          if (signal.aborted) return;
          lastError = error.message;
        } finally { channel.send = undefined; }
      }
      if (signal.aborted) return;
      setStatus(hostId, false, lastError);
      backoff = Math.min(backoff * 2, 30_000);
      try { await delay(backoff, undefined, { signal }); }
      catch (error) { if (!signal.aborted) throw error; }
    }
  }

  function disconnect(hostId) {
    const channel = connections.get(hostId);
    connections.delete(hostId);
    channel?.controller.abort();
  }

  function connect(hostId) {
    if (!savedHost(hostId)) throw new Error('Host 不存在');
    if (connections.has(hostId)) return;
    const channel = { controller: new AbortController() };
    connections.set(hostId, channel);
    void connectionLoop(hostId, channel).catch((error) => {
      if (!channel.controller.signal.aborted) setStatus(hostId, false, error.message);
    }).finally(() => { if (connections.get(hostId) === channel) connections.delete(hostId); });
  }

  function broadcastName() {
    for (const channel of connections.values()) channel.send?.({ type: 'setClientName', clientName: store.clientName });
  }

  async function call(method, args = {}) {
    closed.signal.throwIfAborted();
    const signal = AbortSignal.any([closed.signal, AbortSignal.timeout(60_000)]);
    try {
      return structuredClone(await execute(method, args, signal));
    } catch (error) {
      closed.signal.throwIfAborted();
      if (signal.aborted) throw new Error('连接后台操作超时');
      throw error;
    }
  }

  async function execute(method, args, signal) {
    switch (method) {
      case 'get_client_identity': return getIdentity();
      case 'list_hosts': return store.hosts;
      case 'discover_hosts': return discover(signal);
      case 'validate_and_save_host': return saveManual(argsOf(args, ['endpoint'], ['expectedHostId', 'displayName']), signal);
      case 'save_discovered_host': {
        const { hostId, displayName } = argsOf(args, ['hostId'], ['displayName']);
        const incoming = discovered.find((host) => host.hostId === hostId);
        if (!incoming) throw new Error('未发现这个 Host，请刷新后重试');
        const host = { ...structuredClone(incoming), displayName: cleanDisplayName(displayName), clientName: store.clientName };
        persist((next) => mergeHost(next.hosts, host));
        discovered = discovered.filter((item) => item.hostId !== hostId);
        return store.hosts;
      }
      case 'rename_host': {
        const { hostId, displayName } = argsOf(args, ['hostId', 'displayName']);
        const name = cleanDisplayName(displayName);
        if (!savedHost(hostId)) throw new Error('Host 不存在');
        persist((next) => { next.hosts.find((host) => host.hostId === hostId).displayName = name; });
        return store.hosts;
      }
      case 'forget_host': {
        const { hostId } = argsOf(args, ['hostId']);
        persist((next) => {
          next.hosts = next.hosts.filter((host) => host.hostId !== hostId);
          if (next.lastHostId === hostId) next.lastHostId = null;
        });
        disconnect(hostId);
        return store.hosts;
      }
      case 'connect_host': connect(argsOf(args, ['hostId']).hostId); return null;
      case 'disconnect_host': disconnect(argsOf(args, ['hostId']).hostId); return null;
      case 'set_client_name': {
        const name = clientName(argsOf(args, ['clientName']).clientName, store.clientId);
        persist((next) => { next.clientName = name; });
        broadcastName();
        return null;
      }
      case 'resolve_workspace': return resolveWorkspace(argsOf(args, ['hostId'], ['sessionId', 'currentUrl']), signal);
      case 'remember_opened_host': {
        const { hostId } = argsOf(args, ['hostId']);
        const lastUsedAt = now();
        const host = savedHost(hostId);
        if (host && !(store.lastHostId === hostId && host.lastUsedAt === lastUsedAt)) {
          persist((next) => {
            next.lastHostId = hostId;
            next.hosts.find((item) => item.hostId === hostId).lastUsedAt = lastUsedAt;
          });
          emit('host-used', { hostId, lastUsedAt });
        }
        return null;
      }
      case 'get_preferences': return getPreferences();
      case 'save_preferences': {
        const name = clientName(argsOf(args, ['clientName']).clientName, store.clientId);
        const preferences = preferencesFrom(args);
        const changed = name !== store.clientName;
        persist((next) => Object.assign(next, { clientName: name, preferences }));
        if (changed) broadcastName();
        return getPreferences();
      }
      default: throw new Error('未知的核心方法');
    }
  }

  function close() {
    closed.abort(new Error('连接后台已关闭'));
    for (const hostId of connections.keys()) disconnect(hostId);
  }

  return { call, close };
}

module.exports = { createCore };
