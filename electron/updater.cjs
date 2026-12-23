const { createHash } = require('node:crypto');
const fs = require('node:fs/promises');
const { createWriteStream } = require('node:fs');
const { execFile, spawn } = require('node:child_process');
const path = require('node:path');
const { pipeline } = require('node:stream/promises');
const { promisify } = require('node:util');

const RELEASES = 'https://github.com/puciguala/dsh-client-shell/releases';
const MANIFEST = 'electron-latest.json';
const MAX_ARTIFACT = 512 * 1024 * 1024;
const SUPPORTED = new Set(['darwin-arm64', 'darwin-x64', 'win32-x64']);
const run = promisify(execFile);

function versionTuple(value) {
  if (typeof value !== 'string' || !/^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(value)) throw new Error('更新版本号无效');
  return value.split('.').map(Number);
}

function parseManifest(data, current, platform) {
  const { version, platforms } = JSON.parse(data);
  const offered = versionTuple(version);
  const installed = versionTuple(current);
  const difference = offered.findIndex((n, i) => n !== installed[i]);
  if (difference === -1 || offered[difference] < installed[difference]) return null;
  if (!SUPPORTED.has(platform)) throw new Error('此平台没有签名更新包');
  const file = platform === 'win32-x64' ? `DSH-Client-${version}-win-x64.exe` : `DSH-Client-${version}-mac-${platform.slice(7)}.zip`;
  const entry = platforms?.[platform];
  if (entry?.url !== `${RELEASES}/download/v${version}/${file}` || !/^[\da-f]{128}$/.test(entry?.sha512)) throw new Error('更新清单缺少有效的安装包');
  return { version, file, url: entry.url, sha512: entry.sha512 };
}

async function openRelease(url, signal) {
  if (URL.parse(url)?.protocol !== 'https:') throw new Error('更新地址必须使用 HTTPS');
  const updates = require('electron').session.fromPartition('dsh-updates');
  // Chromium's fetch response may not expose its final URL. Check every request,
  // including redirects, before sending it in an isolated update-only session.
  updates.webRequest.onBeforeRequest((details, reply) => {
    reply({ cancel: URL.parse(details.url)?.protocol !== 'https:' });
  });
  const response = await updates.fetch(url, { signal, credentials: 'omit' });
  if (!response.ok || !response.body) throw new Error(`读取更新失败（HTTP ${response.status}）`);
  return response;
}

async function getText(url, limit) {
  const response = await openRelease(url, AbortSignal.timeout(15_000));
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) throw new Error('更新清单超过大小限制');
      chunks.push(value);
    }
  } finally { await reader.cancel(); }
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
}

async function download(update, destination, progress) {
  const response = await openRelease(update.url, AbortSignal.timeout(15 * 60_000));
  const hash = createHash('sha512');
  const total = Number(response.headers.get('content-length')) || 0;
  let received = 0;
  let lastUpdate = 0;
  if (total > MAX_ARTIFACT) throw new Error('更新包超过大小限制');
  progress(`开始下载更新（${total} bytes）`);
  await pipeline(response.body, async function* (chunks) {
    for await (const chunk of chunks) {
      received += chunk.byteLength;
      if (received > MAX_ARTIFACT) throw new Error('更新包超过大小限制');
      hash.update(chunk);
      if (Date.now() - lastUpdate >= 150) {
        lastUpdate = Date.now();
        progress(`更新下载中：${received} bytes`);
      }
      yield chunk;
    }
  }, createWriteStream(destination, { flags: 'wx', mode: 0o700 }));
  if (hash.digest('hex') !== update.sha512) throw new Error('更新包完整性校验失败');
  progress('更新下载完成，准备重启…');
}

async function installMac(app, zip) {
  const match = /\/Contents\/MacOS\/[^/]+$/.exec(process.execPath);
  if (!match) throw new Error('无法定位当前 DSH Client.app');
  const installed = process.execPath.slice(0, match.index);
  if (path.basename(installed) !== 'DSH Client.app' || (await fs.lstat(installed)).isSymbolicLink()) throw new Error('当前应用位置不支持自动替换');
  const location = path.dirname(installed);
  if (location.startsWith('/Volumes/') || location.includes('/AppTranslocation/')) throw new Error('请先把 DSH Client.app 拖到应用程序目录');
  const stage = await fs.mkdtemp(path.join(location, '.dsh-client-update-'));
  const contents = path.join(stage, 'extracted');
  const incoming = path.join(contents, 'DSH Client.app');
  const backup = path.join(stage, 'previous.app');
  let preserveStage = false;
  try {
    await run('/usr/bin/ditto', ['-x', '-k', zip, contents]);
    const executable = path.join(incoming, 'Contents', 'MacOS', path.basename(process.execPath));
    if ((await fs.lstat(incoming)).isSymbolicLink() || !(await fs.stat(executable)).isFile()) throw new Error('更新包缺少可运行的 DSH Client');
    await fs.rename(installed, backup);
    try { await fs.rename(incoming, installed); }
    catch (error) {
      try { await fs.rename(backup, installed); }
      catch (rollback) {
        preserveStage = true;
        throw new Error(`${error.message}；恢复安装失败，旧应用保存在 ${backup}：${rollback.message}`);
      }
      throw error;
    }
    app.relaunch();
  } finally {
    if (!preserveStage) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
  }
}

async function installWindows(executable) {
  const installer = spawn(executable, ['--updated', '/S', '--force-run'], { detached: true, stdio: 'ignore', windowsHide: true });
  await new Promise((resolve, reject) => { installer.once('spawn', resolve); installer.once('error', reject); });
  installer.unref();
}

function createUpdater({ app, core }) {
  const platform = `${process.platform}-${process.arch}`;
  const enabled = app.isPackaged && SUPPORTED.has(platform) && require('node:fs').existsSync(path.join(process.resourcesPath, 'electron-update-enabled.json'));
  let offer = null;
  let installing = false;
  return {
    enabled,
    async check() {
      if (!enabled) return null;
      if (installing) throw new Error('正在安装更新');
      offer = null;
      const url = `${RELEASES}/latest/download/${MANIFEST}`;
      const [manifest, signature] = await Promise.all([getText(url, 65_536), getText(`${url}.sig`, 4_096)]);
      if (await core('verify_update_manifest', { manifest, signature }) !== true) throw new Error('更新清单签名验证失败');
      offer = parseManifest(manifest, app.getVersion(), platform);
      return offer && { version: offer.version };
    },
    async install(progress) {
      if (!enabled || !offer || installing) throw new Error('请先检查更新');
      const update = offer;
      installing = true;
      let stage, retainInstaller = false;
      try {
        stage = await fs.mkdtemp(path.join(app.getPath('temp'), 'dsh-client-download-'));
        const file = path.join(stage, update.file);
        await download(update, file, progress);
        if (process.platform === 'darwin') await installMac(app, file);
        else {
          await installWindows(file);
          // The launched NSIS process still needs its executable after this process exits.
          retainInstaller = true;
        }
        app.quit();
      } finally {
        installing = false;
        if (stage && !retainInstaller) await fs.rm(stage, { recursive: true, force: true }).catch(() => {});
      }
    },
  };
}

module.exports = { createUpdater, getText, parseManifest };
