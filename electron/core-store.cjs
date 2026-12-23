const { randomUUID } = require('node:crypto');
const { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } = require('node:fs');
const { hostname } = require('node:os');
const { dirname } = require('node:path');
const { normalizeHttpEndpoint, trim } = require('./core-endpoints.cjs');

const preferenceKeys = ['closeToTray', 'autoCheckUpdates', 'reopenLastHost'];
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isString = (value) => typeof value === 'string';
const isBoolean = (value) => typeof value === 'boolean';
const uint = (value, maximum) => Number.isInteger(value) && value >= 0 && value <= maximum;
const maybeString = (value) => value == null || isString(value);
function endpointPriority(source) {
  switch (source) {
    case 'lan': return 0;
    case 'manual': return 1;
    case 'tailscale': return 2;
    default: return 3;
  }
}

function choosePrimary(host) {
  host.endpoints.sort((a, b) => endpointPriority(a.source) - endpointPriority(b.source));
  host.endpoint = host.endpoints[0]?.url ?? '';
  host.source = host.endpoints[0]?.source ?? '';
}

function defaultClientName(clientId) {
  const platform = { darwin: 'Mac', win32: 'Windows', linux: 'Linux' }[process.platform] ?? '设备';
  const device = process.platform === 'win32' ? process.env.COMPUTERNAME : hostname();
  return `${[...(trim(device ?? '') || platform)].slice(0, 64).join('')} 的 DSH Client ${clientId.slice(-6)}`;
}

function clientName(value, clientId) {
  return [...trim(value)].slice(0, 128).join('') || defaultClientName(clientId);
}

function writeStore(path, store) {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(store, null, 2), { flag: 'wx', mode: 0o600 });
    renameSync(temporary, path);
  } catch (error) {
    if (error.code !== 'EEXIST') {
      try { rmSync(temporary, { force: true }); } catch { /* Preserve the original failure. */ }
    }
    throw error;
  }
}

function preferencesFrom(data, persisted = false) {
  return Object.fromEntries(preferenceKeys.map((key) => {
    const value = data[key];
    if (persisted && value === undefined) return [key, false];
    if (!isBoolean(value)) throw new Error('核心请求参数无效');
    return [key, value];
  }));
}

function loadedHost(host) {
  if (!isObject(host) || !['hostId', 'hostName', 'endpoint', 'source', 'clientName'].every((key) => isString(host[key])) ||
      !['displayName', 'lastSeen', 'lastUsedAt', 'lastError'].every((key) => maybeString(host[key])) ||
      !Array.isArray(host.endpoints) || !uint(host.protocolVersion, 0xffffffff) || !uint(host.tcpPort, 0xffff) ||
      !isBoolean(host.online)) throw new Error('Invalid saved Host');
  const endpoints = host.endpoints.flatMap((ep) => {
    if (!isObject(ep) || !isString(ep.url) || !isString(ep.source) || !maybeString(ep.lastVerifiedAt)) {
      throw new Error('Invalid saved endpoint');
    }
    let url;
    try { url = normalizeHttpEndpoint(ep.url); } catch { return []; }
    return [{ url, source: ep.source, lastVerifiedAt: ep.lastVerifiedAt ?? null }];
  });
  const record = {
    hostId: host.hostId, hostName: host.hostName, displayName: host.displayName ?? null,
    endpoint: host.endpoint, endpoints, protocolVersion: host.protocolVersion, tcpPort: host.tcpPort,
    source: host.source, online: false, lastSeen: host.lastSeen ?? null, lastUsedAt: host.lastUsedAt ?? null,
    lastError: null, clientName: host.clientName,
  };
  choosePrimary(record);
  return record;
}

function loadStore(path) {
  let bytes;
  try { bytes = readFileSync(path); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const clientId = randomUUID();
    const store = { clientId, hosts: [], clientName: defaultClientName(clientId), preferences: preferencesFrom({}, true), lastHostId: null };
    writeStore(path, store);
    return store;
  }
  try {
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes));
    if (!isObject(data) || !isString(data.clientId) || !isString(data.clientName) || !Array.isArray(data.hosts) ||
        !maybeString(data.lastHostId) || (data.preferences !== undefined && !isObject(data.preferences))) {
      throw new Error('Invalid saved state');
    }
    return {
      clientId: data.clientId, hosts: data.hosts.map(loadedHost),
      clientName: !trim(data.clientName) || data.clientName === '未命名设备 · Tauri' ? defaultClientName(data.clientId) : data.clientName,
      preferences: preferencesFrom(data.preferences ?? {}, true), lastHostId: data.lastHostId ?? null,
    };
  } catch {
    throw new Error('无法读取连接管理数据');
  }
}

module.exports = { choosePrimary, clientName, endpointPriority, isObject, isString, loadStore, maybeString, preferencesFrom, writeStore };
