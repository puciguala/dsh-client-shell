import { checkAndInstallUpdate } from './updater.js';

const tauri = window.__TAURI__ || {};
const invoke = tauri.core?.invoke || (async () => { throw new Error('Tauri bridge unavailable'); });
const listen = tauri.event?.listen || (async () => () => {});

const model = { clientId: '', hosts: [], activeHostId: '', status: '', discoveryBusy: false };
const $ = (id) => document.getElementById(id);

function setStatus(message, error = false) { model.status = message; $('status').textContent = message; $('status').className = `status ${error ? 'error' : 'muted'}`; }
function esc(value) { return String(value || '').replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char])); }
function hostUrl(host) { return `${host.endpoint.replace(/\/$/, '')}/?dshClientId=${encodeURIComponent(model.clientId)}&dshClientMode=client&dshClientName=${encodeURIComponent(host.clientName || '')}&dshClientPlatform=${encodeURIComponent(navigator.platform)}&dshClientVersion=0.1.0`; }

function renderHosts() {
  $('client-id').textContent = model.clientId ? ` · ${model.clientId}` : '';
  $('host-list').innerHTML = model.hosts.length ? model.hosts.map((host) => `<button class="host-card ${host.hostId === model.activeHostId ? 'active' : ''}" data-host-id="${esc(host.hostId)}"><span class="host-title"><span>${esc(host.hostName || host.hostId.slice(0, 8))}</span><span>${host.online ? '●' : '○'}</span></span><span class="host-meta">${esc(host.hostId)}<br>${esc(host.endpoint || '无地址')}<br>${esc(host.lastError || host.source || '')}</span></button>`).join('') : '<p class="muted">还没有 Host。可刷新发现或手动添加。</p>';
  document.querySelectorAll('[data-host-id]').forEach((button) => button.addEventListener('click', () => selectHost(button.dataset.hostId)));
}

function renderTabs() {
  $('tabs').innerHTML = model.hosts.map((host) => `<button class="tab ${host.hostId === model.activeHostId ? 'active' : ''}" data-tab-id="${esc(host.hostId)}">${esc(host.hostName || host.hostId.slice(0, 8))}</button>`).join('');
  document.querySelectorAll('[data-tab-id]').forEach((button) => button.addEventListener('click', () => selectHost(button.dataset.tabId)));
}

function renderFrames() {
  $('empty').style.display = model.activeHostId ? 'none' : 'block';
  $('frames').innerHTML = model.hosts.map((host) => `<iframe class="frame" data-frame-id="${esc(host.hostId)}" title="${esc(host.hostName || host.hostId)}" src="${esc(hostUrl(host))}" loading="${host.hostId === model.activeHostId ? 'eager' : 'lazy'}"></iframe>`).join('');
  document.querySelectorAll('[data-frame-id]').forEach((frame) => { frame.style.display = frame.dataset.frameId === model.activeHostId ? 'block' : 'none'; });
}

function render() { renderHosts(); renderTabs(); renderFrames(); }

function selectHost(hostId) { model.activeHostId = hostId; render(); setStatus(`已打开 ${model.hosts.find((host) => host.hostId === hostId)?.hostName || hostId}`); invoke('set_active_host', { host_id: hostId }).catch(() => {}); }
function openSession(hostId, sessionId) { const host = model.hosts.find((item) => item.hostId === hostId); if (!host) return; selectHost(hostId); const frame = document.querySelector(`[data-frame-id="${CSS.escape(hostId)}"]`); if (frame) frame.src = `${hostUrl(host)}&dshOpenSession=${encodeURIComponent(sessionId)}`; }

async function loadHosts() { model.hosts = await invoke('list_hosts'); if (!model.activeHostId && model.hosts[0]) model.activeHostId = model.hosts[0].hostId; render(); await Promise.all(model.hosts.map((host) => invoke('connect_host', { host_id: host.hostId }).catch(() => {}))); }

