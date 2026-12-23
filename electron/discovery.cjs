const { execFile } = require('node:child_process');
const { randomUUID } = require('node:crypto');
const { createSocket } = require('node:dgram');
const { once } = require('node:events');
const http = require('node:http');
const https = require('node:https');
const { isIPv4 } = require('node:net');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');
const { normalizeUuid, systemTrust } = require('./core-endpoints.cjs');

const PROTOCOL_VERSION = 1;
const DISCOVERY_PORT = 3082;
const HTTP_PORT = 3081;
const MAX_REPLY = 8192;
const BROADCAST = '255.255.255.255';
const exec = promisify(execFile);
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function discovery(value) {
  if (!value || typeof value !== 'object') return null;
  const { hostId, hostName, protocolVersion, tcpPort, lanAddresses = [] } = value;
  if (typeof hostId !== 'string' || !hostId || typeof hostName !== 'string' || protocolVersion !== PROTOCOL_VERSION ||
      !Number.isInteger(tcpPort) || tcpPort < 1 || tcpPort > 65535 || !Array.isArray(lanAddresses) || !lanAddresses.every(isIPv4)) return null;
  return { hostId, hostName, protocolVersion, tcpPort, lanAddresses };
}

async function probe(base, { cookie, signal } = {}) {
  const url = new URL(`${base}/_dsh-bridge/discover`);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('invalid discovery URL');
  const deadline = AbortSignal.timeout(2000);
  const active = signal ? AbortSignal.any([signal, deadline]) : deadline;
  let response;
  try {
    response = await new Promise((resolve, reject) => {
      const transport = url.protocol === 'https:' ? https : http;
      // A fresh, direct agent avoids global proxy settings. Node's HTTP client does not follow redirects.
      transport.get(url, {
        agent: false,
        ca: transport === https ? systemTrust() : undefined,
        rejectUnauthorized: true,
        headers: cookie == null ? undefined : { Cookie: cookie },
        signal: active,
      }, resolve).once('error', reject);
    });
    if (response.statusCode === 401) return null;
    if (response.statusCode < 200 || response.statusCode >= 300) {
      throw new Error(`HTTP ${response.statusCode} ${http.STATUS_CODES[response.statusCode] ?? '<unknown status code>'}`);
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > MAX_REPLY) throw new Error('discovery response too large');
      chunks.push(chunk);
    }
    const host = discovery(JSON.parse(utf8.decode(Buffer.concat(chunks, size))));
    if (!host) throw new Error('invalid discovery response');
    return host;
  } catch (error) {
    active.throwIfAborted();
    throw error;
  } finally {
    response?.destroy();
  }
}

function acceptUdpReply(found, bytes, remote, nonce, destinations, broadcast) {
  const { address: ip, port } = remote;
  if (port !== DISCOVERY_PORT || ip.startsWith('127.') || bytes.length > MAX_REPLY ||
      (!broadcast && !destinations.includes(ip)) || found.has(ip)) return;
  let reply;
  try { reply = JSON.parse(utf8.decode(bytes)); } catch { return; }
  if (reply?.type !== 'discovered' || normalizeUuid(reply.nonce) !== nonce) return;
  const host = discovery(reply);
  if (host?.tcpPort === HTTP_PORT && normalizeUuid(host.hostId)) found.set(ip, host);
}

async function usingUdp(signal, run) {
  signal?.throwIfAborted();
  const socket = createSocket('udp4');
  const stopped = new AbortController();
  const active = signal ? AbortSignal.any([signal, stopped.signal]) : stopped.signal;
  socket.on('error', (error) => stopped.abort(error));
  try {
    socket.bind(0, '0.0.0.0');
    await once(socket, 'listening', { signal: active });
    return await run(socket, active);
  } finally {
    socket.close();
  }
}

async function ownLanIp(signal) {
  try {
    return await usingUdp(signal, async (socket, active) => {
      // UDP connect selects a source address without sending a packet.
      // ponytail: primary broadcast route only; enumerate interfaces if secondary NICs need directed scans.
      socket.setBroadcast(true);
      socket.connect(DISCOVERY_PORT, BROADCAST);
      await once(socket, 'connect', { signal: active });
      const { address } = socket.address();
      const [a, b] = address.split('.').map(Number);
      if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return address;
    });
  } catch {
    signal?.throwIfAborted();
  }
}

