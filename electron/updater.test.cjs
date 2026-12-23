const assert = require('node:assert/strict');
const { test } = require('node:test');
const { getText, parseManifest } = require('./updater.cjs');

test('release requests reject non-HTTPS URLs before networking', async () => {
  for (const url of ['http://github.com/', 'file:///tmp/update.json', '']) {
    await assert.rejects(getText(url, 4096), /必须使用 HTTPS/);
  }
});

test('update installer is bound to version, platform and official repository', () => {
  const entry = {
    url: 'https://github.com/puciguala/dsh-client-shell/releases/download/v1.1.0/DSH-Client-1.1.0-mac-arm64.zip',
    sha512: 'a'.repeat(128),
  };
  const manifest = { version: '1.1.0', platforms: { 'darwin-arm64': entry } };
  assert.equal(parseManifest(JSON.stringify(manifest), '1.0.9', 'darwin-arm64').url, entry.url);
  assert.equal(parseManifest(JSON.stringify(manifest), '1.1.0', 'darwin-arm64'), null);
  assert.equal(parseManifest(JSON.stringify(manifest), '1.2.0', 'darwin-arm64'), null);
  assert.throws(() => parseManifest(JSON.stringify(manifest), '1.0.9', 'darwin-x64'), /缺少有效/);
  entry.url = entry.url.replace('v1.1.0/', 'v1.0.0/');
  assert.throws(() => parseManifest(JSON.stringify(manifest), '1.0.9', 'darwin-arm64'), /缺少有效/);
});
