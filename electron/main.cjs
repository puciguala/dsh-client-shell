const { app, BrowserWindow, Menu, Notification, Tray, dialog, ipcMain, nativeImage, session } = require('electron');
const { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, rmSync } = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createCore } = require('./core.cjs');
const { autoStart, verifyUpdateManifest } = require('./desktop-helpers.cjs');
const { createWorkspaces } = require('./workspaces.cjs');
const { createUpdater } = require('./updater.cjs');

const ID = 'local.dsh.client';
const ROOT = path.join(__dirname, '..');
const ICON = path.join(ROOT, 'assets', 'icon.png');
const PRELOAD = path.join(__dirname, 'preload.cjs');
const EVENT = 'dsh-shell:event';
const localPages = new WeakMap();
const notificationRefs = new Set();
const testProfile = !app.isPackaged && process.env.DSH_SHELL_TEST_PROFILE;
if (testProfile && path.isAbsolute(testProfile)) app.setPath('userData', testProfile);

let manager, tray, runtime, workspaces, updater;
let quitting = false;
let closeToTray = false;

function attachLocal(contents, page) {
  if (page !== 'index.html' && page !== 'workspace.html') throw new Error('不支持的本地页面');
  const file = path.join(ROOT, 'src', page);
  const url = pathToFileURL(file).href;
  localPages.set(contents, { page, url });
  contents.on('will-navigate', (event) => event.preventDefault());
  contents.on('will-redirect', (event) => event.preventDefault());
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  return contents.loadFile(file);
}

function send(name, payload, target = manager?.webContents) {
  if (target && !target.isDestroyed()) target.send(EVENT, name, payload);
}

function showManager() {
  if (manager && !manager.isDestroyed()) {
    if (manager.isMinimized()) manager.restore();
    manager.show();
    manager.focus();
    return;
  }
  const window = new BrowserWindow({
    width: 1024, height: 760, minWidth: 360, minHeight: 520, useContentSize: true, title: 'DSH Client', icon: ICON,
    webPreferences: { preload: PRELOAD, sandbox: true, contextIsolation: true, nodeIntegration: false, webSecurity: true },
  });
  manager = window;
  window.on('close', (event) => {
    if (!quitting && closeToTray && tray) {
      event.preventDefault();
      window.hide();
    }
  });
  window.on('closed', () => { if (manager === window) manager = undefined; });
  void attachLocal(window.webContents, 'index.html').catch((error) => dialog.showErrorBox('无法打开连接管理', error.message));
}

function reportError(message) {
  const window = manager;
  showManager();
  if (window === manager && !manager.webContents.isLoadingMainFrame()) send('workspace-error', String(message));
  else {
    const target = manager.webContents;
    target.once('did-finish-load', () => send('workspace-error', String(message), target));
  }
}

function launchHost(hostId, sessionId = null) {
  void workspaces.open(hostId, sessionId).catch((error) => reportError(error.message));
}

function refreshHosts(hosts) {
  workspaces.hostsChanged(hosts);
  const mac = process.platform === 'darwin';
  const connections = [{ label: '连接管理', click: showManager }];
  if (hosts.length) connections.push({ type: 'separator' });
  for (const host of hosts) connections.push({
    label: host.displayName || host.hostName,
    enabled: !!host.endpoints.length,
    click: () => launchHost(host.hostId),
  });
  const menu = [];
  if (mac) menu.push(
    { label: 'DSH Client', submenu: [{ role: 'hide' }, { role: 'hideOthers' }, { type: 'separator' }, { role: 'quit' }] },
    { label: '编辑', submenu: [{ role: 'undo' }, { role: 'redo' }, { type: 'separator' }, { role: 'cut' }, { role: 'copy' }, { role: 'paste' }, { role: 'selectAll' }] },
  );
  menu.push({ id: 'connections', label: '连接', submenu: connections });
  if (mac) menu.push({ label: '窗口', submenu: [{ role: 'minimize' }, { role: 'close' }] });
  Menu.setApplicationMenu(Menu.buildFromTemplate(menu));
}

function setupTray() {
  try {
    let image = nativeImage.createFromPath(ICON);
    if (process.platform === 'darwin') {
      const retina = image.resize({ width: 36, height: 36, quality: 'best' });
      image = image.resize({ width: 18, height: 18, quality: 'best' });
      image.addRepresentation({ scaleFactor: 2, buffer: retina.toPNG() });
    }
    tray = new Tray(image);
    tray.setToolTip('DSH Client');
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: '显示连接管理', click: showManager },
      { label: '退出 DSH Client', click: () => app.quit() },
    ]));
  } catch (error) {
    tray?.destroy();
    tray = undefined;
    console.error('Could not create the DSH Client tray:', error.message);
  }
}

