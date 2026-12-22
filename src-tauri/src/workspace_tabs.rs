use serde::Serialize;
use tauri::{
    webview::WebviewBuilder, AppHandle, Emitter, EventTarget, LogicalPosition, LogicalSize,
    Manager, Rect, Webview, WebviewUrl, Window, WindowBuilder, WindowEvent,
};
use uuid::Uuid;

use super::{bind_identity, resolve, session_navigation, window_label, BridgeState, Target};

const BAR: f64 = if cfg!(target_os = "macos") {
    36.0
} else {
    44.0
};
const WINDOW_PREFIX: &str = "workspace-";
const BAR_PREFIX: &str = "workspace-bar-";

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct Tab {
    host_id: String,
    host_name: String,
}

#[derive(Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
struct Group {
    id: String,
    tabs: Vec<Tab>,
    active: String,
}

impl Group {
    fn remove(&mut self, index: usize) -> Tab {
        let tab = self.tabs.remove(index);
        if self.active == tab.host_id {
            self.active = self
                .tabs
                .get(index.min(self.tabs.len().saturating_sub(1)))
                .map(|tab| tab.host_id.clone())
                .unwrap_or_default();
        }
        tab
    }

    fn title(&self) -> &str {
        self.tabs
            .iter()
            .find(|tab| tab.host_id == self.active)
            .map(|tab| tab.host_name.as_str())
            .unwrap_or("DSH Client")
    }
}

// Ordered from least to most recently focused. Each Host owns just one content WebView.
#[derive(Default)]
struct Deck(std::sync::Mutex<Vec<Group>>);

fn change<T>(app: &AppHandle, f: impl FnOnce(&mut Vec<Group>) -> T) -> T {
    f(&mut app.state::<Deck>().0.lock().unwrap())
}

fn bar_label(id: &str) -> String {
    format!("{BAR_PREFIX}{id}")
}

fn win(app: &AppHandle, id: &str) -> Option<Window> {
    app.get_window(&format!("{WINDOW_PREFIX}{id}"))
}

fn group_id(view: &Webview) -> Option<String> {
    let id = view.label().strip_prefix(BAR_PREFIX)?;
    (view.window().label() == format!("{WINDOW_PREFIX}{id}")).then(|| id.to_owned())
}

fn error(e: impl std::fmt::Display) -> String {
    e.to_string()
}

fn groups(app: &AppHandle) -> Vec<Group> {
    change(app, |groups| groups.clone())
}

fn updated(app: &AppHandle) {
    for group in groups(app) {
        if let Some(window) = win(app, &group.id) {
            let _ = window.set_title(group.title());
            let _ = app.emit_to(
                EventTarget::webview(bar_label(&group.id)),
                "workspace-tabs-changed",
                (),
            );
        }
    }
}

fn pane_bounds(size: LogicalSize<f64>, chrome: bool) -> Rect {
    let bar = BAR.min(size.height);
    let (top, height) = if chrome {
        (0.0, bar)
    } else {
        (bar, size.height - bar)
    };
    Rect {
        position: LogicalPosition::new(0.0, top).into(),
        size: LogicalSize::new(size.width.max(1.0), height.max(1.0)).into(),
    }
}

fn client_size(window: &Window) -> tauri::Result<LogicalSize<f64>> {
    Ok(window.inner_size()?.to_logical(window.scale_factor()?))
}

fn layout(window: &Window) -> tauri::Result<()> {
    let size = client_size(window)?;
    for view in window.webviews() {
        view.set_bounds(pane_bounds(size, view.label().starts_with(BAR_PREFIX)))?;
    }
    Ok(())
}

fn visible(app: &AppHandle, id: &str, focus_content: bool) -> Result<(), String> {
    let group = change(app, |groups| {
        groups.iter().find(|group| group.id == id).cloned()
    })
    .ok_or("工作区窗口已关闭")?;
    let window = win(app, id).ok_or("工作区窗口已关闭")?;
    layout(&window).map_err(error)?;
    for tab in &group.tabs {
        if tab.host_id != group.active {
            if let Some(view) = app.get_webview(&window_label(&tab.host_id)) {
                view.hide().map_err(error)?;
            }
        }
    }
    if let Some(view) = app.get_webview(&window_label(&group.active)) {
        view.show().map_err(error)?;
        if focus_content {
            window
                .show()
                .and_then(|_| window.unminimize())
                .and_then(|_| window.set_focus())
                .map_err(error)?;
            view.set_focus().map_err(error)?;
        }
    }
    updated(app);
    Ok(())
}