async function udpDiscover(destinations, signal) {
  signal?.throwIfAborted();
  if (!destinations.length) return [];
  const found = new Map();
  try {
    await usingUdp(signal, async (socket, active) => {
      let broadcast = false;
      if (destinations.includes(BROADCAST)) {
        try { socket.setBroadcast(true); broadcast = true; } catch {}
      }
      const nonce = randomUUID();
      const request = Buffer.from(JSON.stringify({ type: 'discover', protocolVersion: PROTOCOL_VERSION, nonce }));
      socket.on('message', (bytes, remote) => acceptUdpReply(found, bytes, remote, nonce, destinations, broadcast));
      let sent = false;
      for (const ip of destinations) {
        active.throwIfAborted();
        if (ip === BROADCAST && !broadcast) continue;
        sent = await new Promise((resolve) => socket.send(request, DISCOVERY_PORT, ip, (error) => resolve(!error))) || sent;
      }
      if (sent) await delay(1500, undefined, { signal: active });
      else found.clear();
    });
  } catch {
    signal?.throwIfAborted();
  }
  return [...found];
}

function tailscaleIpv4s(status) {
  if (status?.BackendState !== 'Running') return [];
  const { Peer: peers, Self: self } = status;
  const nodes = [self, ...(peers && typeof peers === 'object' && !Array.isArray(peers) ? Object.values(peers) : [])];
  const ips = new Set();
  for (const node of nodes) {
    if (!Array.isArray(node?.TailscaleIPs)) continue;
    for (const ip of node.TailscaleIPs) {
      if (isIPv4(ip) && ip.startsWith('100.') && (Number(ip.split('.')[1]) & 0xc0) === 0x40) ips.add(ip);
    }
  }
  const number = (ip) => ip.split('.').reduce((n, octet) => n * 256 + Number(octet), 0);
  return [...ips].sort((a, b) => number(a) - number(b));
}

async function tailscaleNodes(signal) {
  const programs = ['tailscale'];
  if (process.platform === 'darwin') programs.push('/Applications/Tailscale.app/Contents/MacOS/Tailscale', '/opt/homebrew/bin/tailscale', '/usr/local/bin/tailscale');
  for (const program of programs) {
    signal?.throwIfAborted();
    const pending = exec(program, ['status', '--json'], {
      encoding: 'buffer', timeout: 2000, windowsHide: true, killSignal: 'SIGKILL', maxBuffer: Infinity,
    });
    // On macOS, aborting execFile before a failed spawn reports ENOENT can signal the entire process group.
    const abort = () => {
      const child = pending.child;
      if (child?.pid > 0 && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      const { stdout } = await pending;
      signal?.throwIfAborted();
      return tailscaleIpv4s(JSON.parse(utf8.decode(stdout)));
    } catch {
      signal?.throwIfAborted();
    } finally {
      signal?.removeEventListener('abort', abort);
    }
  }
  return [];
}

const baseFor = (ip) => `http://${ip}:${HTTP_PORT}`;

async function scanCandidates(nodes, source, signal) {
  const verified = [], pending = [], needsIdentity = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(12, nodes.length) }, async () => {
    while (next < nodes.length) {
      signal?.throwIfAborted();
      const [ip, udpHost] = nodes[next++];
      const base = baseFor(ip);
      try {
        const host = await probe(base, { signal });
        if (host && (!udpHost || host.hostId === udpHost.hostId)) verified.push([host, base, source]);
        if (host === null) {
          if (udpHost) pending.push([udpHost, base, source]);
          else needsIdentity.push(ip);
        }
      } catch {
        signal?.throwIfAborted();
      }
    }
  }));
  // ponytail: unpaired tailnet peers must allow discovery UDP; HTTP 401 alone does not identify DSH.
  for (const [ip, host] of await udpDiscover(needsIdentity, signal)) pending.push([host, baseFor(ip), source]);
  return { verified, pending };
}

async function scan({ signal } = {}) {
  const [lan, tailnet] = await Promise.all([
    (async () => {
      const own = await ownLanIp(signal);
      const replies = await udpDiscover(own ? [BROADCAST, own] : [BROADCAST], signal);
      return scanCandidates(replies, 'lan', signal);
    })(),
    (async () => {
      const ips = await tailscaleNodes(signal);
      return {
        ...await scanCandidates(ips.map((ip) => [ip]), 'tailscale', signal),
        tailscale: ips.length ? 'scanned' : 'unavailable',
      };
    })(),
  ]);
  return {
    verified: lan.verified.concat(tailnet.verified),
    pending: lan.pending.concat(tailnet.pending),
    tailscale: tailnet.tailscale,
  };
}

module.exports = { PROTOCOL_VERSION, probe, scan, acceptUdpReply, tailscaleIpv4s };
