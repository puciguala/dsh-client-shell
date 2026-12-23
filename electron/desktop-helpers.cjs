const { createPublicKey, verify } = require('node:crypto');
// Electron's BoringSSL build lacks BLAKE2b (Node CLI's OpenSSL has it).
const { blake2b } = require('@noble/hashes/blake2.js');
const { readFileSync } = require('node:fs');
const fs = require('node:fs/promises');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const path = require('node:path');

const NAME = 'DSH Client';
const PUBLIC_KEY = path.join(__dirname, '../assets/update-public-key.txt');
const run = promisify(execFile);

function decodeBase64(value, length) {
  if (typeof value !== 'string') throw new Error('无效的 Base64');
  const bytes = Buffer.from(value, 'base64');
  // Buffer's decoder accepts garbage, URL-safe input and missing padding.
  if (!bytes.length || bytes.toString('base64') !== value || (length !== undefined && bytes.length !== length)) {
    throw new Error('无效的 Base64');
  }
  return bytes;
}

function decodeWrapper(value, count) {
  if (typeof value !== 'string') throw new Error('无效的 Minisign 格式');
  const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(decodeBase64(value.trim())).split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  if (lines.length !== count || !lines[0].startsWith('untrusted comment: ') || lines.some((line) => line.includes('\r'))) {
    throw new Error('无效的 Minisign 格式');
  }
  return lines;
}

// Testable verifier with an explicit fixture key; the production entry point always pins the release key.
function verifyManifest(manifest, signature, publicKey) {
  let publicBytes, key, signatureBytes, global, comment;
  try {
    publicBytes = decodeBase64(decodeWrapper(publicKey, 2)[1], 42);
    if (!['Ed', 'ED'].includes(publicBytes.subarray(0, 2).toString('latin1'))) throw new Error();
    // RFC 8410 DER SubjectPublicKeyInfo prefix for a raw 32-byte Ed25519 public key.
    key = createPublicKey({ key: Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), publicBytes.subarray(10)]), format: 'der', type: 'spki' });
  } catch { throw new Error('无效的更新公钥'); }
  try {
    const lines = decodeWrapper(signature, 4);
    signatureBytes = decodeBase64(lines[1], 74);
    if (!['Ed', 'ED'].includes(signatureBytes.subarray(0, 2).toString('latin1')) || !lines[2].startsWith('trusted comment: ')) throw new Error();
    global = decodeBase64(lines[3], 64);
    comment = lines[2].slice('trusted comment: '.length);
    if (typeof manifest !== 'string' && !Buffer.isBuffer(manifest)) throw new Error();
  } catch { throw new Error('无效的更新签名'); }

  const raw = signatureBytes.subarray(10);
  const bytes = Buffer.from(manifest);
  const data = signatureBytes.subarray(0, 2).equals(Buffer.from('ED')) ? blake2b(bytes) : bytes;
  if (!signatureBytes.subarray(2, 10).equals(publicBytes.subarray(2, 10)) ||
      !verify(null, data, key, raw) || !verify(null, Buffer.concat([raw, Buffer.from(comment)]), key, global)) {
    throw new Error('更新签名验证失败');
  }
  return true;
}

function verifyUpdateManifest(manifest, signature) {
  return verifyManifest(manifest, signature, readFileSync(PUBLIC_KEY, 'utf8'));
}

async function readOptional(file) {
  try { return await fs.readFile(file, 'utf8'); }
  catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}

async function replaceFile(file, contents) {
  if (await readOptional(file) === contents) return;
  await fs.mkdir(path.dirname(file), { recursive: true });
  const stage = await fs.mkdtemp(path.join(path.dirname(file), '.dsh-'));
  try {
    const temp = path.join(stage, 'autostart');
    await fs.writeFile(temp, contents, { mode: 0o600 });
    await fs.rename(temp, file);
  } finally { await fs.rm(stage, { recursive: true, force: true }); }
}

const escapeXml = (value) => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