function showNotification({ host, event }) {
  if (!Notification.isSupported()) throw new Error('当前系统无法显示通知');
  const finished = event.type === 'round-finished';
  const sessionId = typeof event.sessionId === 'string' && event.sessionId.length <= 128 ? event.sessionId : '';
  const macAction = process.platform === 'darwin' && !!sessionId;
  const notification = new Notification({
    title: `${host.displayName || host.hostName} · ${event.sessionTitle ?? 'DSH'}`,
    body: event.summary ?? (finished ? '这一轮已结束。' : '这个会话需要处理。'),
    silent: event.sound !== true,
    ...(macAction && { actions: [{ type: 'button', text: '打开会话' }] }),
  });
  // Retain the native object so clicks on Notification Center history still work.
  notificationRefs.add(notification);
  notification.on('close', () => notificationRefs.delete(notification));
  notification.on('failed', (_event, error) => {
    notificationRefs.delete(notification);
    send('notification-error', `收到 Host 通知，但提交给系统失败：${error}`);
  });
  if (sessionId) {
    notification.on('click', () => launchHost(host.hostId, sessionId));
    if (macAction) notification.on('action', () => launchHost(host.hostId, sessionId));
  }
  notification.show();
}

async function pairingCookie({ endpoint, cookieName } = {}) {
  const url = new URL(endpoint);
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || !/^(?:dsh-auth-[\w-]{43}|dsh_mobile_token)$/.test(cookieName)) return null;
  const cookies = await session.fromPartition('persist:dsh-remote').cookies.get({ url: `${url.origin}/_dsh-bridge/ws`, name: cookieName });
  const host = (value) => value?.replace(/^\.|^\[|\]$/g, '').toLowerCase();
  return cookies.find((cookie) => cookie.path === '/' && host(cookie.domain) === host(url.hostname) &&
    (!cookie.secure || url.protocol === 'https:'))?.value ?? null;
}

function coreEvent(name, payload) {
  if (name === 'notification') {
    try { showNotification(payload); }
    catch (error) { send('notification-error', error.message); }
  } else if (name === 'host-used' || name === 'host-status' || name === 'bridge-event') send(name, payload);
}

function statePath() {
  const current = path.join(app.getPath('userData'), 'state.json');
  if (testProfile) return current;
  const base = process.platform === 'linux'
    ? process.env.XDG_DATA_HOME || path.join(app.getPath('home'), '.local', 'share')
    : app.getPath('appData');
  const legacy = path.join(base, ID, 'state.json');
  if (!existsSync(current) && current !== legacy && existsSync(legacy)) {
    mkdirSync(path.dirname(current), { recursive: true });
    const stage = mkdtempSync(path.join(path.dirname(current), '.migration-'));
    try {
      const copy = path.join(stage, 'state.json');
      copyFileSync(legacy, copy);
      linkSync(copy, current);
      return current;
    } catch (error) { if (error.code !== 'EEXIST') throw error; }
    finally { rmSync(stage, { recursive: true, force: true }); }
  }
  return current;
}

async function core(method, args) {
  if (method === 'auto_start_enabled') return autoStart(app);
  if (method === 'set_auto_start') return autoStart(app, args.enabled);
  if (method === 'verify_update_manifest') return verifyUpdateManifest(args.manifest, args.signature);
  return runtime.call(method, args);
}

function settingsView(preferences, autoStart) {
  closeToTray = !!tray && preferences.closeToTray;
  return { ...preferences, autoStart, closeToTray, desktop: true, version: app.getVersion(),
    updatesAvailable: updater.enabled, autoCheckUpdates: updater.enabled && preferences.autoCheckUpdates };
}

async function getSettings() {
  const [preferences, autoStart] = await Promise.all([core('get_preferences'), core('auto_start_enabled')]);
  return settingsView(preferences, autoStart);
}

