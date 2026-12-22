use std::{
    collections::HashMap,
    path::PathBuf,
    sync::{mpsc, Arc, Mutex},
    time::Duration,
};

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::{runtime::Handle, sync::oneshot, time::timeout};
use uuid::Uuid;

use crate::core::{self, BridgeEvent, CoreState, Persisted, Preferences, Target};
#[cfg(not(target_os = "android"))]
use crate::desktop::Desktop;
#[cfg(not(target_os = "android"))]
use std::path::Path;

pub(crate) const MAX_MESSAGE_BYTES: usize = 1024 * 1024;
pub(crate) type Output = mpsc::Receiver<Option<String>>;

#[derive(Clone)]
struct Sender(mpsc::Sender<Option<String>>);

impl Sender {
    fn send(&self, value: Value) -> bool {
        self.0.send(Some(value.to_string())).is_ok()
    }

    fn event(&self, name: &str, payload: Value) {
        self.send(json!({"event":name,"payload":payload}));
    }
}

type Pending = Mutex<HashMap<Uuid, oneshot::Sender<Option<String>>>>;

#[derive(Clone)]
struct Cookies {
    pending: Arc<Pending>,
    output: Sender,
}

struct CookieRequest<'a>(&'a Pending, Uuid);

impl Drop for CookieRequest<'_> {
    fn drop(&mut self) {
        self.0.lock().unwrap().remove(&self.1);
    }
}

impl Cookies {
    async fn lookup(&self, host_id: &str, endpoint: &str, name: &str) -> Option<String> {
        let id = Uuid::new_v4();
        let (tx, rx) = oneshot::channel();
        self.pending.lock().unwrap().insert(id, tx);
        let _request = CookieRequest(&self.pending, id);
        if !self
            .output
            .send(json!({"requestId":id,"method":"pairing_cookie",
            "args":{"hostId":host_id,"endpoint":endpoint,"cookieName":name}}))
        {
            return None;
        }
        timeout(Duration::from_secs(2), rx).await.ok()?.ok()?
    }

    fn answer(&self, id: Uuid, value: Value) {
        if let Some(tx) = self.pending.lock().unwrap().remove(&id) {
            let raw = value
                .as_str()
                .filter(|v| v.len() <= 4096)
                .map(str::to_owned);
            let _ = tx.send(raw);
        }
    }
}

#[derive(Clone)]
pub(crate) struct Service {
    core: CoreState,
    output: Sender,
    cookies: Cookies,
    #[cfg(not(target_os = "android"))]
    desktop: Arc<Desktop>,
}

impl Service {
    pub(crate) fn open(
        path: PathBuf,
        #[cfg(not(target_os = "android"))] app_path: Option<&Path>,
    ) -> Result<(Self, Output), String> {
        if !path.is_absolute() {
            return Err("连接管理数据路径必须为绝对路径".into());
        }
        let store = core::load_store(&path)?;
        let (tx, rx) = mpsc::channel();
        let output = Sender(tx);
        let cookies = Cookies {
            pending: Default::default(),
            output: output.clone(),
        };
        let notifier = output.clone();
        let lookup = cookies.clone();
        let core = CoreState::new(
            path,
            store,
            move |event| match event {
                BridgeEvent::Manager(name, payload) => notifier.event(name, payload),
                BridgeEvent::Notification(host, event) => {
                    notifier.event("notification", json!({"host":host,"event":event}))
                }
            },
            move |host_id, endpoint, name| {
                let lookup = lookup.clone();
                Box::pin(async move { lookup.lookup(host_id, endpoint, name).await })
            },
        );
        Ok((
            Self {
                core,
                output,
                cookies,
                #[cfg(not(target_os = "android"))]
                desktop: Arc::new(Desktop::new(app_path)),
            },
            rx,
        ))
    }

    #[cfg(target_os = "android")]
    pub(crate) fn close(&self) {
        let _ = self.output.0.send(None);
    }

    pub(crate) fn accept(&self, runtime: &Handle, line: &str) -> Result<(), String> {
        if line.len() > MAX_MESSAGE_BYTES {
            return Err("核心消息过大".into());
        }
        let msg: Value = serde_json::from_str(line).map_err(|_| "无效的核心消息".to_string())?;
        if let Some(id) = msg.get("requestId") {
            let id = id
                .as_str()
                .and_then(|id| Uuid::parse_str(id).ok())
                .ok_or_else(|| "无效的 Cookie 请求标识".to_string())?;
            self.cookies
                .answer(id, msg.get("result").cloned().unwrap_or_default());
            return Ok(());
        }
        let id = msg
            .get("id")
            .filter(|id| id.is_u64() || id.is_string())
            .ok_or_else(|| "核心请求缺少标识".to_string())?
            .clone();
        let Some(method) = msg.get("method").and_then(Value::as_str).map(str::to_owned) else {
            self.output
                .send(json!({"id":id,"error":"核心请求缺少方法"}));
            return Ok(());
        };
        let args = msg.get("args").cloned().unwrap_or_default();
        let service = self.clone();
        runtime.spawn(async move {
            let response = match service.call(&method, args).await {
                Ok(result) => json!({"id":id,"result":result}),
                Err(error) => json!({"id":id,"error":error}),
            };
            service.output.send(response);
        });
        Ok(())
    }

