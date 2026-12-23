import { checkAndInstallUpdate } from './updater.js';

const platform = window.__DSH_DESKTOP__ ?? window.__DSH_MOBILE__ ?? {};
const invoke = platform.core?.invoke || (async () => { throw new Error('本机连接服务不可用'); });
const listen = platform.event?.listen || (async () => () => {});
const $ = (id) => document.getElementById(id);
const model = { hosts: [], discovered: [], ready: false, scanning: false, scanned: false, scanPending: false, scanError: '', tailscale: null, mutating: false, hostDialog: null, removeId: null, settings: null };
const preferences = ['autoStart', 'closeToTray', 'autoCheckUpdates', 'reopenLastHost'];
const message = (error) => error?.message || String(error);
const escape = (value) => String(value ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hostName = (host) => host.displayName || host.hostName || host.hostId.slice(0, 8);
const savedHost = (id) => model.hosts.find((host) => host.hostId === id);
const sourceName = (source) => ({ lan: '局域网', tailscale: 'Tailscale', manual: '手动' }[source] || '已保存');
const icon = (name) => `<svg class="icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
const openedAt = new Intl.DateTimeFormat(document.documentElement.lang, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

function feedback(id, text, error = false) {
  const element = $(id);
  element.textContent = text;
  element.classList.toggle('error', error);
}
const status = (text, error) => feedback('status', text, error);

function showPage(button) {
  if (button.hasAttribute('aria-current')) return;
  const current = $('navigation').querySelector('[aria-current]');
  $(`page-${current.dataset.page}`).hidden = true;
  current.removeAttribute('aria-current');
  const { page } = button.dataset;
  button.setAttribute('aria-current', 'page');
  $(`page-${page}`).hidden = false;
  const heading = $(`heading-${page}`);
  document.title = `DSH Client — ${heading.textContent}`;
  $('content').scrollTop = 0;
  heading.focus();
}

function routes(endpoints, showPriority = false) {
  return endpoints.map((ep, i) => `<li>${icon('globe')}<span class="address">${escape(ep.url)}</span><small>${escape(sourceName(ep.source))}${showPriority && i === 0 && endpoints.length > 1 ? ' · 优先' : ''}</small></li>`).join('');
}

function dismissCardMenus(except) {
  for (const menu of document.querySelectorAll('.card-menu[open]')) {
    if (menu !== except) menu.open = false;
  }
}

function connectionLabel(host) {
  if (host.online) return '● 通知在线';
  if (!host.endpoints?.length) return '缺少地址';
  return host.lastError ? '● 通知未连接' : '等待连接';
}

function usageLabel(host) {
  const date = new Date(Number(host.lastUsedAt) * 1000);
  return host.lastUsedAt && !Number.isNaN(date.valueOf()) ? `上次打开 · ${openedAt.format(date)}` : '无最近打开记录';
}

function hostCard(host) {
  const id = escape(host.hostId);
  const name = escape(hostName(host));
  const hasAddress = Boolean(host.endpoints?.length);
  return `<article class="host-card" data-card="${id}">
    <div class="card-top"><div class="card-heading"><h3>${name}</h3><span class="badge${host.online ? ' online' : ''}">${connectionLabel(host)}</span></div>
      <details class="card-menu"><summary aria-label="${name}的连接操作">${icon('more')}</summary><div class="card-menu-content">
        <button data-action="rename" data-host="${id}">重命名</button><button data-action="remove" data-host="${id}">移除</button>
      </div></details>
    </div>
    <div class="card-meta">${hasAddress ? `<ul class="routes">${routes(host.endpoints, true)}</ul>` : '<p class="field-note">暂无可用地址，请前往「网络发现」。</p>'}
      <p class="connection-error muted" ${host.lastError ? '' : 'hidden'}>${host.lastError ? `通知连接：${escape(host.lastError)}` : ''}</p>
    </div>
    <div class="card-foot"><small>${usageLabel(host)}</small><button class="primary" data-action="open" data-host="${id}" ${hasAddress ? '' : 'disabled'}>打开 DSH →</button></div>
  </article>`;
}

function newRoutes(host) {
  const saved = savedHost(host.hostId);
  return (host.endpoints || []).filter((ep) => !saved?.endpoints?.some((known) => known.url === ep.url));
}

function discoveryRow(host) {
  const saved = savedHost(host.hostId);
  return `<li class="discovery-row"><span class="list-icon">${icon('server')}</span><div class="discovery-name"><strong>${escape(hostName(saved || host))}</strong><ul class="routes">${routes(newRoutes(host))}</ul></div>
    <button class="text-button" data-action="discovered" data-host="${escape(host.hostId)}">${saved ? '确认新增地址' : '+ 添加'}</button></li>`;
}

function renderControls() {
  const busy = !model.ready || model.scanning || model.mutating;
  $('discover').disabled = busy;
  $('tailscale-name').readOnly = busy;
  for (const button of $('content').querySelectorAll('[data-action]:not([data-action="open"])')) button.disabled = busy;
}

function renderHosts() {
  if (!model.ready) return;
  const found = model.discovered.filter((host) => newRoutes(host).length);
  $('saved-count').hidden = false;
  $('saved-count').textContent = model.hosts.length;
  $('connections-note').textContent = `已保存 ${model.hosts.length} 个 DSH Web 连接；如需查找新连接，请前往「网络发现」。`;
  $('saved-hosts').innerHTML = `${model.hosts.map(hostCard).join('')}<button class="add-card" data-action="add">${icon('plus')}添加新连接<small>手动输入 DSH Web 地址</small></button>`;
  $('found-count').hidden = !model.scanned;
  $('found-count').textContent = found.length;
  $('discovered-hosts').hidden = !found.length;
  $('discovered-hosts').innerHTML = found.map(discoveryRow).join('');
  $('discovery-note').hidden = !model.scanned && !found.length;
  renderScanStatus(found.length);
  renderControls();
}

function renderScanStatus(count) {
  $('scan-spinner').hidden = !model.scanning;
  feedback('scan-status', model.scanning ? '正在扫描 DSH Web 服务…'
    : model.scanError || (model.scanned ? (count ? `找到 ${count} 个可添加或待确认的 Host` : '扫描完成，没有新连接或待确认的地址。') : '等待扫描…'), !model.scanning && Boolean(model.scanError));
  const note = $('tailscale-note');
  const name = $('tailscale-name').defaultValue || $('tailscale-name').placeholder;
  note.textContent = ({
    targetUnavailable: `未获得 ${name} 的 Tailscale IPv4。请检查设备名、手机的 Tailscale 连接和 DNS 设置。`,
    noHost: `已取得 ${name} 的 Tailscale IPv4，但未发现 DSH Host。请检查主机桥接、尾网访问权限和端口。`,
    pending: `已收到 ${name} 上的 DSH 发现回复；仍需确认新增地址并完成配对。`,
    verified: `已验证 ${name} 上的 DSH Host。`,
    unavailable: '未从本机 Tailscale 获取到可扫描的 IPv4 节点。本次仅扫描局域网；也可以手动添加地址。',
  })[model.tailscale] || '';
  note.hidden = !note.textContent;
}

function applyHostUpdate(payload) {
  const host = savedHost(payload.hostId);
  if (!host) return;
  Object.assign(host, payload);
  const card = [...$('saved-hosts').children].find((element) => element.dataset.card === host.hostId);
  if (!card) return;
  const badge = card.querySelector('.badge');
  badge.textContent = connectionLabel(host);
  badge.classList.toggle('online', host.online);
  const error = card.querySelector('.connection-error');
  error.hidden = !host.lastError;
  error.textContent = host.lastError ? `通知连接：${host.lastError}` : '';
  card.querySelector('.card-foot small').textContent = usageLabel(host);
}

function startNotifications() {
  return Promise.all(model.hosts.filter((host) => host.endpoints?.length).map(({ hostId }) => invoke('connect_host', { hostId }).catch(() => {})));
}

function flushScan() {
  if (model.scanPending) void discover(true);
}

async function discover(automatic = false) {
  if (!model.ready || model.scanning || model.mutating || model.hostDialog || model.removeId) {
    model.scanPending ||= automatic;
    return;
  }
  model.scanPending = false;
  model.scanning = true;
  renderScanStatus();
  renderControls();
  try {
    const target = $('tailscale-name');
    const manualTarget = !automatic && !$('tailscale-target').hidden;
    const syncTarget = manualTarget || target.value === target.defaultValue;
    const { hosts, discovered, tailscale, tailscaleName } = await invoke('discover_hosts', manualTarget ? { tailscaleName: target.value } : {});
    if (typeof tailscaleName === 'string') {
      target.defaultValue = tailscaleName === target.placeholder ? '' : tailscaleName;
      if (syncTarget) target.value = target.defaultValue;
    }
    model.hosts = hosts;
    model.discovered = discovered;
    model.tailscale = tailscale;
    model.scanned = true;
    model.scanError = '';
    await startNotifications();
  } catch (error) { model.scanError = `扫描失败：${message(error)}`; }
  finally { model.scanning = false; renderHosts(); flushScan(); }
}

function openHostDialog(mode, host) {
  const form = $('host-form');
  const { endpoint, displayName, hostId } = form.elements;
  const manual = mode === 'add';
  const rename = mode === 'rename';
  const existing = host && savedHost(host.hostId);
  const endpoints = mode === 'discovered' ? newRoutes(host) : [];
  form.reset();
  $('host-dialog-title').textContent = rename ? '重命名连接' : manual ? '手动添加连接' : existing ? '确认新增地址' : '添加发现的连接';
  $('host-dialog-note').textContent = rename ? '显示名称仅在当前客户端有效。留空将恢复主机名称。'
    : manual ? '请输入局域网或 Tailscale 上的 DSH Web 地址。' : '将下列地址保存到发现的 Host。需要授权时，打开 DSH 后按页面提示操作。';
  $('endpoint-fields').hidden = endpoint.disabled = rename;
  endpoint.readOnly = !manual;
  endpoint.value = endpoints[0]?.url || '';
  $('manual-pairing').hidden = hostId.disabled = !manual;
  $('dialog-routes').hidden = endpoints.length <= 1;
  $('dialog-routes').innerHTML = endpoints.length > 1 ? routes(endpoints) : '';
  displayName.value = existing?.displayName || '';
  displayName.placeholder = host ? host.hostName || '使用主机名称' : '例如：办公室 Mac';
  feedback('host-error', '');
  model.hostDialog = { mode, hostId: host?.hostId };
  $('host-dialog').showModal();
  (manual ? endpoint : displayName).focus();
}

async function changeHosts(dialog, work) {
  if (model.mutating || model.scanning) return;
  model.mutating = true;
  for (const button of dialog.querySelectorAll('button')) button.disabled = true;
  renderControls();
  try { await work(); }
  finally {
    model.mutating = false;
    for (const button of dialog.querySelectorAll('button')) button.disabled = false;
    renderControls();
    flushScan();
  }
}

async function submitHost(event) {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const form = event.currentTarget;
  const dialog = $('host-dialog');
  const { mode, hostId } = model.hostDialog;
  const data = new FormData(form);
  const displayName = data.get('displayName').trim();
  await changeHosts(dialog, async () => {
    feedback('host-error', '');
    try {
      let savedId = hostId;
      if (mode === 'add') {
        const host = await invoke('validate_and_save_host', { endpoint: data.get('endpoint'), expectedHostId: data.get('hostId').trim() || null, displayName: displayName || null });
        savedId = host.hostId;
        const index = model.hosts.findIndex((item) => item.hostId === savedId);
        if (index < 0) model.hosts.push(host);
        else model.hosts[index] = host;
      } else if (mode === 'discovered') {
        model.hosts = await invoke('save_discovered_host', { hostId, displayName: displayName || null });
        model.discovered = model.discovered.filter((host) => host.hostId !== hostId);
      } else {
        model.hosts = await invoke('rename_host', { hostId, displayName });
      }
      dialog.close();
      renderHosts();
      if (mode !== 'rename') await startNotifications();
      status(`已保存 ${hostName(savedHost(savedId))}`);
    } catch (error) { feedback('host-error', `保存失败：${message(error)}`, true); }
  });
}

async function hostAction(event) {
  const button = event.target.closest('[data-action]');
  if (!button || button.disabled) return;
  const { host: hostId, action } = button.dataset;
  if (action === 'open') {
    button.disabled = true;
    status('');
    try { await invoke('open_host', { hostId, sessionId: null }); }
    catch (error) { status(`打开失败：${message(error)}`, true); }
    finally { button.disabled = false; }
    return;
  }
  if (action === 'add') return openHostDialog(action);
  const host = action === 'discovered' ? model.discovered.find((item) => item.hostId === hostId) : savedHost(hostId);
  if (!host) return;
  button.closest('details')?.removeAttribute('open');
  if (action === 'remove') {
    model.removeId = hostId;
    $('remove-name').textContent = hostName(host);
    feedback('remove-error', '');
    $('remove-dialog').showModal();
  } else openHostDialog(action, host);
}

async function removeHost(event) {
  if (event.submitter?.value === 'cancel') return;
  event.preventDefault();
  const dialog = $('remove-dialog');
  await changeHosts(dialog, async () => {
    feedback('remove-error', '');
    try {
      model.hosts = await invoke('forget_host', { hostId: model.removeId });
      dialog.close();
      renderHosts();
      status('已移除连接');
    } catch (error) { feedback('remove-error', `移除失败：${message(error)}`, true); }
  });
}

function applySettings(settings) {
  model.settings = settings;
  const fields = $('settings-form').elements;
  fields.clientName.value = settings.clientName;
  fields.clientId.value = settings.clientId;
  for (const key of preferences) fields[key].checked = settings[key];
  $('device').hidden = false;
  $('device-avatar').textContent = Array.from(settings.clientName)[0]?.toUpperCase() || 'D';
  $('device-name').textContent = $('device-name').title = settings.clientName;
  const id = settings.clientId;
  $('device-id').textContent = `设备 ID · ${id.length > 10 ? `${id.slice(0, 4)}…${id.slice(-4)}` : id}`;
  $('device-id').title = id;
  $('app-version').textContent = `版本 v${settings.version}`;
  $('desktop-settings').hidden = !settings.desktop;
  $('auto-update-row').hidden = $('check-update').hidden = !settings.desktop || !settings.updatesAvailable;
  $('settings-form').hidden = $('save-settings').hidden = false;
}

function settingsBusy(busy) {
  $('save-settings').disabled = busy;
  const fields = $('settings-form').elements;
  fields.clientName.disabled = busy;
  for (const key of preferences) fields[key].disabled = busy || !model.settings?.desktop;
}

async function loadSettings() {
  $('retry-settings').hidden = true;
  feedback('settings-status', '正在读取设置…');
  try {
    const settings = await invoke('get_shell_settings');
    applySettings(settings);
    settingsBusy(false);
    feedback('settings-status', '');
    if (settings.autoCheckUpdates) void checkUpdates(true);
  } catch (error) {
    feedback('settings-status', `读取设置失败：${message(error)}`, true);
    $('retry-settings').hidden = false;
  }
}

async function saveSettings(event) {
  event.preventDefault();
  if ($('save-settings').disabled || !model.settings) return;
  const fields = event.currentTarget.elements;
  const settings = { clientName: fields.clientName.value };
  for (const key of preferences) settings[key] = fields[key].checked;
  settingsBusy(true);
  feedback('settings-status', '正在保存设置…');
  try {
    applySettings(await invoke('save_shell_settings', { settings }));
    feedback('settings-status', '设置已保存');
  } catch (error) { feedback('settings-status', `保存设置失败：${message(error)}`, true); }
  finally { settingsBusy(false); }
}

async function checkUpdates(automatic = false) {
  const button = $('check-update');
  if (!model.settings?.updatesAvailable || button.disabled) return;
  const report = (text, error) => feedback('update-status', text, error);
  button.disabled = true;
  report('正在检查更新…');
  try {
    const result = await checkAndInstallUpdate(report);
    report(automatic && !result.available ? '' : result.message);
  } catch (error) { report(`更新失败：${message(error)}`, true); }
  finally { button.disabled = false; }
}

async function main() {
  document.addEventListener('click', (event) => dismissCardMenus(event.target.closest('.card-menu')), true);
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || event.defaultPrevented) return;
    const menu = document.querySelector('.card-menu[open]');
    if (!menu) return;
    menu.open = false;
    if (menu.contains(document.activeElement)) menu.querySelector('summary').focus();
    event.preventDefault();
  });
  $('navigation').addEventListener('click', (event) => {
    const button = event.target.closest('[data-page]');
    if (button) showPage(button);
  });
  $('content').addEventListener('click', hostAction);
  $('tailscale-target').hidden = !window.__DSH_MOBILE__;
  $('discovery-form').addEventListener('submit', (event) => { event.preventDefault(); void discover(); });
  $('host-form').addEventListener('submit', submitHost);
  $('remove-form').addEventListener('submit', removeHost);
  $('settings-form').addEventListener('submit', saveSettings);
  $('retry-settings').addEventListener('click', loadSettings);
  $('check-update').addEventListener('click', () => checkUpdates());
  for (const [id, field] of [['host-dialog', 'hostDialog'], ['remove-dialog', 'removeId']]) {
    $(id).addEventListener('cancel', (event) => { if (model.mutating) event.preventDefault(); });
    $(id).addEventListener('close', () => { model[field] = null; flushScan(); });
  }
  window.addEventListener('online', () => { status(''); void discover(true); });
  window.addEventListener('offline', () => status('网络已断开，等待恢复…', true));
  void loadSettings();
  try {
    await Promise.all([
      listen('workspace-error', ({ payload }) => status(`打开失败：${payload}`, true)),
      listen('workspace-warning', ({ payload }) => status(payload, true)),
      listen('notification-error', ({ payload }) => status(payload, true)),
      listen('host-status', ({ payload }) => applyHostUpdate(payload)),
      listen('host-used', ({ payload }) => applyHostUpdate(payload)),
      listen('bridge-event', ({ payload }) => { if (payload.type === 'endpoints-updated') void discover(true); }),
    ]);
    model.hosts = await invoke('list_hosts');
    model.ready = true;
    status('');
    renderHosts();
    await Promise.all([startNotifications(), discover(true)]);
  } catch (error) { status(`初始化失败：${message(error)}`, true); }
}
main();
