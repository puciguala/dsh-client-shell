use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tokio::{
    sync::{mpsc, Mutex},
    task::JoinHandle,
    time::{interval, timeout},
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message},
};
use uuid::Uuid;

mod discovery;
mod settings;
mod workspace;
use discovery::{Discovery, PROTOCOL_VERSION};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Endpoint {
    pub url: String,
    pub source: String,
    pub last_verified_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostRecord {
    pub host_id: String,
    pub host_name: String,
    #[serde(default)]
    pub display_name: Option<String>,
    pub endpoint: String,
    pub endpoints: Vec<Endpoint>,
    pub protocol_version: u32,
    pub tcp_port: u16,
    pub source: String,
    pub online: bool,
    pub last_seen: Option<String>,
    #[serde(default)]
    pub last_used_at: Option<String>,
    pub last_error: Option<String>,
    pub client_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Persisted {
    client_id: String,
    hosts: Vec<HostRecord>,
    client_name: String,
    #[serde(default)]
    preferences: settings::Preferences,
    #[serde(default)]
    last_host_id: Option<String>,
}

#[derive(Debug, Clone)]
struct BridgeState {
    app: AppHandle,
    path: PathBuf,
    store: Arc<Mutex<Persisted>>,
    channels: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>>,
    tasks: Arc<Mutex<HashMap<String, JoinHandle<()>>>>,
    discovered: Arc<Mutex<Vec<HostRecord>>>,
    workspace_identity: Arc<std::sync::Mutex<HashMap<String, (url::Origin, String)>>>,
    #[cfg(desktop)]
    windows: Arc<Mutex<()>>,
    #[cfg(desktop)]
    close_to_tray: Arc<std::sync::atomic::AtomicBool>,
    #[cfg(mobile)]
    mobile_workspace: Arc<std::sync::Mutex<Option<(url::Origin, url::Url)>>>,
}

impl BridgeState {
    fn new(app: AppHandle) -> Self {
        let path = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("state.json");
        let mut store = load_store(&path);
        for host in &mut store.hosts {
            host.endpoints
                .retain(|ep| normalize_http_endpoint(&ep.url).is_ok());
            choose_primary(host);
            host.online = false;
            host.last_error = None;
        }
        // Keep the ID stable even if this launch makes no changes in connection management.
        if matches!(path.try_exists(), Ok(false)) {
            if let Err(error) = write_store(&path, &store) {
                eprintln!("Could not persist the client ID: {error}");
            }
        }
        Self {
            app,
            path,
            #[cfg(desktop)]
            close_to_tray: Arc::new(std::sync::atomic::AtomicBool::new(
                store.preferences.close_to_tray,
            )),
            store: Arc::new(Mutex::new(store)),
            channels: Arc::new(Mutex::new(HashMap::new())),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            discovered: Arc::new(Mutex::new(Vec::new())),
            workspace_identity: Default::default(),
            #[cfg(desktop)]
            windows: Arc::new(Mutex::new(())),
            #[cfg(mobile)]
            mobile_workspace: Arc::new(std::sync::Mutex::new(None)),
        }
    }

    async fn save(&self) -> Result<(), String> {
        let value = self.store.lock().await;
        write_store(&self.path, &value)
    }

    #[cfg(desktop)]
    async fn remember_opened_host(&self, host_id: &str) -> Result<(), String> {
        let mut store = self.store.lock().await;
        let Some(index) = store.hosts.iter().position(|host| host.host_id == host_id) else {
            // The host may have been removed while it was opening.
            return Ok(());
        };
        let at = now();
        if store.last_host_id.as_deref() == Some(host_id)
            && store.hosts[index].last_used_at.as_deref() == Some(at.as_str())
        {
            return Ok(());
        }
        let mut next = store.clone();
        next.last_host_id = Some(host_id.to_owned());
        next.hosts[index].last_used_at = Some(at.clone());
        write_store(&self.path, &next)?;
        *store = next;
        drop(store);
        let _ = self.app.emit_to(
            "main",
            "host-used",
            json!({"hostId":host_id,"lastUsedAt":at}),
        );
        Ok(())
    }
}

fn write_store(path: &Path, store: &Persisted) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|error| error.to_string())?;
    }
    let temporary = path.with_extension("json.tmp");
    fs::write(
        &temporary,
        serde_json::to_vec_pretty(store).map_err(|error| error.to_string())?,
    )
    .map_err(|error| error.to_string())?;
    fs::rename(&temporary, path).map_err(|error| error.to_string())
}

