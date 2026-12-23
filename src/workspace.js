const { core, event } = window.__DSH_DESKTOP__;
document.documentElement.classList.toggle('mac-titlebar', window.__DSH_MAC_TITLEBAR__ === true);
const windows = window.__DSH_WIN_TITLEBAR__ === true;
document.documentElement.classList.toggle('win-titlebar', windows);
const connections = document.getElementById('connections');
connections.hidden = !windows;
connections.addEventListener('click', () => core.invoke('connections_menu').catch(report));
const tabs = document.getElementById('tabs');
const open = document.getElementById('open');
const message = document.getElementById('error');
let drag, pending, generation, notice;

function report(error) {
  message.textContent = String(error?.message ?? error);
  message.hidden = false;
  clearTimeout(notice);
  notice = setTimeout(() => { message.hidden = true; }, 3600);
}

async function refresh() {
  const request = (generation ?? 0) + 1;
  generation = request;
  const value = await core.invoke('workspace_tabs');
  if (generation !== request) return;
  if (drag) { pending = true; return; }
  const focused = document.activeElement?.closest('.tab')?.dataset.id;
  const closeFocused = document.activeElement?.classList.contains('tab-close');
  const group = value.group;
  tabs.replaceChildren(...group.tabs.map((item) => {
    const tab = document.createElement('div');
    tab.className = 'tab';
    tab.dataset.id = item.hostId;
    tab.setAttribute('role', 'presentation');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'tab-main';
    button.title = item.hostName;
    button.setAttribute('role', 'tab');
    button.setAttribute('aria-selected', String(item.hostId === group.active));
    button.tabIndex = item.hostId === group.active || item.hostId === focused ? 0 : -1;
    const text = document.createElement('span');
    text.textContent = item.hostName;
    button.append(text);
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'tab-close';
    close.title = `关闭页签：${button.title}`;
    close.setAttribute('aria-label', close.title);
    close.innerHTML = '<svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true" focusable="false"><path d="m3 3 6 6m0-6-6 6" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
    tab.append(button, close);
    return tab;
  }));
  const focusedTab = [...tabs.children].find((tab) => tab.dataset.id === focused);
  const selected = tabs.querySelector('[aria-selected="true"]');
  if (focused || closeFocused) {
    (focusedTab?.querySelector(closeFocused ? '.tab-close' : '.tab-main') ?? selected)?.focus({ preventScroll: true });
  }
  (focusedTab ?? selected)?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  open.replaceChildren(new Option('打开连接…', ''), ...value.hosts.map((host) => new Option(host.name, host.id)));
  open.disabled = !value.hosts.length;
}

function action(action, hostId, destination = null) {
  if (hostId) return core.invoke('tab_action', { hostId, action, destination }).catch(report);
}

open.addEventListener('change', () => {
  if (open.value) core.invoke('open_host', { hostId: open.value, sessionId: null }).catch(report);
  open.value = '';
});
tabs.addEventListener('click', (event) => {
  const hostId = event.target.closest('.tab')?.dataset.id;
  if (event.target.closest('.tab-close')) action('close', hostId);
  // Pointer releases are handled below (including clicks). Keyboard activates a button natively.
  else if (event.detail === 0) action('select', hostId);
});
tabs.addEventListener('keydown', (event) => {
  const children = [...tabs.querySelectorAll('.tab-main')];
  const index = children.indexOf(event.target);
  if (index < 0) return;
  const next = { ArrowLeft: index - 1, ArrowRight: index + 1, Home: 0, End: children.length - 1 }[event.key];
  if (next !== undefined) {
    event.preventDefault();
    children[(next + children.length) % children.length]?.focus();
  } else if (event.key === 'Delete') {
    event.preventDefault();
    action('close', event.target.closest('.tab')?.dataset.id);
  }
});
tabs.addEventListener('pointerdown', (event) => {
  const tab = event.target.closest('.tab');
  if (!tab || event.target.closest('.tab-close') || event.button !== 0 || !event.isPrimary) return;
  drag = { tab, id: event.pointerId, x: event.clientX, y: event.clientY, moved: false };
  tab.setPointerCapture(event.pointerId);
});
function targetAt(event) {
  return document.elementFromPoint(event.clientX, event.clientY)?.closest('.tab');
}
tabs.addEventListener('pointermove', (event) => {
  if (drag?.id !== event.pointerId) return;
  if (!drag.moved && Math.hypot(event.clientX - drag.x, event.clientY - drag.y) < 7) return;
  drag.moved = true;
  drag.tab.classList.add('dragging');
  const target = targetAt(event);
  for (const tab of tabs.children) tab.classList.toggle('over', tab !== drag.tab && tab === target);
});
function finish(event, cancelled) {
  if (drag?.id !== event.pointerId) return;
  const { tab, moved } = drag;
  drag = undefined;
  for (const child of tabs.children) child.classList.remove('dragging', 'over');
  if (!cancelled) {
    const target = targetAt(event);
    if (!moved) action('select', tab.dataset.id);
    else if (target && target !== tab) action('reorder', tab.dataset.id, target.dataset.id);
    else action('drop', tab.dataset.id);
  }
  if (pending) { pending = false; refresh().catch(report); }
}
tabs.addEventListener('pointerup', (event) => finish(event, false));
tabs.addEventListener('pointercancel', (event) => finish(event, true));
tabs.addEventListener('lostpointercapture', (event) => finish(event, true));

await event.listen('workspace-tabs-changed', () => refresh().catch(report));
await event.listen('workspace-session-unavailable', ({ payload }) => report(payload));
await refresh().catch(report);
