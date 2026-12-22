use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::State;

#[cfg(desktop)]
use std::sync::atomic::Ordering;
#[cfg(desktop)]
use tauri::{AppHandle, Manager};
#[cfg(desktop)]
use tauri_plugin_autostart::ManagerExt;

use super::{default_client_name, write_store, BridgeState};

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Preferences {
    pub(super) close_to_tray: bool,
    auto_check_updates: bool,
    reopen_last_host: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct SettingsInput {
    client_name: String,
    auto_start: bool,
    close_to_tray: bool,
    auto_check_updates: bool,
    reopen_last_host: bool,
}

pub(super) fn updates_available(config: &tauri::Config) -> bool {
    cfg!(desktop)
        && config
            .plugins
            .0
            .get("updater")
            .is_some_and(|value| !value.is_null())
}

fn settings_view(state: &BridgeState, store: &super::Persisted, auto_start: bool) -> Value {
    let updates_available = updates_available(state.app.config());
    #[cfg(desktop)]
    let tray_available = state.app.tray_by_id(TRAY_ID).is_some();
    #[cfg(mobile)]
    let tray_available = {
        let _ = state;
        false
    };

    json!({
        "clientId": store.client_id,
        "clientName": store.client_name,
        "autoStart": auto_start,
        "closeToTray": tray_available && store.preferences.close_to_tray,
        "autoCheckUpdates": updates_available && store.preferences.auto_check_updates,
        "updatesAvailable": updates_available,
        "reopenLastHost": cfg!(desktop) && store.preferences.reopen_last_host,
        "desktop": cfg!(desktop),
        "version": state.app.package_info().version.to_string(),
    })
}

fn client_name(name: &str, client_id: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        default_client_name(client_id)
    } else {
        name.chars().take(128).collect()
    }
}

async fn broadcast_client_name(state: &BridgeState, name: &str) {
    let update = json!({"type":"setClientName","clientName":name});
    for channel in state.channels.lock().await.values() {
        let _ = channel.send(update.clone());
    }
}

#[tauri::command]
pub(super) async fn set_client_name(
    client_name: String,
    state: State<'_, BridgeState>,
) -> Result<(), String> {
    let mut store = state.store.lock().await;
    let mut next = store.clone();
    next.client_name = self::client_name(&client_name, &store.client_id);
    write_store(&state.path, &next)?;
    *store = next;
    broadcast_client_name(&state, &store.client_name).await;
    Ok(())
}

#[cfg(desktop)]
fn autostart_enabled(app: &AppHandle) -> Result<bool, String> {
    app.autolaunch()
        .is_enabled()
        .map_err(|error| format!("无法读取开机自启设置：{error}"))
}

#[cfg(desktop)]
fn set_autostart(app: &AppHandle, enabled: bool) -> Result<(), String> {
    let autostart = app.autolaunch();
    if enabled {
        autostart.enable()
    } else {
        autostart.disable()
    }
    .map_err(|error| format!("无法更改开机自启设置：{error}"))
}

#[tauri::command]
pub(super) async fn get_shell_settings(state: State<'_, BridgeState>) -> Result<Value, String> {
    let store = state.store.lock().await;
    #[cfg(desktop)]
    let auto_start = autostart_enabled(&state.app)?;
    #[cfg(mobile)]
    let auto_start = false;
    Ok(settings_view(&state, &store, auto_start))
}

#[tauri::command]
pub(super) async fn save_shell_settings(
    settings: SettingsInput,
    state: State<'_, BridgeState>,
) -> Result<Value, String> {
    let mut store = state.store.lock().await;
    let mut next = store.clone();
    next.client_name = client_name(&settings.client_name, &store.client_id);

    #[cfg(desktop)]
    let previous_autostart = {
        if settings.close_to_tray && state.app.tray_by_id(TRAY_ID).is_none() {
            return Err("系统托盘不可用，无法启用关闭时隐藏".into());
        }
        next.preferences = Preferences {
            close_to_tray: settings.close_to_tray,
            auto_check_updates: if updates_available(state.app.config()) {
                settings.auto_check_updates
            } else {
                store.preferences.auto_check_updates
            },
            reopen_last_host: settings.reopen_last_host,
        };
        let previous = autostart_enabled(&state.app)?;
        if previous != settings.auto_start {
            set_autostart(&state.app, settings.auto_start)?;
        }
        previous
    };
    #[cfg(mobile)]
    if settings.auto_start
        || settings.close_to_tray
        || settings.auto_check_updates
        || settings.reopen_last_host
    {
        return Err("这些选项仅在桌面版可用".into());
    }

    if let Err(error) = write_store(&state.path, &next) {
        #[cfg(desktop)]
        if previous_autostart != settings.auto_start {
            if let Err(rollback) = set_autostart(&state.app, previous_autostart) {
                return Err(format!("{error}；恢复开机自启设置也失败：{rollback}"));
            }
        }
        return Err(error);
    }
    let name_changed = store.client_name != next.client_name;
    *store = next;
    #[cfg(desktop)]
    state
        .close_to_tray
        .store(store.preferences.close_to_tray, Ordering::Relaxed);
    if name_changed {
        broadcast_client_name(&state, &store.client_name).await;
    }
    Ok(settings_view(&state, &store, settings.auto_start))
}

#[cfg(desktop)]
const TRAY_ID: &str = "dsh-shell-tray";

#[cfg(desktop)]
fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    use tauri::{menu::MenuBuilder, tray::TrayIconBuilder};

    let menu = MenuBuilder::new(app)
        .text("tray-show-manager", "显示连接管理")
        .text("tray-quit", "退出 DSH Client")
        .build()?;
    let mut tray = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("DSH Client")
        .menu(&menu)
        .on_menu_event(|app, event| match event.id().as_ref() {
            "tray-show-manager" => super::workspace::request_manager(app),
            "tray-quit" => app.exit(0),
            _ => (),
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

#[cfg(desktop)]
pub(super) fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    if window.label() != "main" {
        return;
    }
    let tauri::WindowEvent::CloseRequested { api, .. } = event else {
        return;
    };
    let app = window.app_handle();
    if app
        .try_state::<BridgeState>()
        .is_some_and(|state| state.close_to_tray.load(Ordering::Relaxed))
        && app.tray_by_id(TRAY_ID).is_some()
        && window.hide().is_ok()
    {
        api.prevent_close();
    }
}

#[cfg(desktop)]
pub(super) fn setup(app: &AppHandle) {
    if let Err(error) = create_tray(app) {
        eprintln!("Could not create the DSH Client tray: {error}");
    }
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        let state = app.state::<BridgeState>();
        let host_id = {
            let store = state.store.lock().await;
            store.last_host_id.clone().filter(|id| {
                store.preferences.reopen_last_host
                    && store.hosts.iter().any(|host| &host.host_id == id)
            })
        };
        if let Some(host_id) = host_id {
            super::workspace::resume(&app, host_id);
        }
    });
}

#[cfg(all(test, desktop))]
#[test]
fn only_configured_desktop_builds_enable_updates() {
    let mut config = tauri::Config::default();
    assert!(!updates_available(&config));
    config.plugins.0.insert("updater".into(), Value::Null);
    assert!(!updates_available(&config));
    config
        .plugins
        .0
        .insert("updater".into(), json!({ "pubkey": "test-key" }));
    assert!(updates_available(&config));
    config.plugins.0.remove("updater");
    assert!(!updates_available(&config));
}