fn create(app: &AppHandle, at: Option<(f64, f64)>) -> Result<String, String> {
    let id = Uuid::new_v4().simple().to_string();
    let mut builder = WindowBuilder::new(app, format!("{WINDOW_PREFIX}{id}"))
        .title("DSH Client")
        .inner_size(1280.0, 820.0)
        .min_inner_size(480.0, 460.0)
        .visible(false);
    // macOS draws the titlebar over the top of this window's content. Keep its native buttons,
    // but let the local tab strip occupy that same row instead of sitting under an opaque bar.
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    // Coordinates come from the OS; keep enough of the new window on the destination monitor.
    if let Some((x, y)) = at {
        if let Some(monitor) = app.monitor_from_point(x, y).ok().flatten() {
            let scale = monitor.scale_factor();
            let work = monitor.work_area();
            let left = f64::from(work.position.x);
            let top = f64::from(work.position.y);
            let right = left + f64::from(work.size.width);
            let bottom = top + f64::from(work.size.height);
            let width = 1000.0_f64.min(f64::from(work.size.width) / scale);
            let height = 700.0_f64.min(f64::from(work.size.height) / scale);
            builder = builder.inner_size(width, height).position(
                (x - 90.0 * scale).clamp(left, (right - width * scale).max(left)) / scale,
                (y - 35.0 * scale).clamp(top, (bottom - height * scale).max(top)) / scale,
            );
        }
    }
    let window = builder.build().map_err(error)?;
    let size = match client_size(&window) {
        Ok(size) => size,
        Err(cause) => {
            let _ = window.destroy();
            return Err(error(cause));
        }
    };
    change(app, |groups| {
        groups.push(Group {
            id: id.clone(),
            ..Group::default()
        })
    });
    let label = bar_label(&id);
    let chrome =
        WebviewBuilder::new(label, WebviewUrl::App("workspace.html".into())).focused(false);
    #[cfg(target_os = "macos")]
    let chrome = chrome.initialization_script("window.__DSH_MAC_TITLEBAR__ = true;");
    let rect = pane_bounds(size, true);
    if let Err(err) = window.add_child(chrome, rect.position, rect.size) {
        change(app, |groups| groups.retain(|group| group.id != id));
        let _ = window.destroy();
        return Err(error(err));
    }
    let handle = app.clone();
    let id_for_event = id.clone();
    window.on_window_event(move |event| {
        let id = &id_for_event;
        match event {
            WindowEvent::Resized(_) | WindowEvent::ScaleFactorChanged { .. } => {
                if let Some(window) = win(&handle, id) {
                    let _ = layout(&window);
                }
            }
            WindowEvent::Focused(true) => change(&handle, |groups| {
                if let Some(i) = groups.iter().position(|group| group.id == *id) {
                    let group = groups.remove(i);
                    groups.push(group);
                }
            }),
            WindowEvent::CloseRequested { api, .. } => {
                api.prevent_close();
                let app = handle.clone();
                let id = id.clone();
                // Serialize native closes with moves; a close must not destroy a tab in transit.
                tauri::async_runtime::spawn(async move {
                    let state = app.state::<BridgeState>();
                    let _guard = state.windows.lock().await;
                    if let Some(window) = win(&app, &id) {
                        let _ = window.destroy();
                    }
                });
            }
            WindowEvent::Destroyed => {
                let group = change(&handle, |groups| {
                    groups
                        .iter()
                        .position(|group| group.id == *id)
                        .map(|i| groups.remove(i))
                });
                if let Some(group) = group {
                    if let Ok(mut identity) =
                        handle.state::<BridgeState>().workspace_identity.lock()
                    {
                        for tab in group.tabs {
                            identity.remove(&window_label(&tab.host_id));
                        }
                    }
                }
                updated(&handle);
            }
            _ => (),
        }
    });
    Ok(id)
}

