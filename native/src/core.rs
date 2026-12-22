use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use futures_util::{future::BoxFuture, SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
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

use url::Url;

#[path = "core/discovery.rs"]
mod discovery;
use discovery::{Discovery, PROTOCOL_VERSION};

pub(super) enum BridgeEvent<'a> {
    Manager(&'static str, Value),
    Notification(&'a HostRecord, &'a Value),
}

type EventSink = dyn Fn(BridgeEvent<'_>) + Send + Sync;
type CookieLookup =
    dyn for<'a> Fn(&'a str, &'a str, &'a str) -> BoxFuture<'a, Option<String>> + Send + Sync;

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
pub(super) struct Persisted {
    pub(super) client_id: String,
    pub(super) hosts: Vec<HostRecord>,
    pub(super) client_name: String,
    #[serde(default)]
    pub(super) preferences: Preferences,
    #[serde(default)]
    pub(super) last_host_id: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
pub(super) struct Preferences {
    pub(super) close_to_tray: bool,
    pub(super) auto_check_updates: bool,
    pub(super) reopen_last_host: bool,
}

#[derive(Clone)]
pub(super) struct CoreState {
    pub(super) path: PathBuf,
    pub(super) store: Arc<Mutex<Persisted>>,
    channels: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>>,
    tasks: Arc<Mutex<HashMap<String, JoinHandle<()>>>>,
    discovered: Arc<Mutex<Vec<HostRecord>>>,
    on_event: Arc<EventSink>,
    lookup_cookie: Arc<CookieLookup>,
}

impl CoreState {
    pub(super) fn new(
        path: PathBuf,
        store: Persisted,
        on_event: impl Fn(BridgeEvent<'_>) + Send + Sync + 'static,
        lookup_cookie: impl for<'a> Fn(&'a str, &'a str, &'a str) -> BoxFuture<'a, Option<String>>
            + Send
            + Sync
            + 'static,
    ) -> Self {
        Self {
            path,
            store: Arc::new(Mutex::new(store)),
            channels: Arc::new(Mutex::new(HashMap::new())),
            tasks: Arc::new(Mutex::new(HashMap::new())),
            discovered: Arc::new(Mutex::new(Vec::new())),
            on_event: Arc::new(on_event),
            lookup_cookie: Arc::new(lookup_cookie),
        }
    }

    fn emit(&self, name: &'static str, value: Value) {
        (self.on_event)(BridgeEvent::Manager(name, value));
    }

    pub(super) async fn remember_opened_host(&self, host_id: &str) -> Result<(), String> {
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
        self.emit("host-used", json!({"hostId":host_id,"lastUsedAt":at}));
        Ok(())
    }
}

pub(super) fn write_store(path: &Path, store: &Persisted) -> Result<(), String> {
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

pub(super) fn fresh_store() -> Persisted {
    let client_id = Uuid::new_v4().to_string();
    Persisted {
        client_name: default_client_name(&client_id),
        client_id,
        hosts: Vec::new(),
        preferences: Default::default(),
        last_host_id: None,
    }
}

pub(super) fn load_store(path: &Path) -> Result<Persisted, String> {
    let mut store: Persisted = match fs::read(path) {
        Ok(bytes) => {
            serde_json::from_slice(&bytes).map_err(|_| "无法读取连接管理数据".to_string())?
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            let store = fresh_store();
            // Persist the ID even if this launch makes no changes in connection management.
            write_store(path, &store)?;
            return Ok(store);
        }
        Err(error) => return Err(error.to_string()),
    };
    if store.client_name.trim().is_empty() || store.client_name == "未命名设备 · Tauri" {
        store.client_name = default_client_name(&store.client_id);
    }
    for host in &mut store.hosts {
        host.endpoints.retain_mut(|ep| {
            let Ok(url) = normalize_http_endpoint(&ep.url) else {
                return false;
            };
            ep.url = url;
            true
        });
        choose_primary(host);
        host.online = false;
        host.last_error = None;
    }
    Ok(store)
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
    format!("{name} 的 DSH Client {suffix}")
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

pub(super) async fn get_client_identity(state: &CoreState) -> Result<Value, String> {
    let store = state.store.lock().await;
    Ok(json!({"clientId":store.client_id,"clientName":store.client_name}))
}

pub(super) async fn list_hosts(state: &CoreState) -> Result<Vec<HostRecord>, String> {
    Ok(state.store.lock().await.hosts.clone())
}

fn clean_display_name(name: &str) -> Result<Option<String>, String> {
    let name = name.trim();
    if name.chars().any(char::is_control) || name.chars().count() > 128 {
        return Err("显示名称不能含有控制字符或超过 128 字".into());
    }
    Ok((!name.is_empty()).then(|| name.to_owned()))
}

pub(super) async fn validate_and_save_host(
    expected_host_id: Option<String>,
    endpoint: String,
    display_name: Option<String>,
    state: &CoreState,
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
        let mut next = store.clone();
        merge_host(&mut next.hosts, incoming);
        write_store(&state.path, &next)?;
        *store = next;
        store.hosts.clone()
    };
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
pub(super) struct DiscoveryResult {
    pub(super) hosts: Vec<HostRecord>,
    discovered: Vec<HostRecord>,
    tailscale: discovery::TailscaleScan,
}

pub(super) async fn discover_hosts(state: &CoreState) -> Result<(DiscoveryResult, bool), String> {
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
        let mut next = store.clone();
        found.retain_mut(|host| {
            if let Some(saved) = next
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
                    merge_host(&mut next.hosts, updates);
                    changed = true;
                }
                host.endpoints = suggested;
                choose_primary(host);
                !host.endpoints.is_empty()
            } else {
                true
            }
        });
        if changed {
            write_store(&state.path, &next)?;
            *store = next;
        }
        store.hosts.clone()
    };
    *state.discovered.lock().await = found.clone();
    Ok((
        DiscoveryResult {
            hosts,
            discovered: found,
            tailscale,
        },
        changed,
    ))
}

pub(super) async fn save_discovered_host(
    host_id: String,
    display_name: Option<String>,
    state: &CoreState,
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
        let mut next = store.clone();
        merge_host(&mut next.hosts, host);
        write_store(&state.path, &next)?;
        *store = next;
        store.hosts.clone()
    };
    state
        .discovered
        .lock()
        .await
        .retain(|host| host.host_id != host_id);
    Ok(hosts)
}