async function macAutoStart(app, enabled) {
  const file = path.join(app.getPath('home'), 'Library', 'LaunchAgents', `${NAME}.plist`);
  const legacy = await readOptional(file);
  let settings = app.getLoginItemSettings();
  // Keep a migrated LaunchAgent in its original location. Converting it to an
  // SMAppService silently can require a fresh OS approval, losing login launch.
  if (enabled !== false && legacy !== null && !settings.openAtLogin) {
    const executable = escapeXml(app.getPath('exe'));
    if (!legacy.includes(`<string>${executable}</string>`)) {
      await replaceFile(file, `<?xml version="1.0" encoding="UTF-8"?>\n<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">\n<plist version="1.0"><dict><key>Label</key><string>${NAME}</string><key>ProgramArguments</key><array><string>${executable}</string></array><key>RunAtLoad</key><true/></dict></plist>\n`);
    }
    return true;
  }
  if (enabled !== undefined && (settings.openAtLogin !== enabled || (!enabled && settings.status === 'requires-approval'))) {
    app.setLoginItemSettings({ openAtLogin: enabled });
    settings = app.getLoginItemSettings();
    if (settings.openAtLogin !== enabled || (!enabled && settings.status === 'requires-approval')) {
      throw new Error('请在 macOS 系统设置的登录项中确认 DSH Client 开机自启设置');
    }
  }
  if (legacy !== null) await fs.rm(file, { force: true }); // no duplicate launch with native registration
  return settings.openAtLogin;
}