pub(super) async fn open(
    state: &BridgeState,
    target: &Target,
    preferred: Option<String>,
) -> Result<(), String> {
    let _guard = state.windows.lock().await;
    let app = &state.app;
    let label = window_label(&target.host_id);
    let existing = groups(app)
        .into_iter()
        .find(|g| g.tabs.iter().any(|tab| tab.host_id == target.host_id));
    if let (Some(group), Some(view)) = (existing, app.get_webview(&label)) {
        select(app, &group.id, &target.host_id, true)?;
        if let Some(session) = target.session_id.as_deref() {
            let origin = state
                .workspace_identity
                .lock()
                .map_err(error)?
                .get(&label)
                .map(|(origin, _)| origin.clone())
                .ok_or("工作区尚未绑定主机")?;
            let target = bar_label(&group.id);
            let app = app.clone();
            view.eval_with_callback(session_navigation(&origin, session)?, move |result| {
                if result != "true" {
                    let _ = app.emit_to(
                        EventTarget::webview(&target),
                        "workspace-session-unavailable",
                        "未能打开会话：请确认 DSH 页面已授权，并且主机安装了新版桥接插件。",
                    );
                }
            })
            .map_err(error)?;
        }
    } else {
        let workspace = resolve(state, target, None).await?;
        let candidates = groups(app);
        let id = preferred.filter(|id| win(app, id).is_some()).or_else(|| {
            candidates
                .iter()
                .rev()
                .find(|group| win(app, &group.id).is_some())
                .map(|group| group.id.clone())
        });
        let id = match id {
            Some(id) => id,
            None => create(app, None)?,
        };
        let window = win(app, &id).ok_or("工作区窗口已关闭")?;
        let rect = pane_bounds(client_size(&window).map_err(error)?, false);
        let host_id = target.host_id.clone();
        bind_identity(state, &label, &workspace)?;
        change(app, |groups| {
            if let Some(group) = groups.iter_mut().find(|group| group.id == id) {
                group.tabs.push(Tab {
                    host_id: host_id.clone(),
                    host_name: workspace.host_name,
                });
                group.active.clone_from(&host_id);
            }
        });
        if let Err(err) = window.add_child(
            WebviewBuilder::new(&label, WebviewUrl::External(workspace.url))
                // Content must never navigate into the shell's trusted local IPC origin.
                .on_navigation(|url| {
                    matches!(url.scheme(), "http" | "https")
                        && url.host_str() != Some("tauri.localhost")
                }),
            rect.position,
            rect.size,
        ) {
            if let Ok(mut identity) = state.workspace_identity.lock() {
                identity.remove(&label);
            }
            let _ = remove(app, &id, &target.host_id);
            return Err(error(err));
        }
        visible(app, &id, true)?;
    }
    remember_usage(state, &target.host_id).await;
    Ok(())
}

async fn remember_usage(state: &BridgeState, host_id: &str) {
    if let Err(cause) = state.remember_opened_host(host_id).await {
        eprintln!("Could not save last workspace: {cause}");
        let _ = state.app.emit_to(
            "main",
            "workspace-warning",
            "工作区已打开，但未能保存上次打开的连接。",
        );
    }
}

fn select(app: &AppHandle, id: &str, host_id: &str, focus_content: bool) -> Result<(), String> {
    change(app, |groups| {
        let group = groups
            .iter_mut()
            .find(|group| group.id == id)
            .ok_or("工作区窗口已关闭")?;
        if !group.tabs.iter().any(|tab| tab.host_id == host_id) {
            return Err("该页签已关闭");
        }
        group.active = host_id.to_owned();
        Ok(())
    })?;
    visible(app, id, focus_content)
}

fn remove(app: &AppHandle, id: &str, host_id: &str) -> Result<(), String> {
    let empty = change(app, |groups| {
        let group = groups
            .iter_mut()
            .find(|group| group.id == id)
            .ok_or("工作区窗口已关闭")?;
        let index = group
            .tabs
            .iter()
            .position(|tab| tab.host_id == host_id)
            .ok_or("该页签已关闭")?;
        group.remove(index);
        Ok::<_, &str>(group.tabs.is_empty())
    })?;
    if empty {
        if let Some(window) = win(app, id) {
            window.destroy().map_err(error)?;
        }
    } else {
        visible(app, id, false)?;
    }
    Ok(())
}

fn close_tab(state: &BridgeState, id: &str, host_id: &str) -> Result<(), String> {
    let label = window_label(host_id);
    if let Some(view) = state.app.get_webview(&label) {
        if view.window().label() != format!("{WINDOW_PREFIX}{id}") {
            return Err("页签已移到其它窗口".into());
        }
        view.close().map_err(error)?;
    }
    if let Ok(mut identity) = state.workspace_identity.lock() {
        identity.remove(&label);
    }
    remove(&state.app, id, host_id)
}

pub(super) async fn forget(app: &AppHandle, host_id: &str) {
    let state = app.state::<BridgeState>();
    let _guard = state.windows.lock().await;
    if let Some(group) = groups(app)
        .iter()
        .find(|group| group.tabs.iter().any(|tab| tab.host_id == host_id))
    {
        let _ = close_tab(&state, &group.id, host_id);
    }
}