fn load_store(path: &Path) -> Persisted {
    let mut store = fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| Persisted {
            client_id: Uuid::new_v4().to_string(),
            hosts: Vec::new(),
            client_name: String::new(),
            preferences: Default::default(),
            last_host_id: None,
        });
    if store.client_name.trim().is_empty() || store.client_name == "未命名设备 · Tauri" {
        store.client_name = default_client_name(&store.client_id);
    }
    store
}

fn default_client_name(client_id: &str) -> String {
    #[cfg(target_os = "macos")]
    let device = std::process::Command::new("/usr/sbin/scutil")
        .args(["--get", "ComputerName"])
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .or_else(|| std::env::var("HOSTNAME").ok());
    #[cfg(target_os = "windows")]
    let device = std::env::var("COMPUTERNAME").ok();
    #[cfg(target_os = "linux")]
    let device = fs::read_to_string("/etc/hostname").ok();
    #[cfg(not(any(target_os = "macos", target_os = "windows", target_os = "linux")))]
    let device: Option<String> = None;
    let platform = match std::env::consts::OS {
        "macos" => "Mac",
        "windows" => "Windows",
        "linux" => "Linux",
        "ios" => "iOS",
        "android" => "Android",
        _ => "设备",
    };
    let name: String = device
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty())
        .unwrap_or(platform)
        .chars()
        .take(64)
        .collect();
    let suffix = client_id
        .get(client_id.len().saturating_sub(6)..)
        .unwrap_or_default();
    format!("{name} 的 Tauri {suffix}")
}

fn normalize_http_endpoint(input: &str) -> Result<String, String> {
    let input = input.trim();
    if input.contains("://") && !input.starts_with("http://") && !input.starts_with("https://") {
        return Err("请输入 HTTP(S) 地址".into());
    }
    let value = if input.starts_with("http://") || input.starts_with("https://") {
        input.to_owned()
    } else {
        format!("http://{}", input)
    };
    let mut parsed = url::Url::parse(&value).map_err(|error| error.to_string())?;
    if !matches!(parsed.scheme(), "http" | "https")
        || !parsed.username().is_empty()
        || parsed.password().is_some()
        || parsed.query().is_some()
        || parsed.fragment().is_some()
    {
        return Err("请输入不带凭据、参数或片段的 HTTP(S) 地址".into());
    }
    if match parsed.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => {
            ip.is_loopback() || ip.to_ipv4_mapped().is_some_and(|ip| ip.is_loopback())
        }
        Some(url::Host::Domain(name)) => {
            name.trim_end_matches('.') == "localhost"
                || name.trim_end_matches('.').ends_with(".localhost")
        }
        None => true,
    } {
        return Err("请使用 Host 的局域网或 Tailscale 地址，而非回环地址".into());
    }
    if parsed.path() == "/" {
        parsed.set_path("");
    }
    Ok(parsed.to_string().trim_end_matches('/').to_owned())
}

fn websocket_endpoint(endpoint: &str, client_id: &str) -> Result<String, String> {
    let value = normalize_http_endpoint(endpoint)?;
    let ws = value
        .replacen("https://", "wss://", 1)
        .replacen("http://", "ws://", 1);
    Ok(format!(
        "{}/_dsh-bridge/ws?clientId={}",
        ws.trim_end_matches('/'),
        urlencoding(client_id)
    ))
}

fn urlencoding(value: &str) -> String {
    value
        .replace('%', "%25")
        .replace(' ', "%20")
        .replace('+', "%2B")
}