function desktopEntry(executable) {
  // XDG string escapes are processed before Exec quoting: both layers matter.
  const escaped = executable.replace(/[\\"`$\n\t\r%]/g, (char) => ({ '\\': '\\\\\\\\', '"': '\\\\"', '`': '\\\\`', '$': '\\\\$', '\n': '\\n', '\t': '\\t', '\r': '\\r', '%': '%%' })[char]);
  return `[Desktop Entry]\nType=Application\nVersion=1.0\nName=${NAME}\nExec="${escaped}"\nStartupNotify=false\nTerminal=false\n`;
}

async function linuxAutoStart(app, enabled, env) {
  const home = app.getPath('home');
  const old = path.join(home, '.config', 'autostart', `${NAME}.desktop`);
  const file = path.join(path.isAbsolute(env.XDG_CONFIG_HOME || '') ? env.XDG_CONFIG_HOME : path.join(home, '.config'), 'autostart', `${NAME}.desktop`);
  const current = await readOptional(file);
  const existing = current ?? (old === file ? null : await readOptional(old));
  const active = existing !== null && !/^\s*(Hidden\s*=\s*true|X-GNOME-Autostart-enabled\s*=\s*false)\s*$/im.test(existing);
  if (enabled === undefined && !active) return false;
  if (enabled === false) {
    await fs.rm(file, { force: true });
    if (old !== file) await fs.rm(old, { force: true });
    return false;
  }
  const executable = env.APPIMAGE || app.getPath('exe');
  if (!path.isAbsolute(executable)) throw new Error('未配置 DSH Client 的启动路径');
  const contents = desktopEntry(executable);
  const command = contents.split('\n').find((line) => line.startsWith('Exec='));
  const existingCommand = current?.split(/\r?\n/).find((line) => line.startsWith('Exec='))?.trimEnd();
  const plain = !/[\s"'\\><~|&;$*?#()`%]/.test(executable) && `Exec=${executable}`;
  if (enabled === true || (existingCommand !== command && existingCommand !== plain)) await replaceFile(file, contents);
  if (old !== file) await fs.rm(old, { force: true });
  return true;
}

// Electron's Windows setter only writes HKCU; its getter looks up the current
// executable, which would miss older installations or a per-machine Run value.
// Use the built-in Windows registry API via PowerShell for those exact keys.
const REGISTRY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$run = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Run'
$approved = 'SOFTWARE\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$name = 'DSH Client'
if ($env:DSH_AUTOSTART_MACHINE) {
  $root = [Microsoft.Win32.Registry]::LocalMachine
  if ($env:DSH_AUTOSTART_MACHINE -eq 'disable') {
    $key = $root.OpenSubKey($run, $true)
    if ($null -ne $key) { $key.DeleteValue($name, $false); $key.Close() }
  } else {
    $key = $root.CreateSubKey($run)
    $key.SetValue($name, $env:DSH_AUTOSTART_PATH, [Microsoft.Win32.RegistryValueKind]::String)
    $key.Close()
    $key = $root.OpenSubKey($approved, $true)
    if ($null -ne $key) { $key.SetValue($name, [byte[]](2,0,0,0,0,0,0,0,0,0,0,0)); $key.Close() }
  }
}
$result = @()
foreach ($scope in @('LocalMachine', 'CurrentUser')) {
  $root = if ($scope -eq 'LocalMachine') { [Microsoft.Win32.Registry]::LocalMachine } else { [Microsoft.Win32.Registry]::CurrentUser }
  $key = $root.OpenSubKey($run)
  $command = if ($null -ne $key) { $key.GetValue($name); $key.Close() }
  $key = $root.OpenSubKey($approved)
  $approval = if ($null -ne $key) { $key.GetValue($name); $key.Close() }
  $result += @{ scope = $scope; command = $command; approval = @($approval) }
}
ConvertTo-Json -InputObject $result -Compress -Depth 4
`;

async function windowsRegistry(action, executable) {
  const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  const { stdout } = await run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(REGISTRY_SCRIPT, 'utf16le').toString('base64')], {
    env: { ...process.env, DSH_AUTOSTART_MACHINE: action || '', DSH_AUTOSTART_PATH: `"${executable}"` }, windowsHide: true, timeout: 10_000,
  });
  return JSON.parse(stdout);
}

function windowsEnabled(entry) {
  const approval = entry.approval || [];
  return typeof entry.command === 'string' && !!entry.command && !(approval[0] & 1) &&
    (approval.length < 8 || approval.slice(-8).every((byte) => byte === 0));
}

async function windowsAutoStart(app, enabled, registry) {
  const executable = app.getPath('exe');
  const entries = await registry(undefined, executable);
  const [machine, user] = entries;
  const samePath = (entry) => typeof entry.command === 'string' && entry.command.replace(/^"(.*)"$/, '$1').toLowerCase() === executable.toLowerCase();
  const setUser = (openAtLogin) => app.setLoginItemSettings({ name: NAME, path: executable, args: [], openAtLogin, enabled: true });
  const active = entries.some(windowsEnabled);
  if (enabled === undefined && !active) return false;
  const target = enabled ?? active;
  let changed = false;
  if (target) {
    if (windowsEnabled(machine) && !samePath(machine)) {
      await registry('enable', executable);
      changed = true;
    }
    if ((windowsEnabled(user) && !samePath(user)) || !active) { setUser(true); changed = true; }
  } else {
    if (windowsEnabled(machine)) { await registry('disable', executable); changed = true; }
    if (user.command) { setUser(false); changed = true; }
  }
  if (!changed) return target;
  const confirmed = await registry(undefined, executable);
  if ((target ? confirmed.some((entry) => windowsEnabled(entry) && samePath(entry)) : !confirmed.some(windowsEnabled)) !== true) {
    throw new Error('无法确认 Windows 开机自启设置');
  }
  return target;
}

const devSettings = new WeakMap();
async function updateAutoStart(app, enabled, { platform = process.platform, env = process.env, registry = windowsRegistry } = {}) {
  // An unpackaged `electron .` is not a login target; isolate dev/smoke settings
  // rather than reading or mutating the installed client's OS registration.
  if (!app.isPackaged) {
    if (enabled !== undefined) devSettings.set(app, enabled);
    return devSettings.get(app) ?? false;
  }
  try {
    if (platform === 'darwin') return await macAutoStart(app, enabled);
    if (platform === 'linux') return await linuxAutoStart(app, enabled, env);
    if (platform === 'win32') return await windowsAutoStart(app, enabled, registry);
    throw new Error('当前系统不支持开机自启');
  } catch (error) {
    throw new Error(`${enabled === undefined ? '无法读取' : '无法更改'}开机自启设置：${error.message}`);
  }
}

const autoStartQueue = new WeakMap();
async function autoStart(app, enabled, options) {
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new Error('客户端设置无效');
  // The former native launcher used a mutex: keep asynchronous legacy path
  // migration and explicit settings writes ordered, even with concurrent IPC.
  const next = (autoStartQueue.get(app) ?? Promise.resolve()).then(() => updateAutoStart(app, enabled, options));
  autoStartQueue.set(app, next.catch(() => {}));
  return next;
}

module.exports = { verifyUpdateManifest, verifyManifest, autoStart };