#[derive(Clone, Copy)]
struct Bounds {
    left: f64,
    top: f64,
    width: f64,
    height: f64,
}

impl Bounds {
    fn contains(self, x: f64, y: f64) -> bool {
        x >= self.left && y >= self.top && x < self.left + self.width && y < self.top + self.height
    }
}

fn bounds(window: &Window, inner: bool) -> Option<Bounds> {
    let pos = if inner {
        window.inner_position()
    } else {
        window.outer_position()
    }
    .ok()?;
    let size = if inner {
        window.inner_size()
    } else {
        window.outer_size()
    }
    .ok()?;
    Some(Bounds {
        left: f64::from(pos.x),
        top: f64::from(pos.y),
        width: f64::from(size.width),
        height: f64::from(size.height),
    })
}

enum Drop {
    Keep,
    Move(String),
    Detach,
}

fn drop_destination(
    source: Bounds,
    candidates: impl Iterator<Item = (String, Bounds)>,
    x: f64,
    y: f64,
) -> Drop {
    if source.contains(x, y) {
        return Drop::Keep;
    }
    candidates
        .filter(|(_, bounds)| bounds.contains(x, y))
        .map(|(id, _)| Drop::Move(id))
        .next()
        .unwrap_or(Drop::Detach)
}

fn drop_tab(app: &AppHandle, source: &str, host_id: &str) -> Result<(), String> {
    let point = app.cursor_position().map_err(error)?;
    let window = win(app, source).ok_or("工作区窗口已关闭")?;
    let source_bounds = bounds(&window, false).ok_or("无法读取窗口位置")?;
    let candidates = groups(app)
        .into_iter()
        .rev()
        .filter(|group| group.id != source)
        .filter_map(|group| {
            let window = win(app, &group.id)?;
            if !window.is_visible().ok()? || window.is_minimized().ok()? {
                return None;
            }
            let mut bounds = bounds(&window, true)?;
            #[cfg(target_os = "macos")]
            {
                bounds.top = f64::from(window.outer_position().ok()?.y);
            }
            bounds.height = (BAR * window.scale_factor().ok()?).round();
            Some((group.id, bounds))
        });
    match drop_destination(source_bounds, candidates, point.x, point.y) {
        Drop::Keep => Ok(()),
        Drop::Move(to) => move_tab(app, source, host_id, Some(to), None),
        Drop::Detach => move_tab(app, source, host_id, None, Some((point.x, point.y))),
    }
}

fn move_tab(
    app: &AppHandle,
    source: &str,
    host_id: &str,
    destination: Option<String>,
    at: Option<(f64, f64)>,
) -> Result<(), String> {
    let group = groups(app)
        .into_iter()
        .find(|group| group.id == source)
        .ok_or("工作区窗口已关闭")?;
    let tab = group
        .tabs
        .iter()
        .find(|tab| tab.host_id == host_id)
        .cloned()
        .ok_or("该页签已关闭")?;
    let view = app
        .get_webview(&window_label(host_id))
        .ok_or("该页签已关闭")?;
    if destination.as_deref() == Some(source) {
        return Ok(());
    }
    let created = destination.is_none();
    let destination = match destination {
        Some(id) => id,
        None => create(app, at)?,
    };
    let Some(window) = win(app, &destination) else {
        return Err("目标窗口已关闭".into());
    };
    if let Err(err) = view.reparent(&window) {
        if created {
            let _ = window.destroy();
        }
        return Err(error(err));
    }
    change(app, |groups| {
        if let Some(target) = groups.iter_mut().find(|group| group.id == destination) {
            target.active.clone_from(&tab.host_id);
            target.tabs.push(tab);
        }
    });
    remove(app, source, host_id)?;
    visible(app, &destination, true)
}

pub(super) fn setup(app: &AppHandle) {
    app.manage(Deck::default());
}

pub(super) fn hosts_changed(app: &AppHandle, hosts: &[super::HostRecord]) {
    change(app, |groups| {
        for tab in groups.iter_mut().flat_map(|group| &mut group.tabs) {
            if let Some(host) = hosts.iter().find(|host| host.host_id == tab.host_id) {
                let name = host.display_name.as_ref().unwrap_or(&host.host_name);
                tab.host_name.clone_from(name);
            }
        }
    });
    updated(app);
}

pub(super) fn preferred(view: &Webview) -> Option<String> {
    group_id(view)
}