fn now() -> String {
    format!(
        "{}",
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_secs()
    )
}

fn endpoint_priority(source: &str) -> u8 {
    match source {
        "lan" => 0,
        "manual" => 1,
        "tailscale" => 2,
        _ => 3,
    }
}

fn choose_primary(host: &mut HostRecord) {
    host.endpoints
        .sort_by_key(|ep| endpoint_priority(&ep.source));
    host.endpoint = host
        .endpoints
        .first()
        .map(|ep| ep.url.clone())
        .unwrap_or_default();
    host.source = host
        .endpoints
        .first()
        .map(|ep| ep.source.clone())
        .unwrap_or_default();
}

fn record(host: Discovery, endpoint: String, source: &str, verified: bool) -> HostRecord {
    HostRecord {
        host_id: host.host_id,
        host_name: host.host_name,
        display_name: None,
        endpoint: endpoint.clone(),
        source: source.into(),
        endpoints: vec![Endpoint {
            url: endpoint,
            source: source.into(),
            last_verified_at: verified.then(now),
        }],
        protocol_version: host.protocol_version,
        tcp_port: host.tcp_port,
        online: false,
        last_seen: Some(now()),
        last_used_at: None,
        last_error: None,
        client_name: String::new(),
    }
}

fn merge_host(hosts: &mut Vec<HostRecord>, incoming: HostRecord) {
    let Some(host) = hosts
        .iter_mut()
        .find(|host| host.host_id == incoming.host_id)
    else {
        hosts.push(incoming);
        return;
    };
    if incoming
        .endpoints
        .iter()
        .any(|ep| ep.last_verified_at.is_some())
    {
        host.host_name = incoming.host_name;
    }
    if incoming.display_name.is_some() {
        host.display_name = incoming.display_name;
    }
    host.last_seen = incoming.last_seen;
    for endpoint in incoming.endpoints {
        if let Some(existing) = host.endpoints.iter_mut().find(|ep| ep.url == endpoint.url) {
            if endpoint_priority(&endpoint.source) < endpoint_priority(&existing.source) {
                existing.source = endpoint.source;
            }
            if endpoint.last_verified_at.is_some() {
                existing.last_verified_at = endpoint.last_verified_at;
            }
        } else {
            host.endpoints.push(endpoint);
        }
    }
    choose_primary(host);
}

#[tauri::command]
async fn get_client_identity(state: State<'_, BridgeState>) -> Result<Value, String> {
    let store = state.store.lock().await;
    Ok(json!({"clientId":store.client_id,"clientName":store.client_name}))
}

#[tauri::command]
async fn list_hosts(state: State<'_, BridgeState>) -> Result<Vec<HostRecord>, String> {
    Ok(state.store.lock().await.hosts.clone())
}

fn clean_display_name(name: &str) -> Result<Option<String>, String> {
    let name = name.trim();
    if name.chars().any(char::is_control) || name.chars().count() > 128 {
        return Err("显示名称不能含有控制字符或超过 128 字".into());
    }
    Ok((!name.is_empty()).then(|| name.to_owned()))
}

#[tauri::command]
async fn validate_and_save_host(
    expected_host_id: Option<String>,
    endpoint: String,
    display_name: Option<String>,
    state: State<'_, BridgeState>,
) -> Result<HostRecord, String> {
    let display_name = clean_display_name(display_name.as_deref().unwrap_or_default())?;
    let base = normalize_http_endpoint(&endpoint)?;
    let discovery = discovery::probe(&discovery::discovery_client()?, &base).await?;
    let mut incoming = manual_record(base, expected_host_id.as_deref(), discovery)?;
    incoming.display_name = display_name;
    let host_id = incoming.host_id.clone();
    let hosts = {
        let mut store = state.store.lock().await;
        incoming.client_name.clone_from(&store.client_name);
        merge_host(&mut store.hosts, incoming);
        store.hosts.clone()
    };
    state.save().await?;
    workspace::refresh_menu(&state.app, &hosts);
    Ok(hosts
        .into_iter()
        .find(|host| host.host_id == host_id)
        .unwrap())
}

