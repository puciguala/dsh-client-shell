use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use serde::Deserialize;
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use url::Url;

use super::{discovery, BridgeState, HostRecord};

#[cfg(desktop)]
#[path = "workspace_tabs.rs"]
mod tabs;

fn pairing_cookie_name(url: &Url) -> String {
    let origin = url.origin().ascii_serialization();
    // DSH browser-auth uses the authority for HTTP and the origin for HTTPS.
    let audience = origin.strip_prefix("http://").unwrap_or(&origin);
    let digest = ring::digest::digest(&ring::digest::SHA256, audience.as_bytes());
    format!("dsh-auth-{}", URL_SAFE_NO_PAD.encode(digest.as_ref()))
}

#[cfg(any(target_os = "macos", target_os = "ios"))]
fn webkit_cookie_scope(cookie: &tauri::webview::Cookie<'_>, url: &Url) -> bool {
    let hostname = |value: &str| value.trim_matches(['[', ']', '.']).to_ascii_lowercase();
    let at = std::time::UNIX_EPOCH
        .elapsed()
        .unwrap_or_default()
        .as_secs() as i64;
    url.host_str()
        .zip(cookie.domain())
        .is_some_and(|(host, domain)| hostname(host) == hostname(domain))
        && cookie.path() == Some("/")
        && (!cookie.secure().unwrap_or(false) || url.scheme() == "https")
        && cookie
            .expires_datetime()
            .map_or(true, |expires| expires.unix_timestamp() > at)
}

pub(super) fn pairing_cookie(
    app: &AppHandle,
    host_id: &str,
    endpoint: &str,
) -> Option<reqwest::header::HeaderValue> {
    #[cfg(desktop)]
    let window = app
        .get_webview(&window_label(host_id))
        .or_else(|| app.get_webview("main"))?;
    #[cfg(mobile)]
    let window = {
        let _ = host_id;
        app.get_webview_window("main")?
    };
    let url = Url::parse(&format!("{endpoint}/_dsh-bridge/ws")).ok()?;
    let name = pairing_cookie_name(&url);
    // Wry's WebKit cookies_for_url compares URL::domain(), which is None for a LAN IP.
    #[cfg(any(target_os = "macos", target_os = "ios"))]
    let cookies = window
        .cookies()
        .ok()?
        .into_iter()
        .filter(|cookie| webkit_cookie_scope(cookie, &url));
    #[cfg(not(any(target_os = "macos", target_os = "ios")))]
    let cookies = window.cookies_for_url(url).ok()?.into_iter();
    let cookie = cookies.into_iter().find(|cookie| cookie.name() == name)?;
    let mut header =
        reqwest::header::HeaderValue::from_str(&format!("{name}={}", cookie.value())).ok()?;
    header.set_sensitive(true);
    Some(header)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Target {
    host_id: String,
    session_id: Option<String>,
}

struct Workspace {
    #[cfg(desktop)]
    host_name: String,
    url: Url,
    client_id: String,
}

fn workspace_url(endpoint: &str, target: &Target) -> Result<Url, String> {
    let mut url = Url::parse(&format!("{}/", super::normalize_http_endpoint(endpoint)?))
        .map_err(|error| error.to_string())?;
    if let Some(id) = target
        .session_id
        .as_deref()
        .filter(|id| !id.is_empty() && id.len() <= 128)
    {
        url.query_pairs_mut().append_pair("dshOpenSession", id);
    }
    Ok(url)
}

#[cfg(desktop)]
fn session_navigation(origin: &url::Origin, session: &str) -> Result<String, String> {
    if session.is_empty() || session.len() > 128 {
        return Err("通知中的会话标识无效".into());
    }
    let origin = serde_json::json!(origin.ascii_serialization());
    let session = serde_json::json!(session);
    // The bound origin is checked again in the document, in case it navigated after the click.
    Ok(format!(
        r#"(() => window === window.top && location.origin === {origin} &&
      typeof window.__DSH_BRIDGE_OPEN_SESSION__ === 'function' && window.__DSH_BRIDGE_OPEN_SESSION__({session}) === true)()"#
    ))
}