pub(super) async fn rename_host(
    host_id: String,
    display_name: String,
    state: &CoreState,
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
    Ok(hosts)
}

pub(super) async fn forget_host(
    host_id: String,
    state: &CoreState,
) -> Result<Vec<HostRecord>, String> {
    let hosts = {
        let mut store = state.store.lock().await;
        let mut next = store.clone();
        next.hosts.retain(|host| host.host_id != host_id);
        if next.last_host_id.as_deref() == Some(host_id.as_str()) {
            next.last_host_id = None;
        }
        write_store(&state.path, &next)?;
        *store = next;
        store.hosts.clone()
    };
    disconnect_host(host_id, state).await?;
    Ok(hosts)
}

pub(super) async fn connect_host(host_id: String, state: &CoreState) -> Result<(), String> {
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
    let cloned = state.clone();
    let handle = tokio::spawn(async move {
        connection_loop(cloned, host.host_id).await;
    });
    tasks.insert(host_id, handle);
    Ok(())
}

pub(super) async fn disconnect_host(host_id: String, state: &CoreState) -> Result<(), String> {
    if let Some(handle) = state.tasks.lock().await.remove(&host_id) {
        handle.abort();
    }
    state.channels.lock().await.remove(&host_id);
    Ok(())
}

async fn connection_loop(state: CoreState, host_id: String) {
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

async fn update_host_status(state: &CoreState, host_id: &str, online: bool, error: Option<String>) {
    let mut store = state.store.lock().await;
    if let Some(host) = store.hosts.iter_mut().find(|host| host.host_id == host_id) {
        if host.online == online && host.last_error == error {
            return;
        }
        host.online = online;
        host.last_error = error.clone();
        state.emit(
            "host-status",
            json!({"hostId":host_id,"online":online,"lastError":error}),
        );
    }
}

async fn connect_once(
    state: &CoreState,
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
    let cookie = state.pairing_cookie(&host.host_id, &endpoint.url).await;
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
    state: &CoreState,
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
        state.emit("bridge-event", event);
        return Ok(());
    }
    if matches!(
        event.get("type").and_then(Value::as_str),
        Some("round-finished") | Some("needs-attention")
    ) {
        (state.on_event)(BridgeEvent::Notification(host, &event));
    }
    Ok(())
}