fn manual_record(
    base: String,
    expected: Option<&str>,
    discovery: Option<Discovery>,
) -> Result<HostRecord, String> {
    let expected = expected
        .map(str::trim)
        .filter(|id| !id.is_empty())
        .map(|id| {
            Uuid::parse_str(id)
                .map(|uuid| uuid.to_string())
                .map_err(|_| "Host ID 必须是 UUID".to_string())
        })
        .transpose()?;
    if let Some(info) = discovery {
        if expected.is_some_and(|id| id != info.host_id) {
            return Err("该地址属于另一个 Host".into());
        }
        return Ok(record(info, base, "manual", true));
    }
    // HTTP 401 doesn't identify the Host. Only save when the user supplied the expected ID.
    let host_id = expected.ok_or_else(|| {
        "此地址要求配对。请填入主机「桥接管理」里的 Host ID，再打开 DSH 完成配对。".to_string()
    })?;
    let url = url::Url::parse(&base).map_err(|error| error.to_string())?;
    let info = Discovery {
        host_id,
        host_name: url.host_str().unwrap_or_default().into(),
        protocol_version: PROTOCOL_VERSION,
        tcp_port: url.port_or_known_default().unwrap_or_default(),
        lan_addresses: Vec::new(),
    };
    Ok(record(info, base, "manual", false))
}

#[derive(Serialize)]
struct DiscoveryResult {
    hosts: Vec<HostRecord>,
    discovered: Vec<HostRecord>,
    tailscale: discovery::TailscaleScan,
}

#[tauri::command]
async fn discover_hosts(state: State<'_, BridgeState>) -> Result<DiscoveryResult, String> {
    let (verified, pending, tailscale) = discovery::scan().await?;
    let confirmed_lan: HashSet<_> = verified
        .iter()
        .flat_map(|(host, _, _)| {
            host.lan_addresses.iter().map(move |ip| {
                (
                    host.host_id.clone(),
                    format!("http://{ip}:{}", host.tcp_port),
                )
            })
        })
        .collect();
    let mut found = Vec::new();
    for (candidates, verified) in [(verified, true), (pending, false)] {
        for (host, endpoint, source) in candidates {
            merge_host(&mut found, record(host, endpoint, source, verified));
        }
    }
    let mut changed = false;
    let hosts = {
        let mut store = state.store.lock().await;
        found.retain_mut(|host| {
            if let Some(saved) = store
                .hosts
                .iter()
                .find(|saved| saved.host_id == host.host_id)
            {
                // A UDP reply alone cannot silently replace the route for a saved Host.
                let id = host.host_id.clone();
                let (accepted, suggested): (Vec<_>, Vec<_>) =
                    host.endpoints.drain(..).partition(|ep| {
                        ep.last_verified_at.is_some()
                            || saved.endpoints.iter().any(|known| known.url == ep.url)
                            || confirmed_lan.contains(&(id.clone(), ep.url.clone()))
                    });
                if !accepted.is_empty() {
                    let mut updates = host.clone();
                    updates.endpoints = accepted;
                    merge_host(&mut store.hosts, updates);
                    changed = true;
                }
                host.endpoints = suggested;
                choose_primary(host);
                !host.endpoints.is_empty()
            } else {
                true
            }
        });
        store.hosts.clone()
    };
    if changed {
        state.save().await?;
        workspace::refresh_menu(&state.app, &hosts);
    }
    *state.discovered.lock().await = found.clone();
    Ok(DiscoveryResult {
        hosts,
        discovered: found,
        tailscale,
    })
}