async fn resolve(
    state: &BridgeState,
    target: &Target,
    current: Option<Url>,
) -> Result<Workspace, String> {
    let (mut host, client_id) = {
        let store = state.store.lock().await;
        let host = store
            .hosts
            .iter()
            .find(|host| host.host_id == target.host_id)
            .cloned()
            .ok_or_else(|| "该 Host 不在已保存列表中".to_string())?;
        (host, store.client_id.clone())
    };
    if let Some(current) = current {
        // Keep the active origin (and thus its login) when opening a conversation in an existing Host window.
        host.endpoints.sort_by_key(|ep| {
            Url::parse(&ep.url).map_or(true, |url| url.origin() != current.origin())
        });
    }
    let client = discovery::discovery_client()?;
    for ep in host.endpoints {
        match discovery::probe(&client, &ep.url).await {
            Ok(Some(info)) if info.host_id == target.host_id => (),
            // A saved, explicitly selected Host can show its sign-in page. This does not authorize the native bridge.
            Ok(None) if target.session_id.is_none() => (),
            Ok(None) => {
                // Don't send a notification to a login page when another saved route is already authorized.
                let Some(cookie) = pairing_cookie(&state.app, &host.host_id, &ep.url) else {
                    continue;
                };
                let probe = client
                    .get(format!("{}/_dsh-bridge/discover", ep.url))
                    .header(reqwest::header::COOKIE, cookie);
                if !matches!(discovery::probe_request(probe).await, Ok(Some(info)) if info.host_id == target.host_id)
                {
                    continue;
                }
            }
            _ => continue,
        }
        return Ok(Workspace {
            #[cfg(desktop)]
            host_name: host.display_name.unwrap_or(host.host_name),
            url: workspace_url(&ep.url, target)?,
            client_id,
        });
    }
    Err(if target.session_id.is_some() {
        "没有已配对的可用地址。请在连接管理中打开该 Host，完成配对后重试。"
    } else {
        "没有可用地址。请确认 Host 在线，并在连接管理中刷新发现。"
    }
    .into())
}

fn bind_identity(state: &BridgeState, label: &str, workspace: &Workspace) -> Result<(), String> {
    state
        .workspace_identity
        .lock()
        .map_err(|error| error.to_string())?
        .insert(
            label.into(),
            (workspace.url.origin(), workspace.client_id.clone()),
        );
    Ok(())
}

pub(super) fn page_loaded(window: &tauri::Webview, page: &tauri::webview::PageLoadPayload<'_>) {
    let Some(state) = window.app_handle().try_state::<BridgeState>() else {
        return;
    };
    let identity = state
        .workspace_identity
        .lock()
        .ok()
        .and_then(|bindings| bindings.get(window.label()).cloned());
    if let Some((origin, client_id)) = identity.filter(|(origin, _)| page.url().origin() == *origin)
    {
        let origin = serde_json::json!(origin.ascii_serialization());
        let client_id = serde_json::json!(client_id);
        // Pairing redirects strip the URL query. Restore identity for this origin only, including after reload.
        let _ = window.eval(format!(r#"if (window === window.top && location.origin === {origin} && !window.__DSH_CLIENT_ID__) {{
          window.__DSH_CLIENT_MODE__ = 'client';
          window.__DSH_CLIENT_ID__ = {client_id};
          window.dispatchEvent(new Event('dsh-shell-identity'));
        }}"#));
    }
    #[cfg(mobile)]
    add_mobile_return(window, page);
}

#[tauri::command]
pub(super) async fn open_host(
    view: tauri::Webview,
    host_id: String,
    session_id: Option<String>,
    state: State<'_, BridgeState>,
) -> Result<(), String> {
    let target = Target {
        host_id,
        session_id,
    };
    #[cfg(desktop)]
    return tabs::open(&state, &target, tabs::preferred(&view)).await;
    #[cfg(mobile)]
    {
        let _ = view;
        open_window(&state, &target).await
    }
}