async function saveSettings({ settings }) {
  if (!settings || typeof settings.clientName !== 'string' ||
      ['autoStart', 'closeToTray', 'autoCheckUpdates', 'reopenLastHost'].some((key) => typeof settings[key] !== 'boolean')) {
    throw new Error('客户端设置无效');
  }
  if (settings.closeToTray && !tray) throw new Error('系统托盘不可用，无法启用关闭时隐藏');
  const previous = await core('get_preferences');
  const autoStart = await core('auto_start_enabled');
  if (autoStart !== settings.autoStart) await core('set_auto_start', { enabled: settings.autoStart });
  try {
    const next = await core('save_preferences', {
      clientName: settings.clientName, closeToTray: settings.closeToTray, reopenLastHost: settings.reopenLastHost,
      autoCheckUpdates: updater.enabled ? settings.autoCheckUpdates : previous.autoCheckUpdates,
    });
    return settingsView(next, settings.autoStart);
  } catch (error) {
    if (autoStart !== settings.autoStart) {
      try { await core('set_auto_start', { enabled: autoStart }); }
      catch (rollback) { throw new Error(`${error.message}；恢复开机自启设置也失败：${rollback.message}`); }
    }
    throw error;
  }
}

const connectionMethods = new Set(['list_hosts', 'get_client_identity', 'discover_hosts', 'validate_and_save_host', 'save_discovered_host', 'rename_host', 'forget_host', 'connect_host', 'disconnect_host', 'set_client_name']);
const hostChanges = new Set(['discover_hosts', 'validate_and_save_host', 'save_discovered_host', 'rename_host', 'forget_host']);

ipcMain.handle('dsh-shell:invoke', async ({ sender, senderFrame }, method, args = {}) => {
  const local = localPages.get(sender);
  if (!local || !senderFrame || senderFrame !== sender.mainFrame || senderFrame.url !== local.url) throw new Error('拒绝非本地窗口操作');
  if (args === null || typeof args !== 'object' || Array.isArray(args)) throw new Error('命令参数无效');
  if (method === 'open_host') return workspaces.open(args.hostId, args.sessionId ?? null, sender);
  if (local.page === 'workspace.html') {
    if (!workspaces.accepts(sender)) throw new Error('工作区窗口已关闭');
    if (method === 'workspace_tabs') return workspaces.snapshot(sender);
    if (method === 'tab_action') return workspaces.action(sender, args);
    if (process.platform === 'win32' && method === 'connections_menu') {
      const window = BrowserWindow.fromWebContents(sender);
      if (!window) throw new Error('工作区窗口已关闭');
      const menu = Menu.getApplicationMenu()?.getMenuItemById('connections')?.submenu;
      if (!menu) throw new Error('连接菜单尚未就绪');
      return menu.popup({ window, x: 10, y: 44 });
    }
    throw new Error('页签栏无权执行此命令');
  }
  if (method === 'get_shell_settings') return getSettings();
  if (method === 'save_shell_settings') return saveSettings(args);
  if (method === 'check_update') return updater.check();
  if (method === 'install_update') return updater.install((progress) => send('update-progress', progress, sender));
  if (connectionMethods.has(method)) {
    const result = await core(method, args);
    if (method === 'forget_host') await workspaces.forget(args.hostId);
    if (hostChanges.has(method)) refreshHosts(await core('list_hosts'));
    return result;
  }
  throw new Error('不支持的本地命令');
});

function launch() {
  const remoteSession = session.fromPartition('persist:dsh-remote');
  remoteSession.setPermissionCheckHandler(() => false);
  remoteSession.setPermissionRequestHandler((_contents, _permission, reply) => reply(false));
  runtime = createCore(statePath(), { onEvent: coreEvent, pairingCookie });
  updater = createUpdater({ app, core });
  workspaces = createWorkspaces({ core, attachLocal, reportError, reportWarning: (message) => send('workspace-warning', message) });
  setupTray();
  showManager();
  void Promise.all([core('list_hosts'), core('get_preferences')]).then(([hosts, preferences]) => {
    refreshHosts(hosts);
    closeToTray = !!tray && preferences.closeToTray;
    if (preferences.reopenLastHost && hosts.some((host) => host.hostId === preferences.lastHostId)) launchHost(preferences.lastHostId);
  }).catch((error) => reportError(error.message));
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  if (process.platform === 'win32') app.setAppUserModelId(ID);
  app.on('second-instance', () => { if (runtime) showManager(); });
  app.on('activate', () => {
    if (runtime && !BrowserWindow.getAllWindows().some((window) => window.isVisible())) showManager();
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => { quitting = true; });
  app.on('will-quit', () => runtime?.close());
  void app.whenReady().then(launch).catch((error) => {
    dialog.showErrorBox('无法启动 DSH Client', error.message);
    app.quit();
  });
}