fn pairing_cookie_name(url: &Url) -> String {
    let origin = url.origin().ascii_serialization();
    // DSH browser-auth uses the authority for HTTP and the origin for HTTPS.
    let audience = origin.strip_prefix("http://").unwrap_or(&origin);
    let digest = ring::digest::digest(&ring::digest::SHA256, audience.as_bytes());
    format!("dsh-auth-{}", URL_SAFE_NO_PAD.encode(digest.as_ref()))
}

fn pairing_cookie_header(name: &str, value: &str) -> Option<reqwest::header::HeaderValue> {
    // RFC 6265 cookie-octet excludes delimiters and whitespace, not just invalid header bytes.
    if value.is_empty()
        || !value
            .bytes()
            .all(|b| matches!(b, 0x21 | 0x23..=0x2b | 0x2d..=0x3a | 0x3c..=0x5b | 0x5d..=0x7e))
    {
        return None;
    }
    let mut header = reqwest::header::HeaderValue::from_str(&format!("{name}={value}")).ok()?;
    header.set_sensitive(true);
    Some(header)
}

impl CoreState {
    async fn pairing_cookie(
        &self,
        host_id: &str,
        endpoint: &str,
    ) -> Option<reqwest::header::HeaderValue> {
        let url = Url::parse(&format!("{endpoint}/_dsh-bridge/ws")).ok()?;
        let name = pairing_cookie_name(&url);
        let value = (self.lookup_cookie)(host_id, endpoint, &name).await?;
        pairing_cookie_header(&name, &value)
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Target {
    pub(super) host_id: String,
    pub(super) session_id: Option<String>,
}

pub(super) struct Workspace {
    pub(super) host_name: String,
    pub(super) url: Url,
    pub(super) client_id: String,
}

fn workspace_url(endpoint: &str, target: &Target) -> Result<Url, String> {
    let mut url = Url::parse(&format!("{}/", normalize_http_endpoint(endpoint)?))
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

pub(super) async fn resolve(
    state: &CoreState,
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
                let Some(cookie) = state.pairing_cookie(&host.host_id, &ep.url).await else {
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

pub(super) fn client_name(name: &str, client_id: &str) -> String {
    let name = name.trim();
    if name.is_empty() {
        default_client_name(client_id)
    } else {
        name.chars().take(128).collect()
    }
}

pub(super) async fn broadcast_client_name(state: &CoreState, name: &str) {
    let update = json!({"type":"setClientName","clientName":name});
    for channel in state.channels.lock().await.values() {
        let _ = channel.send(update.clone());
    }
}

pub(super) async fn set_client_name(client_name: String, state: &CoreState) -> Result<(), String> {
    let mut store = state.store.lock().await;
    let mut next = store.clone();
    next.client_name = self::client_name(&client_name, &store.client_id);
    write_store(&state.path, &next)?;
    *store = next;
    broadcast_client_name(state, &store.client_name).await;
    Ok(())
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
    }

    #[test]
    fn pairing_cookie_header_only_accepts_a_single_sensitive_cookie() {
        let name = pairing_cookie_name(&Url::parse("http://192.168.0.12:3081/").unwrap());
        let header = pairing_cookie_header(&name, "fixture.token").unwrap();
        assert_eq!(header.to_str().unwrap(), format!("{name}=fixture.token"));
        assert!(header.is_sensitive());
        for value in ["", "second=1; third=1", "token\r\nX-Other: injected", "a b"] {
            assert!(pairing_cookie_header(&name, value).is_none());
        }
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
    }
}