#[tauri::command]
pub(super) async fn workspace_tabs(
    view: tauri::Webview,
    state: State<'_, BridgeState>,
) -> Result<serde_json::Value, String> {
    #[cfg(desktop)]
    return tabs::snapshot(&view, &state).await;
    #[cfg(mobile)]
    {
        let _ = (view, state);
        Err("多页签仅适用于桌面端".into())
    }
}

#[tauri::command]
pub(super) async fn tab_action(
    view: tauri::Webview,
    state: State<'_, BridgeState>,
    host_id: String,
    action: String,
    destination: Option<String>,
) -> Result<(), String> {
    #[cfg(desktop)]
    return tabs::action(&view, &state, &host_id, &action, destination).await;
    #[cfg(mobile)]
    {
        let _ = (view, state, host_id, action, destination);
        Err("多页签仅适用于桌面端".into())
    }
}

#[cfg(mobile)]
async fn open_window(state: &BridgeState, target: &Target) -> Result<(), String> {
    let window = state
        .app
        .get_webview_window("main")
        .ok_or_else(|| "找不到 DSH 工作区".to_string())?;
    let current = window.url().map_err(|error| error.to_string())?;
    let workspace = resolve(state, target, Some(current.clone())).await?;
    let mut mobile = state
        .mobile_workspace
        .lock()
        .map_err(|error| error.to_string())?;
    let manager = if matches!(current.scheme(), "tauri" | "asset")
        || current.host_str() == Some("tauri.localhost")
    {
        current
    } else {
        mobile
            .as_ref()
            .map(|(_, url)| url.clone())
            .ok_or_else(|| "连接管理页面尚未就绪".to_string())?
    };
    *mobile = Some((workspace.url.origin(), manager));
    drop(mobile);
    bind_identity(state, window.label(), &workspace)?;
    // Top-level navigation keeps Host login cookies first-party.
    window
        .navigate(workspace.url)
        .map_err(|error| error.to_string())
}

#[cfg(mobile)]
pub(super) fn add_mobile_return(
    window: &tauri::Webview,
    page: &tauri::webview::PageLoadPayload<'_>,
) {
    if window.label() != "main" || page.event() != tauri::webview::PageLoadEvent::Finished {
        return;
    }
    let Some(state) = window.app_handle().try_state::<BridgeState>() else {
        return;
    };
    let Ok(mobile) = state.mobile_workspace.lock() else {
        return;
    };
    let Some((origin, manager)) = &*mobile else {
        return;
    };
    if page.url().origin() != *origin {
        return;
    }
    let Ok(href) = serde_json::to_string(manager.as_str()) else {
        return;
    };
    // A navigation link only; external pages do not get an IPC capability.
    let _ = window.eval(format!(r#"(() => {{
      if (document.getElementById('dsh-mobile-back')) return;
      const link = document.createElement('a');
      link.id = 'dsh-mobile-back'; link.href = {href}; link.textContent = '‹ 连接管理';
      Object.assign(link.style, {{position:'fixed',right:'max(8px, env(safe-area-inset-right))',bottom:'max(8px, env(safe-area-inset-bottom))',zIndex:'2147483647',padding:'9px 12px',borderRadius:'99px',background:'#4538a6',color:'#fff',textDecoration:'none',font:'14px system-ui'}});
      document.body.append(link);
    }})();"#));
}