#[tauri::command]
async fn save_discovered_host(
    host_id: String,
    display_name: Option<String>,
    state: State<'_, BridgeState>,
) -> Result<Vec<HostRecord>, String> {
    let mut host = state
        .discovered
        .lock()
        .await
        .iter()
        .find(|host| host.host_id == host_id)
        .cloned()
        .ok_or_else(|| "未发现这个 Host，请刷新后重试".to_string())?;
    host.display_name = clean_display_name(display_name.as_deref().unwrap_or_default())?;
    let hosts = {
        let mut store = state.store.lock().await;
        host.client_name.clone_from(&store.client_name);
        merge_host(&mut store.hosts, host);
        store.hosts.clone()
    };
    state.save().await?;
    state
        .discovered
        .lock()
        .await
        .retain(|host| host.host_id != host_id);
    workspace::refresh_menu(&state.app, &hosts);
    Ok(hosts)
}

#[tauri::command]
async fn rename_host(
    host_id: String,
    display_name: String,
    state: State<'_, BridgeState>,
) -> Result<Vec<HostRecord>, String> {
    let display_name = clean_display_name(&display_name)?;
    let hosts = {
        let mut store = state.store.lock().await;
        let mut next = store.clone();
        let host = next
            .hosts
            .iter_mut()
            .find(|host| host.host_id == host_id)
            .ok_or_else(|| "Host 不存在".to_string())?;
        host.display_name = display_name;
        write_store(&state.path, &next)?;
        *store = next;
        store.hosts.clone()
    };
    workspace::refresh_menu(&state.app, &hosts);
    Ok(hosts)
}

#[tauri::command]
async fn forget_host(
    host_id: String,
    state: State<'_, BridgeState>,
) -> Result<Vec<HostRecord>, String> {
    let hosts = {
        let mut store = state.store.lock().await;
        store.hosts.retain(|host| host.host_id != host_id);
        if store.last_host_id.as_deref() == Some(host_id.as_str()) {
            store.last_host_id = None;
        }
        store.hosts.clone()
    };
    state.save().await?;
    disconnect_host(host_id.clone(), state.clone()).await?;
    workspace::close(&state.app, &host_id).await;
    workspace::refresh_menu(&state.app, &hosts);
    Ok(hosts)
}

#[tauri::command]
async fn connect_host(host_id: String, state: State<'_, BridgeState>) -> Result<(), String> {
    let host = state
        .store
        .lock()
        .await
        .hosts
        .iter()
        .find(|host| host.host_id == host_id)
        .cloned()
        .ok_or_else(|| "Host 不存在".to_string())?;
    let mut tasks = state.tasks.lock().await;
    if tasks.contains_key(&host_id) {
        return Ok(());
    }
    let cloned = state.inner().clone();
    let handle = tokio::spawn(async move {
        connection_loop(cloned, host.host_id).await;
    });
    tasks.insert(host_id, handle);
    Ok(())
}

#[tauri::command]
async fn disconnect_host(host_id: String, state: State<'_, BridgeState>) -> Result<(), String> {
    if let Some(handle) = state.tasks.lock().await.remove(&host_id) {
        handle.abort();
    }
    state.channels.lock().await.remove(&host_id);
    Ok(())
}

async fn connection_loop(state: BridgeState, host_id: String) {
    let mut backoff = 1u64;
    loop {
        let Some(host) = state
            .store
            .lock()
            .await
            .hosts
            .iter()
            .find(|host| host.host_id == host_id)
            .cloned()
        else {
            return;
        };
        let mut last_error = None;
        for endpoint in &host.endpoints {
            let result = connect_once(&state, &host, endpoint).await;
            state.channels.lock().await.remove(&host_id);
            match result {
                Ok(()) => {
                    backoff = 1;
                    last_error = None;
                    break;
                }
                Err(error) => {
                    last_error = Some(error);
                }
            }
        }
        update_host_status(&state, &host_id, false, last_error).await;
        backoff = (backoff * 2).min(30);
        tokio::time::sleep(Duration::from_secs(backoff)).await;
    }
}