async function discover() {
  if (model.discoveryBusy) return;
  model.discoveryBusy = true; setStatus('正在发现 Host…');
  try { const found = await invoke('discover_hosts'); model.hosts = found; if (!model.activeHostId && found[0]) model.activeHostId = found[0].hostId; render(); await Promise.all(found.map((host) => invoke('connect_host', { host_id: host.hostId }).catch(() => {}))); setStatus(`发现完成：${found.length} 个 Host`); }
  catch (error) { setStatus(`发现失败：${error.message || error}`, true); }
  finally { model.discoveryBusy = false; }
}

function openHostDialog() {
  const dialog = $('host-dialog'); const form = $('host-form'); dialog.showModal();
  form.onsubmit = async (event) => { event.preventDefault(); const data = new FormData(form); try { const host = await invoke('validate_and_save_host', { expected_host_id: data.get('hostId') || null, endpoint: data.get('endpoint') }); model.hosts = [...model.hosts.filter((item) => item.hostId !== host.hostId), host]; model.activeHostId = host.hostId; dialog.close(); render(); setStatus(`已连接 ${host.hostName}`); await invoke('connect_host', { host_id: host.hostId }); } catch (error) { setStatus(`地址校验失败：${error.message || error}`, true); } };
}

function openSettings() {
  const dialog = $('settings-dialog'); const form = $('settings-form'); form.elements.clientName.value = localStorage.getItem('dshClientName') || ''; dialog.showModal();
  form.onsubmit = async (event) => { event.preventDefault(); localStorage.setItem('dshClientName', form.elements.clientName.value); await invoke('set_client_name', { client_name: form.elements.clientName.value }).catch(() => {}); dialog.close(); model.hosts = model.hosts.map((host) => ({ ...host, clientName: form.elements.clientName.value })); render(); };
}

async function handleBridgeEvent(event) {
  if (!event) return;
  if (event.type === 'endpoints-updated') { const host = model.hosts.find((item) => item.hostId === event.hostId); if (host && event.lanAddresses?.length) host.endpoint = `http://${event.lanAddresses[0]}:${event.tcpPort || 3081}`; render(); }
  if (event.type === 'host-updated') { const host = model.hosts.find((item) => item.hostId === event.hostId); if (host) host.hostName = event.hostName; render(); }
  if (event.type === 'client-updated') return;
  if (event.type === 'round-finished' || event.type === 'needs-attention') setStatus(`${event.hostName || 'DSH'}：${event.sessionTitle || '会话'} ${event.type === 'needs-attention' ? '需要处理' : '已完成'}`);
}

async function main() {
  try { model.clientId = await invoke('get_client_id'); } catch (error) { setStatus(`初始化失败：${error.message || error}`, true); return; }
  await loadHosts();
  $('discover').addEventListener('click', discover); $('add-host').addEventListener('click', openHostDialog); $('settings').addEventListener('click', openSettings);
  $('check-update').addEventListener('click', async () => { setStatus('正在检查更新…'); try { const result = await checkAndInstallUpdate((message) => setStatus(message)); setStatus(result.message); } catch (error) { setStatus(`更新失败：${error.message || error}`, true); } });
  await listen('bridge-event', (event) => handleBridgeEvent(event.payload));
  if (tauri.notification?.onAction) await tauri.notification.onAction((event) => { const extra = event.notification?.extra || {}; if (extra.hostId && extra.sessionId) openSession(extra.hostId, extra.sessionId); else if (extra.hostId) selectHost(extra.hostId); });
  window.addEventListener('online', discover); window.addEventListener('offline', () => setStatus('网络已断开，等待恢复…', true)); window.addEventListener('focus', () => invoke('set_presence', { foreground: true, visible: true, active_session_id: null }).catch(() => {})); window.addEventListener('blur', () => invoke('set_presence', { foreground: false, visible: false, active_session_id: null }).catch(() => {}));
  if (!model.hosts.length) discover(); else setStatus(`已加载 ${model.hosts.length} 个 Host`);
}
main();