pub(super) async fn snapshot(
    view: &Webview,
    state: &BridgeState,
) -> Result<serde_json::Value, String> {
    let id = group_id(view).ok_or("仅限本地页签栏")?;
    let groups = groups(&state.app);
    let group = groups
        .iter()
        .find(|group| group.id == id)
        .ok_or("工作区窗口已关闭")?;
    let hosts = &state.store.lock().await.hosts;
    Ok(
        serde_json::json!({ "group": group, "groups": groups.iter().filter(|g| g.id != id).map(|g| serde_json::json!({ "id": g.id, "title": g.title() })).collect::<Vec<_>>(),
        "hosts": hosts.iter().filter(|host| !host.endpoints.is_empty()).map(|host| serde_json::json!({ "id": host.host_id, "name": host.display_name.as_deref().unwrap_or(&host.host_name) })).collect::<Vec<_>>() }),
    )
}

pub(super) async fn action(
    view: &Webview,
    state: &BridgeState,
    host_id: &str,
    action: &str,
    destination: Option<String>,
) -> Result<(), String> {
    let id = group_id(view).ok_or("仅限本地页签栏")?;
    let _guard = state.windows.lock().await;
    match action {
        "select" => {
            select(&state.app, &id, host_id, true)?;
            remember_usage(state, host_id).await;
            Ok(())
        }
        "close" => close_tab(state, &id, host_id),
        "detach" => move_tab(&state.app, &id, host_id, None, None),
        "move" => move_tab(
            &state.app,
            &id,
            host_id,
            Some(destination.ok_or("缺少目标窗口")?),
            None,
        ),
        "drop" => drop_tab(&state.app, &id, host_id),
        "reorder" => {
            let target = destination.ok_or("缺少目标页签")?;
            change(&state.app, |groups| {
                let group = groups
                    .iter_mut()
                    .find(|group| group.id == id)
                    .ok_or("工作区窗口已关闭")?;
                let from = group
                    .tabs
                    .iter()
                    .position(|tab| tab.host_id == host_id)
                    .ok_or("该页签已关闭")?;
                let to = group
                    .tabs
                    .iter()
                    .position(|tab| tab.host_id == target)
                    .ok_or("目标页签已关闭")?;
                let tab = group.tabs.remove(from);
                group.tabs.insert(to, tab);
                Ok::<_, &str>(())
            })?;
            updated(&state.app);
            Ok(())
        }
        _ => Err("不支持的页签操作".into()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tab_strip_and_content_share_an_edge_at_multiple_display_scales() {
        for scale in [1.0, 1.25, 2.0] {
            let size = tauri::PhysicalSize::new(1001, 751).to_logical::<f64>(scale);
            let chrome = pane_bounds(size, true);
            let content = pane_bounds(size, false);
            let bar = chrome.size.to_physical::<u32>(scale);
            let web = content.size.to_physical::<u32>(scale);
            assert_eq!(chrome.position.to_physical::<i32>(scale).y, 0);
            assert_eq!(
                content.position.to_physical::<i32>(scale).y,
                bar.height as i32
            );
            assert_eq!(bar.width, 1001);
            assert_eq!(web.width, 1001);
            assert!((i64::from(bar.height + web.height) - 751).abs() <= 1);
        }
    }

    #[test]
    fn dropping_in_another_tab_strip_merges_elsewhere_detaches() {
        let source = Bounds {
            left: 0.,
            top: 0.,
            width: 500.,
            height: 400.,
        };
        let target = Bounds {
            left: -600.,
            top: 25.,
            width: 500.,
            height: 88.,
        };
        let destination =
            |x, y| drop_destination(source, [("dst".into(), target)].into_iter(), x, y);
        assert!(matches!(destination(100., 200.), Drop::Keep));
        assert!(matches!(destination(-500., 50.), Drop::Move(id) if id == "dst"));
        assert!(matches!(destination(-500., 150.), Drop::Detach));
    }

    #[test]
    fn window_title_uses_the_active_tabs_host_name() {
        let tabs = ["A", "B", "C"].map(|name| Tab {
            host_id: name.into(),
            host_name: format!("主机 {name}"),
        });
        let mut group = Group {
            tabs: Vec::from(tabs),
            active: "B".into(),
            ..Group::default()
        };
        assert_eq!(group.title(), "主机 B");
        assert_eq!(
            serde_json::to_value(&group.tabs[1]).unwrap(),
            serde_json::json!({"hostId": "B", "hostName": "主机 B"}),
        );
        group.remove(1);
        assert_eq!(group.title(), "主机 C");
        group.remove(1);
        assert_eq!(group.title(), "主机 A");
    }
}
