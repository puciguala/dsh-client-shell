// Run with the Electron executable; the Node connection core runs in-process.
const assert = require('node:assert/strict');
const { mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const http = require('node:http');
const { networkInterfaces, tmpdir } = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { app, BrowserWindow } = require('electron');

const profile = mkdtempSync(path.join(tmpdir(), 'dsh-shell-smoke-'));
process.env.DSH_SHELL_TEST_PROFILE = profile;
const stateFile = path.join(profile, 'state.json');
const clientId = '297400b5-a09b-49c8-8b97-000000000001';
// The current released client uses this exact persisted schema. Retain identity on upgrade.
writeFileSync(stateFile, JSON.stringify({
  clientId, clientName: 'Existing Device', hosts: [], lastHostId: null,
  preferences: { closeToTray: false, autoCheckUpdates: false, reopenLastHost: false },
}));
const hostId = 'dsh-shell-smoke';
const ip = Object.values(networkInterfaces()).flat().find((item) => item?.family === 'IPv4' && !item.internal)?.address;
const host = http.createServer((request, response) => {
  if (request.url === '/_dsh-bridge/discover') {
    response.setHeader('Content-Type', 'application/json');
    return response.end(JSON.stringify({ hostId, hostName: 'Smoke Host', protocolVersion: 1, tcpPort: host.address().port }));
  }
  if (request.url === '/') {
    response.setHeader('Content-Type', 'text/html');
    return response.end('<!doctype html><title>Smoke Host</title><script>window.atStartup = [window.__DSH_SHELL__, window.__DSH_CLIENT_ID__, typeof window.__DSH_DESKTOP__, typeof require];</script>');
  }
  response.writeHead(404).end();
});

async function until(check, why) {
  for (let n = 0; n < 160; n += 1) {
    if (await check()) return;
    await delay(50);
  }
  throw new Error(why);
}

async function test() {
  assert.ok(ip, 'needs an active non-loopback interface (Host routing forbids loopback)');
  await new Promise((resolve, reject) => host.listen(0, ip, resolve).once('error', reject));
  require('./main.cjs');
  let manager;
  await until(() => {
    manager = BrowserWindow.getAllWindows().find((win) => win.webContents.getURL().endsWith('/src/index.html'))?.webContents;
    return manager && !manager.isLoading();
  }, 'the local manager did not load');
  const invoke = (method, args) => manager.executeJavaScript(`window.__DSH_DESKTOP__.core.invoke(${JSON.stringify(method)}, ${JSON.stringify(args)})`);
  const settings = await invoke('get_shell_settings');
  // This smoke is a script entry, so Electron reports its own version instead of package.json.
  assert.equal(settings.version, app.getVersion());
  assert.equal(settings.updatesAvailable, false);
  assert.equal(settings.clientId, clientId);
  assert.equal(settings.clientName, 'Existing Device');
  assert.deepEqual(await invoke('list_hosts'), []);
  await assert.rejects(invoke('verify_update_manifest', {}), /不支持的本地命令/);
  const added = await invoke('validate_and_save_host', { endpoint: `http://${ip}:${host.address().port}`, expectedHostId: null, displayName: 'Smoke Alias' });
  assert.equal(added.hostId, hostId);
  await invoke('open_host', { hostId, sessionId: null });
  const workspace = BrowserWindow.getAllWindows().find((win) => win.getTitle() === 'Smoke Alias');
  assert.ok(workspace);
  const [bar, remote] = workspace.contentView.children.map((child) => child.webContents);
  const startup = await remote.executeJavaScript('window.atStartup');
  assert.deepEqual(startup, [true, settings.clientId, 'undefined', 'undefined']);
  const snapshot = await bar.executeJavaScript('window.__DSH_DESKTOP__.core.invoke("workspace_tabs")');
  assert.equal(snapshot.group.active, hostId);
  assert.deepEqual(snapshot.hosts, []);
  await assert.rejects(bar.executeJavaScript('window.__DSH_DESKTOP__.core.invoke("get_shell_settings")'), /页签栏无权/);
  await invoke('forget_host', { hostId });
  assert.equal(workspace.isDestroyed(), true);
  assert.deepEqual(await invoke('list_hosts'), []);
  const persisted = JSON.parse(readFileSync(stateFile, 'utf8'));
  assert.equal(persisted.clientId, clientId);
  assert.deepEqual(persisted.hosts, []);
  console.log('Electron manager, Node connection core, Host save/open/forget, startup identity and local-only IPC passed.');
}

function quit() {
  host.closeAllConnections();
  host.close();
  app.once('quit', () => rmSync(profile, { recursive: true, force: true }));
  app.quit();
}

test().then(quit, (error) => {
  console.error(error);
  app.once('quit', () => process.exit(1));
  quit();
});
