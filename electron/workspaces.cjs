const { randomUUID } = require('node:crypto');
const path = require('node:path');
const { BrowserWindow, WebContentsView, screen } = require('electron');

const MAC = process.platform === 'darwin';
const WINDOWS = process.platform === 'win32';
const BAR = MAC ? 36 : 44;
const SECURE = { nodeIntegration: false, contextIsolation: true, sandbox: true, webSecurity: true };
const CHANGED = 'workspace-tabs-changed';
const UNAVAILABLE = '未能打开会话：请确认 DSH 页面已授权，并且主机安装了新版桥接插件。';

function remoteUrl(value) {
  if (typeof value !== 'string') return null;
  const url = URL.parse(value);
  return url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
    && url.hostname.replace(/\.$/, '') !== 'tauri.localhost' ? url : null;
}

function paneBounds({ width, height }) {
  const top = Math.min(BAR, height);
  return [
    { x: 0, y: 0, width, height: top },
    { x: 0, y: top, width, height: height - top },
  ];
}

function contains({ x, y, width, height }, point) {
  return point.x >= x && point.y >= y && point.x < x + width && point.y < y + height;
}

function detachBounds(point) {
  if (!point) return {};
  const work = screen.getDisplayNearestPoint(point).workArea;
  const width = Math.min(1000, work.width);
  const height = Math.min(700, work.height);
  return {
    x: Math.max(work.x, Math.min(point.x - 90, work.x + work.width - width)),
    y: Math.max(work.y, Math.min(point.y - 35, work.y + work.height - height)),
    width, height,
  };
}

function closeContents(contents) {
  if (!contents.isDestroyed()) contents.close({ waitForBeforeUnload: false });
}

function loadRemote(target, url) {
  const guardNavigation = (event, legacyUrl) => {
    if (event.isMainFrame !== false && !remoteUrl(event.url ?? legacyUrl)) event.preventDefault();
  };
  target.setWindowOpenHandler(() => ({ action: 'deny' }));
  target.on('will-navigate', guardNavigation);
  target.on('will-redirect', guardNavigation);
  target.on('content-bounds-updated', (event) => event.preventDefault());

  return target.loadURL(url.href);
}