async fn update_host_status(
    state: &BridgeState,
    host_id: &str,
    online: bool,
    error: Option<String>,
) {
    let mut store = state.store.lock().await;
    if let Some(host) = store.hosts.iter_mut().find(|host| host.host_id == host_id) {
        if host.online == online && host.last_error == error {
            return;
        }
        host.online = online;
        host.last_error = error.clone();
        let _ = state.app.emit_to(
            "main",
            "host-status",
            json!({"hostId":host_id,"online":online,"lastError":error}),
        );
    }
}

async fn connect_once(
    state: &BridgeState,
    host: &HostRecord,
    endpoint: &Endpoint,
) -> Result<(), String> {
    let (client_id, client_name) = {
        let store = state.store.lock().await;
        (store.client_id.clone(), store.client_name.clone())
    };
    let url = websocket_endpoint(&endpoint.url, &client_id)?;
    let mut request = url
        .into_client_request()
        .map_err(|error| error.to_string())?;
    let cookie = workspace::pairing_cookie(&state.app, &host.host_id, &endpoint.url);
    if endpoint.last_verified_at.is_none() {
        let cookie = cookie
            .as_ref()
            .ok_or_else(|| "请先在 DSH 页面完成配对".to_string())?;
        let probe = discovery::discovery_client()?
            .get(format!("{}/_dsh-bridge/discover", endpoint.url))
            .header(reqwest::header::COOKIE, cookie.clone());
        if !matches!(discovery::probe_request(probe).await, Ok(Some(info)) if info.host_id == host.host_id)
        {
            return Err("此地址未通过 Host 身份或配对校验".into());
        }
    }
    if let Some(cookie) = cookie {
        request
            .headers_mut()
            .insert(reqwest::header::COOKIE, cookie);
    }
    let origin = url::Url::parse(&endpoint.url)
        .map_err(|error| error.to_string())?
        .origin()
        .ascii_serialization();
    request.headers_mut().insert(
        reqwest::header::ORIGIN,
        origin.parse().map_err(|_| "无效的 Host 源")?,
    );
    let (stream, _) = timeout(Duration::from_secs(4), connect_async(request))
        .await
        .map_err(|_| "通知连接超时".to_string())?
        .map_err(|error| error.to_string())?;
    let (mut write, mut read) = stream.split();
    let hello = json!({ "type": "hello", "protocolVersion": PROTOCOL_VERSION, "expectedHostId": host.host_id, "clientId": client_id, "clientName": client_name, "platform": std::env::consts::OS, "appVersion": env!("CARGO_PKG_VERSION") });
    write
        .send(Message::Text(hello.to_string().into()))
        .await
        .map_err(|error| error.to_string())?;
    let Ok(Some(Ok(Message::Text(welcome)))) = timeout(Duration::from_secs(4), read.next()).await
    else {
        return Err("Host 未确认通知连接".into());
    };
    let welcome: Value = serde_json::from_str(&welcome).map_err(|error| error.to_string())?;
    if welcome["type"] != "welcome"
        || welcome["hostId"] != host.host_id
        || welcome["protocolVersion"] != PROTOCOL_VERSION
    {
        return Err("Host 未通过通知连接身份校验".into());
    }
    let (tx, mut rx) = mpsc::unbounded_channel();
    state
        .channels
        .lock()
        .await
        .insert(host.host_id.clone(), tx.clone());
    update_host_status(state, &host.host_id, true, None).await;
    let mut heartbeat = interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            Some(value) = rx.recv() => {
                write.send(Message::Text(value.to_string().into())).await.map_err(|error| error.to_string())?;
            }
            result = read.next() => {
                let Some(result) = result else { break; };
                let message = result.map_err(|error| error.to_string())?;
                let close = message.is_close();
                if let Message::Text(text) = message {
                    if let Ok(event) = serde_json::from_str::<Value>(&text) {
                        handle_event(state, host, &tx, event)?;
                    }
                }
                if close { break; }
            }
            _ = heartbeat.tick() => {
                write.send(Message::Text(r#"{"type":"heartbeat"}"#.into())).await.map_err(|error| error.to_string())?;
            }
            else => break,
        }
    }
    Ok(())
}

