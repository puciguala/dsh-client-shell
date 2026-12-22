const assert = require('node:assert/strict');
const { mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { test } = require('node:test');
const { version } = require('../package.json');
const { createManifest } = require('./sign-release-manifest.cjs');

test('manifest binds all platform installers to their version and bytes', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-release-test-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  await assert.rejects(createManifest(directory, 'v0.0.0'), /Release tag must be/);
  await assert.rejects(createManifest(directory, `v${version}`), { code: 'ENOENT' });
  for (const suffix of ['mac-x64.zip', 'mac-arm64.zip', 'win-x64.exe']) {
    writeFileSync(join(directory, `DSH-Client-${version}-${suffix}`), 'abc');
  }
  const manifest = JSON.parse(await createManifest(directory, `v${version}`));
  assert.equal(manifest.version, version);
  assert.deepEqual(Object.keys(manifest.platforms), ['darwin-x64', 'darwin-arm64', 'win32-x64']);
  assert.deepEqual(manifest.platforms['darwin-arm64'], {
    url: `https://github.com/puciguala/dsh-client-shell/releases/download/v${version}/DSH-Client-${version}-mac-arm64.zip`,
    sha512: 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
  });
});
