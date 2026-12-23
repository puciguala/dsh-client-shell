// Optional live smoke: run with Electron after building the debug Rust core.
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const http = require('node:http');
const { tmpdir } = require('node:os');
const path = require('node:path');
const { app, session } = require('electron');
const { startCore } = require('./core.cjs');
const { getText, parseManifest } = require('./updater.cjs');

const profile = mkdtempSync(path.join(tmpdir(), 'dsh-updater-smoke-'));
app.setPath('userData', profile);

app.whenReady().then(async () => {
  const binary = path.join(__dirname, '../native/target/debug', process.platform === 'win32' ? 'dsh-shell-core.exe' : 'dsh-shell-core');
  const core = startCore(binary, [path.join(profile, 'state.json'), process.execPath], {
    onEvent() {}, pairingCookie: async () => null,
  });
  try {
    const url = 'https://github.com/puciguala/dsh-client-shell/releases/latest/download/electron-latest.json';
    const [manifest, signature] = await Promise.all([getText(url, 65_536), getText(`${url}.sig`, 4_096)]);
    assert.equal(await core.call('verify_update_manifest', { manifest, signature }), true);
    await assert.rejects(core.call('verify_update_manifest', { manifest: `${manifest} `, signature }), /签名验证失败/);
    const { version } = JSON.parse(manifest);
    const platform = `${process.platform}-${process.arch}`;
    assert.equal(parseManifest(manifest, version, platform), null);
    assert.equal(parseManifest(manifest, '0.0.0', platform).version, version);
    console.log(`Live signed release ${version}: HTTPS downloads, signature and version checks passed.`);

    let hits = 0;
    const server = http.createServer((_request, response) => { hits++; response.end('unexpected HTTP'); });
    await new Promise((resolve, reject) => server.listen(0, '127.0.0.1', resolve).once('error', reject));
    const updates = session.fromPartition('dsh-updates');
    try {
      updates.protocol.handle('https', () => Response.redirect(`http://127.0.0.1:${server.address().port}/`));
      await assert.rejects(getText('https://fixture.invalid/update.json', 4096));
      assert.equal(hits, 0);
      console.log('HTTPS to HTTP redirect refused before reaching the HTTP endpoint.');
    } finally {
      updates.protocol.unhandle('https');
      server.close();
    }
  } finally { core.close(); }
}).then(() => app.exit(0), (error) => {
  console.error(error);
  app.exit(1);
});

app.on('quit', () => rmSync(profile, { recursive: true, force: true }));