fn handle_event(
    state: &BridgeState,
    host: &HostRecord,
    tx: &mpsc::UnboundedSender<Value>,
    event: Value,
) -> Result<(), String> {
    if let Some(id) = event.get("hostId").and_then(Value::as_str) {
        if id != host.host_id {
            return Err("通知的 Host ID 与连接不匹配".into());
        }
    }
    if let Some(event_id) = event.get("eventId") {
        let _ = tx.send(json!({ "type": "ack", "eventId": event_id }));
    }
    if event["type"] == "endpoints-updated" {
        let _ = state.app.emit_to("main", "bridge-event", event.clone());
    }
    if matches!(
        event.get("type").and_then(Value::as_str),
        Some("round-finished") | Some("needs-attention")
    ) {
        if let Err(error) = show_notification(state, host, &event) {
            let _ = state.app.emit_to("main", "notification-error", error);
        }
    }
    Ok(())
}

fn show_notification(state: &BridgeState, host: &HostRecord, event: &Value) -> Result<(), String> {
    #[cfg(mobile)]
    if event["type"] == "needs-attention" && event["test"] == true {
        use tauri::plugin::PermissionState;
        let notification = state.app.notification();
        if notification
            .permission_state()
            .map_err(|error| error.to_string())?
            != PermissionState::Granted
            && notification
                .request_permission()
                .map_err(|error| error.to_string())?
                != PermissionState::Granted
        {
            return Err("系统未允许 DSH Client 发送通知".into());
        }
    }
    let (subject, fallback) = match event["type"].as_str() {
        Some("round-finished") => ("DSH", "这一轮已结束。"),
        Some("needs-attention") => ("DSH", "这个会话需要处理。"),
        _ => ("DSH", "DSH 事件"),
    };
    let title = format!(
        "{} · {}",
        host.display_name.as_deref().unwrap_or(&host.host_name),
        event["sessionTitle"].as_str().unwrap_or(subject)
    );
    let mut builder = state
        .app
        .notification()
        .builder()
        .title(title)
        .body(event["summary"].as_str().unwrap_or(fallback))
        .auto_cancel();
    if event["sound"].as_bool() == Some(true) {
        #[cfg(target_os = "macos")]
        {
            builder = builder.sound("NSUserNotificationDefaultSoundName");
        }
        #[cfg(target_os = "windows")]
        {
            builder = builder.sound("Default");
        }
        #[cfg(target_os = "ios")]
        {
            builder = builder.sound("default");
        }
        #[cfg(all(unix, not(target_os = "macos"), not(mobile)))]
        {
            builder = builder.sound("message-new-instant");
        }
    }
    #[cfg(target_os = "android")]
    if event["sound"].as_bool() == Some(false) {
        let channel = tauri_plugin_notification::Channel::builder("dsh-silent", "DSH 静音通知")
            .importance(tauri_plugin_notification::Importance::Low)
            .build();
        state
            .app
            .notification()
            .create_channel(channel)
            .map_err(|error| error.to_string())?;
        builder = builder.channel_id("dsh-silent");
    }
    if let Some(session) = event["sessionId"].as_str().filter(|id| !id.is_empty()) {
        builder = builder
            .extra("hostId", &host.host_id)
            .extra("sessionId", session);
        #[cfg(target_os = "macos")]
        {
            builder = builder.action_type_id(workspace::OPEN_SESSION_ACTION);
        }
    }
    builder
        .show()
        .map_err(|error| format!("收到 Host 通知，但提交给系统失败：{error}"))
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    let builder = tauri::Builder::default()
        .append_invoke_initialization_script("\nwindow.__DSH_SHELL__ = true;\n")
        .on_page_load(workspace::page_loaded)
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init());
    #[cfg(desktop)]
    let builder = builder
        .on_window_event(settings::on_window_event)
        .plugin(tauri_plugin_autostart::Builder::new().build());
    builder
        .setup(|app| {
            app.manage(BridgeState::new(app.handle().clone()));
            #[cfg(desktop)]
            if settings::updates_available(app.config()) {
                app.handle()
                    .plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            workspace::setup(app.handle());
            #[cfg(desktop)]
            settings::setup(app.handle());
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_client_identity,
            list_hosts,
            validate_and_save_host,
            discover_hosts,
            save_discovered_host,
            rename_host,
            forget_host,
            workspace::open_host,
            workspace::workspace_tabs,
            workspace::tab_action,
            connect_host,
            disconnect_host,
            settings::set_client_name,
            settings::get_shell_settings,
            settings::save_shell_settings,
        ])
        .build(tauri::generate_context!())
        .expect("error while building DSH Client")
        .run(|_app, _event| {
            #[cfg(target_os = "macos")]
            if let tauri::RunEvent::Reopen {
                has_visible_windows: false,
                ..
            } = _event
            {
                workspace::request_manager(_app);
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn legacy_store_keeps_identity_and_new_alias_survives_discovery() {
        let legacy = json!({"clientId":"device-id","clientName":"device-name","hosts":[{
            "hostId":"host-id","hostName":"old server name","endpoint":"http://192.168.0.2:3081",
            "endpoints":[],"protocolVersion":1,"tcpPort":3081,"source":"manual","online":false,
            "lastSeen":null,"lastError":null,"clientName":"device-name"
        }]});
        let mut store: Persisted = serde_json::from_value(legacy).unwrap();
        assert_eq!(store.client_id, "device-id");
        assert!(store.last_host_id.is_none());
        assert!(store.hosts[0].display_name.is_none());
        store.hosts[0].display_name = clean_display_name(" 本地别名 ").unwrap();
        store.hosts[0].last_used_at = Some(now());
        let discovery = Discovery {
            host_id: "host-id".into(),
            host_name: "new server name".into(),
            protocol_version: 1,
            tcp_port: 3081,
            lan_addresses: vec![],
        };
        merge_host(
            &mut store.hosts,
            record(discovery, "http://192.168.0.2:3081".into(), "lan", true),
        );
        let store: Persisted =
            serde_json::from_value(serde_json::to_value(store).unwrap()).unwrap();
        assert_eq!(store.hosts[0].host_name, "new server name");
        assert_eq!(store.hosts[0].display_name.as_deref(), Some("本地别名"));
        assert!(store.hosts[0].last_used_at.is_some());
    }

    #[test]
    fn same_host_retains_both_addresses_and_prefers_lan_without_marking_it_verified() {
        let info = Discovery {
            host_id: "same-host".into(),
            host_name: "preview".into(),
            protocol_version: 1,
            tcp_port: 3081,
            lan_addresses: Vec::new(),
        };
        let mut hosts = Vec::new();
        merge_host(
            &mut hosts,
            record(
                info.clone(),
                "http://100.64.0.2:3081".into(),
                "tailscale",
                true,
            ),
        );
        merge_host(
            &mut hosts,
            record(info, "http://192.168.0.2:3081".into(), "lan", false),
        );
        let [host] = hosts.as_slice() else {
            panic!("expected one Host");
        };
        assert_eq!(host.endpoint, "http://192.168.0.2:3081");
        assert_eq!(host.endpoints.len(), 2);
        assert!(host.endpoints[0].last_verified_at.is_none());
        assert!(host.endpoints[1].last_verified_at.is_some());
        assert!(normalize_http_endpoint("http://[::ffff:127.0.0.1]:3081").is_err());
    }

    #[test]
    fn manual_pairing_requires_a_known_host_id_and_cannot_mark_the_address_verified() {
        let host_id = "501bd648-9aba-40a7-8184-d3f139230abf";
        let addr = "http://192.168.0.2:3081";
        assert!(manual_record(addr.into(), None, None).is_err());
        assert!(manual_record(addr.into(), Some("wrong"), None).is_err());
        let record = manual_record(addr.into(), Some(host_id), None).unwrap();
        assert_eq!(record.host_id, host_id);
        assert_eq!(record.endpoint, addr);
        assert!(record.endpoints[0].last_verified_at.is_none());
    }
}