    async fn call(&self, method: &str, args: Value) -> Result<Value, String> {
        let state = &self.core;
        match method {
            "get_client_identity" => core::get_client_identity(state).await,
            "list_hosts" => encode(core::list_hosts(state).await?),
            "discover_hosts" => encode(core::discover_hosts(state).await?.0),
            "validate_and_save_host" => {
                let data: ValidateArgs = decode(args)?;
                encode(
                    core::validate_and_save_host(
                        data.expected_host_id,
                        data.endpoint,
                        data.display_name,
                        state,
                    )
                    .await?,
                )
            }
            "save_discovered_host" => {
                let data: SaveHostArgs = decode(args)?;
                encode(core::save_discovered_host(data.host_id, data.display_name, state).await?)
            }
            "rename_host" => {
                let data: RenameHostArgs = decode(args)?;
                encode(core::rename_host(data.host_id, data.display_name, state).await?)
            }
            "forget_host" => encode(core::forget_host(host_id(args)?, state).await?),
            "connect_host" => encode(core::connect_host(host_id(args)?, state).await?),
            "disconnect_host" => encode(core::disconnect_host(host_id(args)?, state).await?),
            "set_client_name" => {
                let data: NameArgs = decode(args)?;
                encode(core::set_client_name(data.client_name, state).await?)
            }
            "resolve_workspace" => {
                let data: WorkspaceArgs = decode(args)?;
                let current = data
                    .current_url
                    .as_deref()
                    .and_then(|url| url::Url::parse(url).ok());
                let workspace = core::resolve(state, &data.target, current).await?;
                Ok(
                    json!({"url":workspace.url.as_str(),"clientId":workspace.client_id,"hostName":workspace.host_name}),
                )
            }
            "remember_opened_host" => encode(state.remember_opened_host(&host_id(args)?).await?),
            "get_preferences" => Ok(preferences_view(&*state.store.lock().await)),
            "save_preferences" => {
                let data: PreferencesArgs = decode(args)?;
                let mut store = state.store.lock().await;
                let mut next = store.clone();
                next.client_name = core::client_name(&data.client_name, &store.client_id);
                next.preferences = Preferences {
                    close_to_tray: data.close_to_tray,
                    auto_check_updates: data.auto_check_updates,
                    reopen_last_host: data.reopen_last_host,
                };
                core::write_store(&state.path, &next)?;
                let changed = store.client_name != next.client_name;
                *store = next;
                if changed {
                    core::broadcast_client_name(state, &store.client_name).await;
                }
                Ok(preferences_view(&store))
            }
            #[cfg(not(target_os = "android"))]
            "auto_start_enabled" => encode(self.desktop.auto_start(None)?),
            #[cfg(not(target_os = "android"))]
            "set_auto_start" => {
                let data: AutoStartArgs = decode(args)?;
                encode(self.desktop.auto_start(Some(data.enabled))?)
            }
            #[cfg(not(target_os = "android"))]
            "verify_update_manifest" => {
                let data: ManifestArgs = decode(args)?;
                crate::desktop::verify_update_manifest(data.manifest.as_bytes(), &data.signature)?;
                Ok(Value::Bool(true))
            }
            _ => Err("未知的核心方法".into()),
        }
    }
}

fn encode(value: impl Serialize) -> Result<Value, String> {
    serde_json::to_value(value).map_err(|e| e.to_string())
}

fn decode<T: DeserializeOwned>(args: Value) -> Result<T, String> {
    serde_json::from_value(args).map_err(|_| "核心请求参数无效".to_string())
}

fn preferences_view(store: &Persisted) -> Value {
    json!({"clientId":store.client_id,"clientName":store.client_name,
        "closeToTray":store.preferences.close_to_tray,"autoCheckUpdates":store.preferences.auto_check_updates,
        "reopenLastHost":store.preferences.reopen_last_host,"lastHostId":store.last_host_id})
}

fn host_id(args: Value) -> Result<String, String> {
    decode::<HostArgs>(args).map(|data| data.host_id)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValidateArgs {
    endpoint: String,
    expected_host_id: Option<String>,
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SaveHostArgs {
    host_id: String,
    display_name: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RenameHostArgs {
    host_id: String,
    display_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostArgs {
    host_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct NameArgs {
    client_name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceArgs {
    #[serde(flatten)]
    target: Target,
    current_url: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PreferencesArgs {
    client_name: String,
    close_to_tray: bool,
    auto_check_updates: bool,
    reopen_last_host: bool,
}

#[cfg(not(target_os = "android"))]
#[derive(Deserialize)]
struct AutoStartArgs {
    enabled: bool,
}

#[cfg(not(target_os = "android"))]
#[derive(Deserialize)]
struct ManifestArgs {
    manifest: String,
    signature: String,
}

#[cfg(test)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn pairing_cookie_replies_only_resolve_the_matching_callback() {
    let (tx, rx) = mpsc::channel();
    let cookies = Cookies {
        pending: Default::default(),
        output: Sender(tx),
    };
    let lookup = cookies.clone();
    let pending = tokio::spawn(async move {
        lookup
            .lookup("host", "http://192.168.0.2:3081", "dsh-auth-test")
            .await
    });
    let message: Value =
        serde_json::from_str(&rx.recv_timeout(Duration::from_secs(1)).unwrap().unwrap()).unwrap();
    assert_eq!(message["method"], "pairing_cookie");
    assert_eq!(message["args"]["cookieName"], "dsh-auth-test");
    let id = message["requestId"].as_str().unwrap().parse().unwrap();
    cookies.answer(Uuid::new_v4(), json!("not this request"));
    cookies.answer(id, json!("fixture.token"));
    assert_eq!(pending.await.unwrap().as_deref(), Some("fixture.token"));
    assert!(cookies.pending.lock().unwrap().is_empty());
}
