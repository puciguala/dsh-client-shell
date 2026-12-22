use std::{
    io::{self, BufRead, Read, Write},
    path::{Path, PathBuf},
    sync::Mutex,
    thread,
};

use auto_launch::{AutoLaunch, AutoLaunchBuilder};
use base64::{engine::general_purpose::STANDARD, Engine};
use minisign_verify::{PublicKey, Signature};

use crate::protocol::{Service, MAX_MESSAGE_BYTES};

pub(crate) struct Desktop {
    launcher: Mutex<Result<AutoLaunch, String>>,
}

impl Desktop {
    pub(crate) fn new(app_path: Option<&Path>) -> Self {
        let launcher = app_path
            .filter(|path| path.is_absolute())
            .and_then(Path::to_str)
            .ok_or_else(|| "未配置 DSH Client 的启动路径".to_string())
            .and_then(|path| {
                AutoLaunchBuilder::new()
                    .set_app_name("DSH Client")
                    .set_app_path(path)
                    .build()
                    .map_err(|e| e.to_string())
            });
        Self {
            launcher: Mutex::new(launcher),
        }
    }

    pub(crate) fn auto_start(&self, enabled: Option<bool>) -> Result<bool, String> {
        let launcher = self.launcher.lock().unwrap();
        let launcher = launcher.as_ref().map_err(Clone::clone)?;
        let Some(enabled) = enabled else {
            return launcher
                .is_enabled()
                .map_err(|e| format!("无法读取开机自启设置：{e}"));
        };
        if enabled {
            launcher.enable()
        } else {
            launcher.disable()
        }
        .map_err(|e| format!("无法更改开机自启设置：{e}"))?;
        Ok(enabled)
    }
}

fn decode_wrapper(input: &str) -> Option<String> {
    String::from_utf8(STANDARD.decode(input.trim()).ok()?).ok()
}

pub(crate) fn verify_update_manifest(manifest: &[u8], signature: &str) -> Result<(), String> {
    verify_manifest(
        manifest,
        signature,
        include_str!("../update-public-key.txt"),
    )
}

fn verify_manifest(manifest: &[u8], signature: &str, public_key: &str) -> Result<(), String> {
    let public = decode_wrapper(public_key)
        .and_then(|key| PublicKey::decode(&key).ok())
        .ok_or_else(|| "无效的更新公钥".to_string())?;
    let signature = decode_wrapper(signature)
        .and_then(|signature| Signature::decode(&signature).ok())
        .ok_or_else(|| "无效的更新签名".to_string())?;
    public
        .verify(manifest, &signature, true)
        .map_err(|_| "更新签名验证失败".into())
}

#[cfg(test)]
#[test]
fn minisign_uses_wrapped_keys_and_verifies_exact_bytes() {
    // Published minisign-verify prehashed fixture, wrapped as Tauri release signatures are.
    let key = STANDARD.encode("untrusted comment: minisign public key\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n");
    let signature = STANDARD.encode(concat!(
        "untrusted comment: signature from minisign secret key\n",
        "RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/",
        "z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=\n",
        "trusted comment: timestamp:1556193335\tfile:test\n",
        "y/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==\n",
    ));
    assert!(verify_manifest(b"test", &signature, &key).is_ok());
    assert!(verify_manifest(b"test\n", &signature, &key).is_err());
    assert!(verify_update_manifest(b"test", &signature).is_err());
}

pub fn serve_stdio(path: PathBuf, app_path: Option<PathBuf>) -> Result<(), String> {
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()
        .map_err(|e| e.to_string())?;
    let (service, output) = Service::open(path, app_path.as_deref())?;
    let writer = thread::spawn(move || -> io::Result<()> {
        let mut stdout = io::stdout().lock();
        while let Ok(Some(line)) = output.recv() {
            writeln!(stdout, "{line}")?;
            stdout.flush()?;
        }
        Ok(())
    });
    let result = read_lines(io::stdin().lock(), &service, runtime.handle());
    drop(runtime);
    drop(service);
    let written = writer
        .join()
        .map_err(|_| "无法发送核心回复".to_string())?
        .map_err(|e| e.to_string());
    result.and(written)
}

fn read_lines(
    mut stdin: impl BufRead,
    service: &Service,
    runtime: &tokio::runtime::Handle,
) -> Result<(), String> {
    let mut line = Vec::new();
    loop {
        line.clear();
        let size = stdin
            .by_ref()
            .take(MAX_MESSAGE_BYTES as u64 + 2)
            .read_until(b'\n', &mut line)
            .map_err(|e| e.to_string())?;
        if size == 0 {
            return Ok(());
        }
        if size > MAX_MESSAGE_BYTES + 1 {
            return Err("核心消息过大".into());
        }
        let line = std::str::from_utf8(&line).map_err(|_| "无效的 UTF-8 核心消息".to_string())?;
        if let Err(error) = service.accept(runtime, line.trim_end_matches(['\r', '\n'])) {
            eprintln!("{error}");
        }
    }
}
