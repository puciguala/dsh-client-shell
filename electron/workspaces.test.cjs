// Run with: electron electron/workspaces.test.cjs
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { mkdtempSync, rmSync } = require('node:fs');
const { createServer } = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { app, BrowserWindow, Menu, ipcMain, screen } = require('electron');
const { createWorkspaces } = require('./workspaces.cjs');

const profile = mkdtempSync(path.join(os.tmpdir(), 'dsh-workspaces-test-'));
app.setPath('userData', profile);
app.on('quit', () => rmSync(profile, { force: true, recursive: true }));
app.on('window-all-closed', () => {});
const deadline = setTimeout(() => {
  console.error('Electron workspace smoke timed out');
  app.exit(1);
}, 25_000);

async function fixture(redirectTo) {
  const server = createServer((req, res) => {
    if (req.url === '/failure') return req.socket.destroy();
    if (req.url === '/redirect' && redirectTo) {
      res.writeHead(302, { Location: redirectTo });
      return res.end();
    }
    res.setHeader('Content-Type', 'text/html');
    res.end(`<script>
      window.state = { shell: window.__DSH_SHELL__, clientId: window.__DSH_CLIENT_ID__,
        mode: window.__DSH_CLIENT_MODE__, node: typeof require, ipc: typeof window.__DSH_DESKTOP__,
        sessionId: new URLSearchParams(location.search).get('dshOpenSession') };
      window.__DSH_BRIDGE_OPEN_SESSION__ = id => { window.state.sessionId = id; return true; };
    </script>`);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return { server, url: `http://127.0.0.1:${server.address().port}` };
}

async function run() {
  const alternate = await fixture();
  const host = await fixture(alternate.url);
  const hosts = ['a', 'b', 'offline', 'failure'].map((hostId) => ({
    hostId, hostName: hostId.toUpperCase(), endpoints: hostId === 'offline' ? [] : [{ url: host.url }],
  }));
  let failChrome = false;
  let connectionMenuOpened;
  const workspaces = createWorkspaces({
    async core(method, { hostId, sessionId } = {}) {
      if (method === 'list_hosts') return hosts;
      if (method === 'remember_opened_host') return;
      assert.equal(method, 'resolve_workspace');
      if (hostId === 'invalid') return { url: 'file:///workspace.html' };
      const url = new URL(`/${hostId}`, hostId === 'b' ? alternate.url : host.url);
      if (sessionId) url.searchParams.set('dshOpenSession', sessionId);
      return { url: url.href, clientId: 'fixture-client', hostName: hosts.find((h) => h.hostId === hostId).hostName };
    },
    async attachLocal(contents, page) {
      if (failChrome) throw new Error('fixture chrome error');
      return contents.loadFile(path.join(__dirname, '..', 'src', page));
    },
  });
  ipcMain.handle('dsh-shell:invoke', ({ sender }, method, args) => {
    if (!workspaces.accepts(sender) && method === 'workspace_tabs') return { group: { tabs: [] }, hosts: [] };
    assert.ok(workspaces.accepts(sender));
    if (method === 'workspace_tabs') return workspaces.snapshot(sender);
    if (method === 'tab_action') return workspaces.action(sender, args);
    if (method === 'connections_menu') return connectionMenuOpened();
    assert.equal(method, 'open_host');
    return workspaces.open(args.hostId, args.sessionId, sender);
  });
  const views = (win) => win.contentView.children;
  const chrome = (win) => views(win).find(({ webContents }) => workspaces.accepts(webContents)).webContents;
  const remote = (win, id) => views(win).find(({ webContents }) =>
    webContents.getURL() === `${id === 'b' ? alternate.url : host.url}/${id}`
      || webContents.getURL().startsWith(`${host.url}/${id}?`));
  const snapshot = (win) => workspaces.snapshot(chrome(win));
  try {
    await assert.rejects(workspaces.open('invalid'), /无效/);
    await assert.rejects(workspaces.open('failure'), /ERR_/);
    failChrome = true;
    await assert.rejects(workspaces.open('a'), /fixture chrome error/);
    failChrome = false;
    assert.equal(BrowserWindow.getAllWindows().length, 0);

    const cold = 'cold"&session';
    await Promise.all([workspaces.open('a', cold), workspaces.open('a')]);
    const [first] = BrowserWindow.getAllWindows();
    const live = remote(first, 'a');
    assert.ok(live);
    assert.deepEqual(await live.webContents.executeJavaScript('window.state'), {
      shell: true, clientId: 'fixture-client', mode: 'client', node: 'undefined', ipc: 'undefined', sessionId: cold,
    });
    assert.equal(views(first).length, 2);
    assert.equal(workspaces.accepts(live.webContents), false);
    await assert.rejects(workspaces.snapshot(live.webContents), /仅限本地/);

    await workspaces.open('b', null, chrome(first));
    assert.equal(live.getVisible(), false);
    assert.equal(remote(first, 'b').getVisible(), true);
    assert.equal(await remote(first, 'b').webContents.executeJavaScript('window.state.clientId'), 'fixture-client');
    const bar = process.platform === 'darwin' ? 36 : 44;
    const resized = once(first, 'resize');
    first.setContentSize(803, 601);
    await resized;
    assert.deepEqual(live.getBounds(), { x: 0, y: bar, width: 803, height: 601 - bar });
    if (process.platform === 'win32') {
      // Application menu updates must not recreate a second title/menu row.
      Menu.setApplicationMenu(Menu.buildFromTemplate([{ label: '连接', submenu: [{ label: '连接管理' }] }]));
      assert.equal(first.menuBarVisible, false);
      assert.ok(first.isMinimizable() && first.isMaximizable() && first.isClosable());
      const geometry = await chrome(first).executeJavaScript(`new Promise(resolve => {
        const check = () => {
          const overlay = navigator.windowControlsOverlay;
          const rect = overlay.getTitlebarAreaRect();
          if (!overlay.visible || innerWidth !== 803 || rect.width >= innerWidth) return requestAnimationFrame(check);
          const header = document.querySelector('.bar');
          const menu = document.getElementById('connections');
          const picker = document.querySelector('.picker');
          const region = element => getComputedStyle(element).getPropertyValue('-webkit-app-region');
          resolve({
            height: rect.height, barWidth: header.getBoundingClientRect().width, titleWidth: rect.width,
            reserved: innerWidth - rect.width, pickerInside: picker.getBoundingClientRect().right <= rect.x + rect.width,
            menuVisible: !menu.hidden && menu.getBoundingClientRect().width > 0,
            regions: [header, document.querySelector('.tabs'), picker, menu].map(region),
          });
        };
        check();
      })`);
      assert.equal(geometry.height, bar);
      assert.equal(geometry.barWidth, geometry.titleWidth);
      assert.ok(geometry.reserved > 0 && geometry.pickerInside && geometry.menuVisible);
      assert.deepEqual(geometry.regions, ['drag', 'no-drag', 'no-drag', 'no-drag']);
      const opened = new Promise((resolve) => { connectionMenuOpened = resolve; });
      await chrome(first).executeJavaScript('document.getElementById("connections").click()');
      await opened;
    } else {
      assert.equal(await chrome(first).executeJavaScript('document.getElementById("connections").hidden'), true);
    }
    await workspaces.action(chrome(first), { action: 'reorder', hostId: 'b', destination: 'a' });
    assert.deepEqual((await snapshot(first)).group.tabs.map(({ hostId }) => hostId), ['b', 'a']);
    assert.deepEqual(await chrome(first).executeJavaScript(`new Promise(resolve => {
      const tabs = document.getElementById('tabs');
      const check = () => {
        if (tabs.children.length !== 2 || tabs.firstElementChild.dataset.id !== 'b') return;
        observer.disconnect();
        const button = tabs.querySelector('.tab-main');
        button.focus();
        button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
        resolve({ focused: document.activeElement.closest('.tab').dataset.id,
          selected: tabs.querySelector('[aria-selected="true"]').closest('.tab').dataset.id });
      };
      const observer = new MutationObserver(check);
      observer.observe(tabs, { childList: true });
      check();
    })`), { focused: 'a', selected: 'b' });

    const hot = 'hot"\nsession';
    await workspaces.open('a', hot);
    assert.equal(await live.webContents.executeJavaScript('window.state.sessionId'), hot);
    assert.equal(live.getVisible(), true);
    await live.webContents.executeJavaScript('window.state.marker = 42');
    await workspaces.action(chrome(first), { action: 'detach', hostId: 'a' });
    const detached = BrowserWindow.getAllWindows().find((w) => w !== first);
    assert.equal(remote(detached, 'a'), live);
    assert.deepEqual((await snapshot(first)).hosts.map(({ id }) => id), ['failure']);
    assert.equal((await snapshot(first)).group.active, 'b');

    // Verify native drop uses destination chrome bounds and preserves the existing renderer.
    const cursor = screen.getCursorScreenPoint;
    try {
      first.setPosition(0, 30);
      detached.setPosition(820, 30);
      const { x, y } = first.getContentBounds();
      screen.getCursorScreenPoint = () => ({ x: x + 100, y: y + 10 });
      await workspaces.action(chrome(detached), { action: 'drop', hostId: 'a' });
    } finally {
      screen.getCursorScreenPoint = cursor;
    }
    assert.equal(detached.isDestroyed(), true);
    assert.equal(remote(first, 'a'), live);
    assert.equal(await live.webContents.executeJavaScript('window.state.marker'), 42);

    // A cross-origin redirect must not inherit native identity or receive a session deep link.
    const navigate = once(live.webContents, 'did-finish-load');
    await live.webContents.executeJavaScript(`location.href = ${JSON.stringify(`${host.url}/redirect`)}`);
    await navigate;
    await workspaces.open('a', 'not-for-this-origin');
    assert.deepEqual(await live.webContents.executeJavaScript('window.state'), {
      shell: undefined, clientId: undefined, mode: undefined, node: 'undefined', ipc: 'undefined', sessionId: null,
    });
    assert.equal(await live.webContents.executeJavaScript(`window.open(${JSON.stringify(host.url)}) === null`), true);
    await live.webContents.executeJavaScript(`location.href = 'file:///workspace.html'`);
    assert.ok(live.webContents.getURL().startsWith(alternate.url));
    await live.webContents.loadURL(`${host.url}/a`);
    assert.equal(await live.webContents.executeJavaScript('window.state.clientId'), 'fixture-client');

    hosts[0].displayName = 'Renamed';
    workspaces.hostsChanged(hosts);
    assert.equal(first.getTitle(), 'Renamed');
    const closed = once(live.webContents, 'destroyed');
    await workspaces.forget('a');
    assert.equal((await snapshot(first)).group.active, 'b');
    assert.equal(remote(first, 'b').getVisible(), true);
    await closed;
    assert.equal(live.webContents?.isDestroyed() ?? true, true);
    first.destroy();
    assert.equal(BrowserWindow.getAllWindows().length, 0);
  } finally {
    host.server.close();
    alternate.server.close();
  }
}

app.whenReady().then(run).then(() => {
  clearTimeout(deadline);
  console.log('Electron workspace smoke passed');
  app.quit();
}, (error) => {
  clearTimeout(deadline);
  console.error(error);
  app.exit(1);
});