function createWorkspaces({ core, attachLocal, reportWarning }) {
  // Map order: least to most recently focused. A Host belongs to only one group.
  const groups = new Map();
  let names = new Map();
  let queue = Promise.resolve();

  function serial(operation) {
    const result = queue.then(operation);
    queue = result.catch(() => {});
    return result;
  }

  const findHost = (hostId) => [...groups.values()].find((g) => g.tabs.some((t) => t.hostId === hostId));
  const localGroup = (sender) => sender && [...groups.values()].find((g) => g.contents === sender && !sender.isDestroyed());
  const title = (g) => g.tabs.find((t) => t.hostId === g.active)?.hostName ?? 'DSH Client';
  const accepts = (sender) => Boolean(localGroup(sender));

  function send(group, name, payload = null) {
    if (!group.contents.isDestroyed()) group.contents.send('dsh-shell:event', name, payload);
  }

  function updated() {
    for (const g of groups.values()) {
      g.win.setTitle(title(g));
      send(g, CHANGED);
    }
  }

  function layout(g) {
    const [chrome, content] = paneBounds(g.win.getContentBounds());
    g.chrome.setBounds(chrome);
    for (const tab of g.tabs) tab.view.setBounds(content);
  }

  function showSelection(g, focusContent = false) {
    layout(g);
    for (const tab of g.tabs) tab.view.setVisible(tab.hostId === g.active);
    if (focusContent) {
      if (g.win.isMinimized()) g.win.restore();
      if (!g.win.isVisible()) g.win.show();
      g.win.focus();
      g.tabs.find((t) => t.hostId === g.active).contents.focus();
    }
  }

  async function createGroup(point) {
    const id = randomUUID();
    const win = new BrowserWindow({
      title: 'DSH Client', width: 1280, height: 820, minWidth: 480, minHeight: 460,
      useContentSize: true, show: false, webPreferences: SECURE,
      ...(MAC ? { titleBarStyle: 'hidden', trafficLightPosition: { x: 12, y: 12 } } : {}),
      ...(WINDOWS ? { titleBarStyle: 'hidden', titleBarOverlay: { color: '#f2f3f8', symbolColor: '#1b1d2b', height: BAR } } : {}),
      ...detachBounds(point),
    });
    try {
      const chrome = new WebContentsView({
        webPreferences: { ...SECURE, preload: path.join(__dirname, 'preload.cjs') },
      });
      const g = { id, win, chrome, contents: chrome.webContents, tabs: [], active: '' };
      groups.set(id, g);
      win.on('closed', () => {
        groups.delete(id);
        closeContents(g.contents);
        for (const tab of g.tabs) closeContents(tab.contents);
        updated();
      });
      win.on('focus', () => {
        if (groups.delete(id)) groups.set(id, g);
      });
      for (const event of ['resize', 'enter-full-screen', 'leave-full-screen']) {
        win.on(event, () => layout(g));
      }
      win.contentView.addChildView(chrome);
      layout(g);
      await attachLocal(g.contents, 'workspace.html');
      return g;
    } catch (error) {
      if (!win.isDestroyed()) win.destroy();
      throw error;
    }
  }

  function tabIndex(g, hostId) {
    const index = g.tabs.findIndex((t) => t.hostId === hostId);
    if (index < 0) throw new Error('该页签已关闭');
    return index;
  }

  function remove(g, index) {
    const [tab] = g.tabs.splice(index, 1);
    if (g.active === tab.hostId) g.active = g.tabs[Math.min(index, g.tabs.length - 1)]?.hostId ?? '';
    if (g.tabs.length) showSelection(g);
    else g.win.destroy();
  }

  function closeTab(g, index) {
    const { view, contents } = g.tabs[index];
    g.win.contentView.removeChildView(view);
    remove(g, index);
    closeContents(contents);
    updated();
  }

  async function move(g, hostId, to, point) {
    if (g === to) return;
    const created = !to;
    to ??= await createGroup(point);
    try {
      if (g.win.isDestroyed()) throw new Error('工作区窗口已关闭');
      const index = tabIndex(g, hostId);
      const tab = g.tabs[index];
      // Both parent changes and the model update are synchronous: a native close cannot
      // interleave here. Keep the original renderer, history, cookies and in-page state.
      g.win.contentView.removeChildView(tab.view);
      try {
        to.win.contentView.addChildView(tab.view);
      } catch (error) {
        g.win.contentView.addChildView(tab.view);
        throw error;
      }
      to.tabs.push(tab);
      to.active = hostId;
      remove(g, index);
      showSelection(to, true);
      updated();
    } catch (error) {
      if (created && !to.win.isDestroyed() && !to.tabs.length) to.win.destroy();
      throw error;
    }
  }

  async function remember(hostId) {
    try {
      await core('remember_opened_host', { hostId });
    } catch (error) {
      reportWarning?.('工作区已打开，但未能保存上次打开的连接。', error);
    }
  }

  function sessionInTab(tab, sessionId) {
    const source = `(() => window === window.top && location.origin === ${JSON.stringify(tab.origin)} &&
      typeof window.__DSH_BRIDGE_OPEN_SESSION__ === 'function' &&
      window.__DSH_BRIDGE_OPEN_SESSION__(${JSON.stringify(sessionId)}) === true)()`;
    const unavailable = () => {
      const g = findHost(tab.hostId);
      if (g?.tabs.includes(tab)) send(g, 'workspace-session-unavailable', UNAVAILABLE);
    };
    if (remoteUrl(tab.contents.getURL())?.origin !== tab.origin) unavailable();
    else tab.contents.mainFrame.executeJavaScript(source).then((opened) => {
      if (opened !== true) unavailable();
    }, unavailable);
  }

  function open(hostId, sessionId = null, sender = null) {
    return serial(async () => {
      if (typeof hostId !== 'string' || !hostId) throw new Error('缺少 Host 标识');
      if (sessionId !== null && (typeof sessionId !== 'string' || !sessionId || Buffer.byteLength(sessionId) > 128)) {
        throw new Error('通知中的会话标识无效');
      }
      const existing = findHost(hostId);
      if (existing) {
        existing.active = hostId;
        showSelection(existing, true);
        updated();
        if (sessionId !== null) sessionInTab(existing.tabs[tabIndex(existing, hostId)], sessionId);
      } else {
        const result = await core('resolve_workspace', { hostId, sessionId });
        const url = remoteUrl(result?.url);
        if (!url || typeof result.clientId !== 'string' || !result.clientId || typeof result.hostName !== 'string') {
          throw new Error('无效的工作区地址或标识');
        }
        const identity = encodeURIComponent(JSON.stringify({ origin: url.origin, clientId: result.clientId }));
        const view = new WebContentsView({ webPreferences: {
          ...SECURE, partition: 'persist:dsh-remote', focusOnNavigation: false,
          preload: path.join(__dirname, 'workspace-identity.cjs'),
          additionalArguments: [`--dsh-workspace-identity=${identity}`],
        } });
        const contents = view.webContents;
        let g;
        let created = false;
        try {
          await loadRemote(contents, url);
          g = localGroup(sender) ?? [...groups.values()].at(-1);
          if (!g) {
            created = true;
            g = await createGroup();
          }
          g.win.contentView.addChildView(view);
          g.tabs.push({ hostId, hostName: names.get(hostId) ?? result.hostName, view, contents, origin: url.origin });
        } catch (error) {
          closeContents(contents);
          if (created && g && !g.win.isDestroyed()) g.win.destroy();
          throw error;
        }
        g.active = hostId;
        showSelection(g, true);
        updated();
      }
      await remember(hostId);
    });
  }

  async function snapshot(sender) {
    if (!localGroup(sender)) throw new Error('仅限本地页签栏');
    const hosts = await core('list_hosts');
    const g = localGroup(sender);
    if (!g) throw new Error('工作区窗口已关闭');
    return {
      group: { id: g.id, tabs: g.tabs.map(({ hostId, hostName }) => ({ hostId, hostName })), active: g.active },
      groups: [...groups.values()].filter((other) => other !== g && other.tabs.length).map((other) => ({ id: other.id, title: title(other) })),
      hosts: hosts.filter((h) => h.endpoints.length && !findHost(h.hostId))
        .map((h) => ({ id: h.hostId, name: h.displayName ?? h.hostName })),
    };
  }

  function action(sender, input) {
    const g = localGroup(sender);
    if (!g) throw new Error('仅限本地页签栏');
    const { hostId, action: kind, destination } = input ?? {};
    if (typeof hostId !== 'string' || !hostId) throw new Error('缺少 Host 标识');
    // Capture the real drop location before waiting behind a pending open.
    const point = kind === 'drop' ? screen.getCursorScreenPoint() : null;
    return serial(async () => {
      if (g.win.isDestroyed()) throw new Error('工作区窗口已关闭');
      const index = tabIndex(g, hostId);
      switch (kind) {
        case 'select':
          g.active = hostId;
          showSelection(g, true);
          updated();
          return remember(hostId);
        case 'close': return closeTab(g, index);
        case 'reorder': {
          const to = tabIndex(g, destination);
          g.tabs.splice(to, 0, g.tabs.splice(index, 1)[0]);
          return updated();
        }
        case 'move': {
          const to = groups.get(destination);
          if (!to?.tabs.length) throw new Error('目标窗口已关闭');
          return move(g, hostId, to);
        }
        case 'detach': return move(g, hostId);
        case 'drop': {
          if (contains(g.win.getBounds(), point)) return;
          const to = [...groups.values()].reverse().find((other) => {
            if (other === g || !other.win.isVisible() || other.win.isMinimized()) return false;
            const bounds = other.win.getContentBounds();
            if (MAC) bounds.y = other.win.getBounds().y;
            return contains({ ...bounds, height: Math.min(BAR, bounds.height) }, point);
          });
          return move(g, hostId, to, point);
        }
        default: throw new Error('不支持的页签操作');
      }
    });
  }

  function hostsChanged(hosts) {
    names = new Map(hosts.map(({ hostId, displayName, hostName }) => [hostId, displayName ?? hostName]));
    for (const g of groups.values()) {
      for (const tab of g.tabs) tab.hostName = names.get(tab.hostId) ?? tab.hostName;
    }
    updated();
  }

  function forget(hostId) {
    return serial(() => {
      const g = findHost(hostId);
      if (g) closeTab(g, tabIndex(g, hostId));
    });
  }

  // Callers report open/action failures in their own chrome, manager or notification path.
  return { open, snapshot, action, hostsChanged, forget, accepts };
}

module.exports = { createWorkspaces };