#[cfg(desktop)]
fn window_label(host_id: &str) -> String {
    // Tauri window labels only admit a small character set. Encode, rather than normalize two different IDs to one label.
    format!(
        "host-{}",
        host_id
            .bytes()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

#[cfg(desktop)]
async fn open_window(state: &BridgeState, target: &Target) -> Result<(), String> {
    tabs::open(state, target, None).await
}

#[cfg(desktop)]
fn focus(window: &tauri::WebviewWindow) -> Result<(), String> {
    window
        .show()
        .and_then(|_| window.unminimize())
        .and_then(|_| window.set_focus())
        .map_err(|error| error.to_string())
}

pub(super) async fn close(app: &AppHandle, host_id: &str) {
    #[cfg(desktop)]
    tabs::forget(app, host_id).await;
    #[cfg(mobile)]
    let _ = (app, host_id);
}

#[cfg(desktop)]
fn show_manager(app: &AppHandle) -> Result<(), String> {
    use tauri::{WebviewUrl, WebviewWindowBuilder};
    if let Some(window) = app.get_webview_window("main") {
        return focus(&window);
    }
    WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("DSH Client")
        .inner_size(1024.0, 760.0)
        .min_inner_size(360.0, 520.0)
        .build()
        .map_err(|error| error.to_string())?;
    Ok(())
}

#[cfg(desktop)]
pub(super) fn request_manager(app: &AppHandle) {
    let app = app.clone();
    // Building a WebView on the Windows event callback can deadlock WebView2.
    tauri::async_runtime::spawn(async move {
        if let Err(error) = show_manager(&app) {
            eprintln!("Could not show connection manager: {error}");
        }
    });
}

#[cfg(desktop)]
fn set_menu(app: &AppHandle, hosts: &[HostRecord]) -> tauri::Result<()> {
    use tauri::menu::{Menu, MenuItem, SubmenuBuilder};
    let mut builder = SubmenuBuilder::new(app, "连接").text("connection-manager", "连接管理");
    if !hosts.is_empty() {
        builder = builder.separator();
    }
    let hosts = hosts
        .iter()
        .map(|host| {
            MenuItem::with_id(
                app,
                format!("open:{}", host.host_id),
                host.display_name.as_deref().unwrap_or(&host.host_name),
                !host.endpoints.is_empty(),
                None::<&str>,
            )
        })
        .collect::<tauri::Result<Vec<_>>>()?;
    for item in &hosts {
        builder = builder.item(item);
    }
    let connections = builder.build()?;
    let menu = Menu::new(app)?;
    #[cfg(target_os = "macos")]
    {
        menu.append(
            &SubmenuBuilder::new(app, "DSH Client")
                .hide()
                .hide_others()
                .separator()
                .quit()
                .build()?,
        )?;
        menu.append(
            &SubmenuBuilder::new(app, "编辑")
                .undo()
                .redo()
                .separator()
                .cut()
                .copy()
                .paste()
                .select_all()
                .build()?,
        )?;
    }
    menu.append(&connections)?;
    #[cfg(target_os = "macos")]
    menu.append(
        &SubmenuBuilder::new(app, "窗口")
            .minimize()
            .close_window()
            .build()?,
    )?;
    app.set_menu(menu)?;
    Ok(())
}

pub(super) fn refresh_menu(app: &AppHandle, hosts: &[HostRecord]) {
    #[cfg(desktop)]
    {
        if let Err(error) = set_menu(app, hosts) {
            eprintln!("Could not refresh the Host menu: {error}");
        }
        tabs::hosts_changed(app, hosts);
    }
    #[cfg(mobile)]
    let _ = (app, hosts);
}

fn report_error(app: &AppHandle, error: String) {
    #[cfg(desktop)]
    let _ = show_manager(app);
    if let Some(manager) = app.get_webview_window("main") {
        let _ = manager.emit("workspace-error", error);
    }
}

fn dispatch(app: AppHandle, target: Target) {
    tauri::async_runtime::spawn(async move {
        let state = app.state::<BridgeState>();
        if let Err(error) = open_window(&state, &target).await {
            report_error(&app, error);
        }
    });
}

#[cfg(desktop)]
pub(super) fn resume(app: &AppHandle, host_id: String) {
    dispatch(
        app.clone(),
        Target {
            host_id,
            session_id: None,
        },
    );
}

#[cfg(target_os = "macos")]
pub(super) const OPEN_SESSION_ACTION: &str = "open-session";

pub(super) fn setup(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        use tauri_plugin_notification::{Action, ActionType};
        // One action is a native button; multiple actions would become an Options menu.
        let action_type = ActionType::builder(OPEN_SESSION_ACTION)
            .actions(vec![
                Action::builder(OPEN_SESSION_ACTION, "打开会话").build()
            ])
            .build();
        if let Err(error) = app.notification().register_action_types(vec![action_type]) {
            eprintln!("Could not register the notification open action: {error}");
        }
    }
    let handle = app.clone();
    if let Err(error) = app.notification().on_action(move |action| {
        if action.action_id() == "dismiss" {
            return;
        }
        let Some(notification) = action.notification() else {
            return;
        };
        let Ok(target) = serde_json::from_value::<Target>(serde_json::json!(notification.extra()))
        else {
            return;
        };
        dispatch(handle.clone(), target);
    }) {
        eprintln!("Could not register notification actions: {error}");
    }
    #[cfg(desktop)]
    {
        tabs::setup(app);
        let state = app.state::<BridgeState>();
        if let Ok(store) = state.store.try_lock() {
            refresh_menu(app, &store.hosts);
        }
        app.on_menu_event(|app, event| {
            let id = event.id().as_ref();
            if id == "connection-manager" {
                request_manager(app);
            } else if let Some(id) = id.strip_prefix("open:") {
                dispatch(
                    app.clone(),
                    Target {
                        host_id: id.to_owned(),
                        session_id: None,
                    },
                );
            }
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pairing_cookie_name_matches_dsh_and_is_scoped_to_scheme_and_port() {
        let url = Url::parse("http://192.168.31.238:3081/").unwrap();
        assert_eq!(
            pairing_cookie_name(&url),
            "dsh-auth-cDaG4rxayY0KoNtvQeQJr22HzbJOq0TqWsN5YYB4bEA"
        );
        for other in [
            "https://192.168.31.238:3081/",
            "http://192.168.31.238:8080/",
        ] {
            assert_ne!(
                pairing_cookie_name(&url),
                pairing_cookie_name(&Url::parse(other).unwrap())
            );
        }
        #[cfg(any(target_os = "macos", target_os = "ios"))]
        {
            let cookie = tauri::webview::Cookie::build((pairing_cookie_name(&url), "fixture"))
                .domain("192.168.31.238")
                .path("/")
                .build();
            assert!(webkit_cookie_scope(&cookie, &url));
            let mut cookie = cookie;
            cookie.set_secure(true);
            assert!(!webkit_cookie_scope(&cookie, &url));
            cookie.set_secure(false);
            cookie.set_domain("192.168.31.239");
            assert!(!webkit_cookie_scope(&cookie, &url));
        }
    }

    #[test]
    #[cfg(desktop)]
    fn running_session_navigation_stays_in_the_bound_origin_and_escapes_input() {
        let origin = Url::parse("https://192.168.0.12:3081/").unwrap().origin();
        let script = session_navigation(&origin, "one\"&two\nthree").unwrap();
        assert!(script.contains(
            r#"window === window.top && location.origin === "https://192.168.0.12:3081""#
        ));
        assert!(script.contains(r#"__DSH_BRIDGE_OPEN_SESSION__("one\"&two\nthree")"#));
        assert!(session_navigation(&origin, &"x".repeat(129)).is_err());
    }

    #[test]
    fn notification_targets_the_saved_origin_and_encodes_the_session() {
        let target: Target =
            serde_json::from_value(serde_json::json!({"hostId":"a", "sessionId":"one&hostId=b"}))
                .unwrap();
        let url = workspace_url("http://192.168.0.12:3081", &target).unwrap();
        assert_eq!(target.host_id, "a");
        assert_eq!(url.host_str(), Some("192.168.0.12"));
        assert_eq!(
            url.query_pairs()
                .find(|(key, _)| key == "dshOpenSession")
                .unwrap()
                .1,
            "one&hostId=b"
        );
        assert_eq!(url.query_pairs().count(), 1);
        assert!(workspace_url("http://127.1:3081", &target).is_err());
        #[cfg(desktop)]
        assert_ne!(window_label("host:1"), window_label("host-1"));
    }
}
