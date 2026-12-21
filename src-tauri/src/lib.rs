use std::{collections::HashMap, fs, net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};

use futures_util::{SinkExt, StreamExt};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, Manager, State};
use tauri_plugin_notification::NotificationExt;
use tokio::{
    net::UdpSocket,
    sync::{mpsc, Mutex},
    task::JoinHandle,
    time::{interval, timeout},
};
use tokio_tungstenite::{connect_async, tungstenite::Message};
use uuid::Uuid;

const PROTOCOL_VERSION: u32 = 1;
const HTTP_PORT: u16 = 3081;
const DISCOVERY_PORT: u16 = 3082;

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
    pub endpoint: String,
    pub endpoints: Vec<Endpoint>,
    pub protocol_version: u32,
    pub tcp_port: u16,
    pub source: String,
    pub online: bool,
    pub last_seen: Option<String>,
    pub last_error: Option<String>,
    pub client_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Presence {
    foreground: bool,
    visible: bool,
    active_session_id: Option<String>,
    updated_at: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Persisted {
    client_id: String,
    hosts: Vec<HostRecord>,
    active_host_id: Option<String>,
    client_name: String,
    presence: Presence,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Discovery {
    protocol_version: u32,
    host_id: String,
    host_name: String,
    tcp_port: u16,
    #[serde(default)]
    lan_addresses: Vec<String>,
}

#[derive(Debug, Clone)]
struct BridgeState {
    app: AppHandle,
    path: PathBuf,
    store: Arc<Mutex<Persisted>>,
    channels: Arc<Mutex<HashMap<String, mpsc::UnboundedSender<Value>>>>,
    tasks: Arc<Mutex<HashMap<String, JoinHandle<()>>>>,
}

impl BridgeState {
    fn new(app: AppHandle) -> Self {
        let path = app
            .path()
            .app_data_dir()
            .unwrap_or_else(|_| PathBuf::from("."));
        let store = load_store(&path.join("state.json"));
        Self {
            app,
            path: path.join("state.json"),
            store: Arc::new(Mutex::new(store)),
            channels: Arc::new(Mutex::new(HashMap::new())),
            tasks: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    async fn save(&self) -> Result<(), String> {
        let value = self.store.lock().await.clone();
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|error| error.to_string())?;
        }
        let temporary = self.path.with_extension("json.tmp");
        fs::write(
            &temporary,
            serde_json::to_vec_pretty(&value).map_err(|error| error.to_string())?,
        )
        .map_err(|error| error.to_string())?;
        fs::rename(&temporary, &self.path).map_err(|error| error.to_string())?;
        Ok(())
    }
}

fn load_store(path: &PathBuf) -> Persisted {
    fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_else(|| Persisted {
            client_id: Uuid::new_v4().to_string(),
            hosts: Vec::new(),
            active_host_id: None,
            client_name: default_client_name(),
            presence: Presence::default(),
        })
}

fn default_client_name() -> String {
    let hostname = std::env::var("HOSTNAME").unwrap_or_else(|_| "未命名设备".into());
    format!("{} · Tauri", hostname.chars().take(32).collect::<String>())
}

fn normalize_http_endpoint(input: &str) -> Result<String, String> {
    let value = if input.starts_with("http://") || input.starts_with("https://") {
        input.to_owned()
    } else {
        format!("http://{}", input)
    };
    let mut parsed = url::Url::parse(&value).map_err(|error| error.to_string())?;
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

async fn fetch_discovery(endpoint: &str) -> Result<(Discovery, String), String> {
    let base = normalize_http_endpoint(endpoint)?;
    let response = reqwest::Client::new()
        .get(format!("{}/_dsh-bridge/discover", base))
        .timeout(Duration::from_secs(2))
        .send()
        .await
        .map_err(|error| error.to_string())?;
    if !response.status().is_success() {
        return Err(format!("HTTP {}", response.status()));
    }
    let discovery = response
        .json::<Discovery>()
        .await
        .map_err(|error| error.to_string())?;
    if discovery.protocol_version != PROTOCOL_VERSION || discovery.host_id.is_empty() {
        return Err("invalid discovery response".into());
    }
    Ok((discovery, base))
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

fn merge_host(
    store: &mut Persisted,
    discovery: Discovery,
    endpoint: String,
    source: &str,
) -> HostRecord {
    if let Some(host) = store
        .hosts
        .iter_mut()
        .find(|host| host.host_id == discovery.host_id)
    {
        host.host_name = discovery.host_name.clone();
        host.protocol_version = discovery.protocol_version;
        host.tcp_port = discovery.tcp_port;
        host.online = true;
        host.last_seen = Some(now());
        if !host
            .endpoints
            .iter()
            .any(|candidate| candidate.url == endpoint)
        {
            host.endpoints.push(Endpoint {
                url: endpoint.clone(),
                source: source.into(),
                last_verified_at: Some(now()),
            });
        }
        host.endpoints
            .sort_by_key(|candidate| endpoint_priority(&candidate.source));
        if host.endpoint.is_empty()
            || endpoint_priority(source)
                < host
                    .endpoints
                    .iter()
                    .find(|candidate| candidate.url == host.endpoint)
                    .map(|candidate| endpoint_priority(&candidate.source))
                    .unwrap_or(3)
        {
            host.endpoint = host
                .endpoints
                .first()
                .map(|candidate| candidate.url.clone())
                .unwrap_or(endpoint);
        }
        host.clone()
    } else {
        let host = HostRecord {
            host_id: discovery.host_id,
            host_name: discovery.host_name,
            endpoint: endpoint.clone(),
            endpoints: vec![Endpoint {
                url: endpoint,
                source: source.into(),
                last_verified_at: Some(now()),
            }],
            protocol_version: discovery.protocol_version,
            tcp_port: discovery.tcp_port,
            source: source.into(),
            online: true,
            last_seen: Some(now()),
            last_error: None,
            client_name: store.client_name.clone(),
        };
        store.hosts.push(host.clone());
        host
    }
}

#[tauri::command]
async fn get_client_id(state: State<'_, BridgeState>) -> Result<String, String> {
    Ok(state.store.lock().await.client_id.clone())
}

#[tauri::command]
async fn list_hosts(state: State<'_, BridgeState>) -> Result<Vec<HostRecord>, String> {
    Ok(state.store.lock().await.hosts.clone())
}

#[tauri::command]
async fn set_active_host(host_id: String, state: State<'_, BridgeState>) -> Result<(), String> {
    state.store.lock().await.active_host_id = Some(host_id);
    state.save().await
}

#[tauri::command]
async fn set_presence(
    foreground: bool,
    visible: bool,
    active_session_id: Option<String>,
    state: State<'_, BridgeState>,
) -> Result<(), String> {
    let presence = Presence {
        foreground,
        visible,
        active_session_id,
        updated_at: Some(now()),
    };
    state.store.lock().await.presence = presence.clone();
    let message = json!({ "type": "presence", "foreground": presence.foreground, "visible": presence.visible, "activeSessionId": presence.active_session_id, "updatedAt": presence.updated_at });
    for sender in state.channels.lock().await.values() {
        let _ = sender.send(message.clone());
    }
    state.save().await
}

#[tauri::command]
async fn validate_and_save_host(
    expected_host_id: Option<String>,
    endpoint: String,
    state: State<'_, BridgeState>,
) -> Result<HostRecord, String> {
    let (discovery, base) = fetch_discovery(&endpoint).await?;
    if expected_host_id
        .as_deref()
        .is_some_and(|expected| expected != discovery.host_id)
    {
        return Err("该地址属于另一个 Host".into());
    }
    let host = {
        let mut store = state.store.lock().await;
        merge_host(&mut store, discovery, base, "manual")
    };
    state.save().await?;
    Ok(host)
}

#[tauri::command]
async fn discover_hosts(state: State<'_, BridgeState>) -> Result<Vec<HostRecord>, String> {
    let mut candidates = Vec::new();
    let socket = UdpSocket::bind((Ipv4Addr::UNSPECIFIED, 0))
        .await
        .map_err(|error| error.to_string())?;
    socket
        .set_broadcast(true)
        .map_err(|error| error.to_string())?;
    let request = serde_json::to_vec(&json!({ "type": "discover", "protocolVersion": PROTOCOL_VERSION, "nonce": Uuid::new_v4().to_string() })).map_err(|error| error.to_string())?;
    socket
        .send_to(&request, (Ipv4Addr::BROADCAST, DISCOVERY_PORT))
        .await
        .map_err(|error| error.to_string())?;
    let deadline = tokio::time::Instant::now() + Duration::from_millis(1500);
    let mut buffer = [0u8; 8192];
    while tokio::time::Instant::now() < deadline {
        let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
        match timeout(remaining, socket.recv_from(&mut buffer)).await {
            Ok(Ok((size, remote))) => {
                if let Ok(value) = serde_json::from_slice::<Value>(&buffer[..size]) {
                    if value.get("type").and_then(Value::as_str) == Some("discovered") {
                        if let Some(host_id) = value.get("hostId").and_then(Value::as_str) {
                            candidates.push((
                                host_id.to_owned(),
                                format!("http://{}:{}", remote.ip(), HTTP_PORT),
                                "lan",
                            ));
                        }
                    }
                }
            }
            _ => break,
        }
    }
    if let Ok(output) = std::process::Command::new("tailscale")
        .args(["status", "--json"])
        .output()
    {
        if output.status.success() {
            let value: Value = serde_json::from_slice(&output.stdout).unwrap_or(Value::Null);
            let mut ips = Vec::new();
            let mut self_ips = Vec::new();
            collect_self_ipv4s(&value, &mut self_ips);
            collect_ipv4s(&value, &mut ips);
            for ip in ips {
                if !self_ips.contains(&ip) {
                    candidates.push((
                        String::new(),
                        format!("http://{}:{}", ip, HTTP_PORT),
                        "tailscale",
                    ));
                }
            }
        }
    }
    let mut seen = std::collections::HashSet::new();
    for (expected_id, endpoint, source) in candidates {
        if let Ok((discovery, base)) = fetch_discovery(&endpoint).await {
            if (expected_id.is_empty() || expected_id == discovery.host_id)
                && seen.insert(discovery.host_id.clone())
            {
                let mut store = state.store.lock().await;
                merge_host(&mut store, discovery, base, source);
            }
        }
    }
    state.save().await?;
    Ok(state.store.lock().await.hosts.clone())
}

fn collect_ipv4s(value: &Value, output: &mut Vec<String>) {
    match value {
        Value::Object(map) => {
            for (key, child) in map {
                if key == "TailscaleIPs" {
                    if let Value::Array(values) = child {
                        for item in values {
                            if let Some(ip) = item.as_str() {
                                if ip.parse::<Ipv4Addr>().is_ok() {
                                    output.push(ip.to_owned());
                                }
                            }
                        }
                    }
                }
                collect_ipv4s(child, output);
            }
        }
        Value::Array(values) => {
            for child in values {
                collect_ipv4s(child, output);
            }
        }
        _ => {}
    }
}

fn collect_self_ipv4s(value: &Value, output: &mut Vec<String>) {
    if let Value::Object(map) = value {
        if let Some(self_value) = map.get("Self") {
            collect_ipv4s(self_value, output);
        }
        for child in map.values() {
            collect_self_ipv4s(child, output);
        }
    } else if let Value::Array(values) = value {
        for child in values {
            collect_self_ipv4s(child, output);
        }
    }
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
    if state.tasks.lock().await.contains_key(&host_id) {
        return Ok(());
    }
    let cloned = state.inner().clone();
    let handle = tokio::spawn(async move {
        connection_loop(cloned, host).await;
    });
    state.tasks.lock().await.insert(host_id, handle);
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

async fn connection_loop(state: BridgeState, host: HostRecord) {
    let mut backoff = 1u64;
    loop {
        let endpoints = if host.endpoints.is_empty() {
            vec![host.endpoint.clone()]
        } else {
            host.endpoints.iter().map(|item| item.url.clone()).collect()
        };
        let mut connected = false;
        let mut last_error = String::new();
        for endpoint in endpoints {
            match connect_once(&state, &host, &endpoint).await {
                Ok(()) => {
                    connected = true;
                    backoff = 1;
                    break;
                }
                Err(error) => {
                    last_error = error;
                }
            }
        }
        {
            let mut store = state.store.lock().await;
            if let Some(record) = store
                .hosts
                .iter_mut()
                .find(|record| record.host_id == host.host_id)
            {
                record.online = connected;
                record.last_error = if connected {
                    None
                } else {
                    Some(last_error.clone())
                };
                record.last_seen = Some(now());
            }
        }
        let _ = state.save().await;
        if !connected {
            let _ = state.app.emit(
                "bridge-error",
                json!({ "hostId": host.host_id, "error": last_error }),
            );
            backoff = (backoff * 2).min(30);
        }
        tokio::time::sleep(Duration::from_secs(backoff)).await;
    }
}

async fn connect_once(
    state: &BridgeState,
    host: &HostRecord,
    endpoint: &str,
) -> Result<(), String> {
    let client_id = state.store.lock().await.client_id.clone();
    let client_name = state.store.lock().await.client_name.clone();
    let url = websocket_endpoint(endpoint, &client_id)?;
    let (stream, _) = connect_async(&url)
        .await
        .map_err(|error| error.to_string())?;
    let (mut write, mut read) = stream.split();
    let (tx, mut rx) = mpsc::unbounded_channel::<Value>();
    state
        .channels
        .lock()
        .await
        .insert(host.host_id.clone(), tx.clone());
    tx.send(json!({ "type": "hello", "protocolVersion": PROTOCOL_VERSION, "expectedHostId": host.host_id, "clientId": client_id, "clientName": client_name, "platform": std::env::consts::OS, "appVersion": "0.1.0" })).map_err(|_| "connection channel closed".to_string())?;
    let mut heartbeat = interval(Duration::from_secs(5));
    loop {
        tokio::select! {
            Some(value) = rx.recv() => { write.send(Message::Text(value.to_string().into())).await.map_err(|error| error.to_string())?; }
            Some(result) = read.next() => {
                let message = result.map_err(|error| error.to_string())?;
                let close = message.is_close();
                if let Message::Text(text) = message { if let Ok(event) = serde_json::from_str::<Value>(&text) { handle_event(state, host, &tx, event).await?; } }
                if close { break; }
            }
            _ = heartbeat.tick() => {
                let presence = state.store.lock().await.presence.clone();
                tx.send(json!({ "type": "presence", "foreground": presence.foreground, "visible": presence.visible, "activeSessionId": presence.active_session_id, "updatedAt": presence.updated_at })).map_err(|_| "connection channel closed".to_string())?;
            }
            else => break,
        }
    }
    state.channels.lock().await.remove(&host.host_id);
    Ok(())
}

async fn handle_event(
    state: &BridgeState,
    host: &HostRecord,
    tx: &mpsc::UnboundedSender<Value>,
    event: Value,
) -> Result<(), String> {
    if let Some(event_id) = event.get("eventId") {
        let _ = tx.send(json!({ "type": "ack", "eventId": event_id }));
    }
    if event.get("type").and_then(Value::as_str) == Some("endpoints-updated") {
        if let Some(addresses) = event.get("lanAddresses").and_then(Value::as_array) {
            let mut store = state.store.lock().await;
            if let Some(record) = store
                .hosts
                .iter_mut()
                .find(|record| record.host_id == host.host_id)
            {
                for address in addresses.iter().filter_map(Value::as_str) {
                    let endpoint = format!(
                        "http://{}:{}",
                        address,
                        event
                            .get("tcpPort")
                            .and_then(Value::as_u64)
                            .unwrap_or(HTTP_PORT as u64)
                    );
                    if !record
                        .endpoints
                        .iter()
                        .any(|candidate| candidate.url == endpoint)
                    {
                        record.endpoints.push(Endpoint {
                            url: endpoint,
                            source: "lan".into(),
                            last_verified_at: Some(now()),
                        });
                    }
                }
                record
                    .endpoints
                    .sort_by_key(|candidate| endpoint_priority(&candidate.source));
                if let Some(preferred) = record.endpoints.first() {
                    record.endpoint = preferred.url.clone();
                }
            }
        }
        let _ = state.save().await;
    }
    let _ = state.app.emit("bridge-event", event.clone());
    let suppressed = {
        let store = state.store.lock().await;
        let presence = &store.presence;
        presence.foreground
            && presence.visible
            && presence.active_session_id.as_deref()
                == event.get("sessionId").and_then(Value::as_str)
    };
    if !suppressed
        && matches!(
            event.get("type").and_then(Value::as_str),
            Some("round-finished") | Some("needs-attention")
        )
    {
        let title = format!(
            "{} · {}",
            event
                .get("hostName")
                .and_then(Value::as_str)
                .unwrap_or(&host.host_name),
            event
                .get("sessionTitle")
                .and_then(Value::as_str)
                .unwrap_or("DSH")
        );
        let body = event
            .get("summary")
            .and_then(Value::as_str)
            .unwrap_or_else(|| {
                event
                    .get("type")
                    .and_then(Value::as_str)
                    .unwrap_or("DSH 事件")
            });
        let _ = state
            .app
            .notification()
            .builder()
            .title(title)
            .body(body)
            .extra(
                "hostId",
                event.get("hostId").cloned().unwrap_or(Value::Null),
            )
            .extra(
                "sessionId",
                event.get("sessionId").cloned().unwrap_or(Value::Null),
            )
            .auto_cancel()
            .show();
    }
    Ok(())
}

#[tauri::command]
async fn set_client_name(client_name: String, state: State<'_, BridgeState>) -> Result<(), String> {
    state.store.lock().await.client_name = client_name.trim().chars().take(128).collect();
    state.save().await
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_notification::init())
        .plugin(tauri_plugin_process::init())
        .setup(|app| {
            app.manage(BridgeState::new(app.handle().clone()));
            #[cfg(desktop)]
            app.handle()
                .plugin(tauri_plugin_updater::Builder::new().build())?;
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_client_id,
            list_hosts,
            set_active_host,
            set_presence,
            validate_and_save_host,
            discover_hosts,
            connect_host,
            disconnect_host,
            set_client_name
        ])
        .run(tauri::generate_context!())
        .expect("error while running DSH Client");
}
