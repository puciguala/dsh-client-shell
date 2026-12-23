const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { createReadStream, mkdtempSync, readFileSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { version } = require('../package.json');

async function createManifest(directory, tag) {
  assert(/^\d+\.\d+\.\d+$/.test(version) && tag === `v${version}`, `Release tag must be v${version}`);
  const platforms = {};
  const installers = {
    'darwin-x64': 'mac-x64.zip',
    'darwin-arm64': 'mac-arm64.zip',
    'win32-x64': 'win-x64.exe',
  };
  for (const [platform, suffix] of Object.entries(installers)) {
    const filename = `DSH-Client-${version}-${suffix}`;
    const hash = createHash('sha512');
    for await (const chunk of createReadStream(join(directory, filename))) hash.update(chunk);
    const url = `https://github.com/puciguala/dsh-client-shell/releases/download/${tag}/${filename}`;
    platforms[platform] = { url, sha512: hash.digest('hex') };
  }
  return `${JSON.stringify({ version, platforms }, null, 2)}\n`;
}

async function signRelease(directory, tag) {
  const key = process.env.TAURI_SIGNING_PRIVATE_KEY?.trim();
  const password = process.env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ?? '';
  assert(key && /^[a-zA-Z0-9+/]+={0,2}$/.test(key), 'Missing or invalid TAURI_SIGNING_PRIVATE_KEY');
  assert(!/[\r\n\0]/.test(password), 'Signing password must be a single line');
  const manifest = await createManifest(directory, tag);
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-sign-'));
  try {
    const privateKey = join(scratch, 'private');
    const publicKey = join(scratch, 'public');
    const signature = join(scratch, 'signature');
    const manifestPath = join(directory, 'electron-latest.json');
    writeFileSync(privateKey, Buffer.from(key, 'base64'), { mode: 0o600 });
    const pinnedKey = readFileSync(join(__dirname, '../assets/update-public-key.txt'), 'utf8').trim();
    writeFileSync(publicKey, Buffer.from(pinnedKey, 'base64'));
    writeFileSync(manifestPath, manifest);

    // Minisign reads the password from stdin; secrets are never command-line arguments.
    const minisign = (args, input) => execFileSync('minisign', args, {
      input, env: { PATH: process.env.PATH }, stdio: ['pipe', 'inherit', 'inherit'], timeout: 120_000,
    });
    minisign(['-S', '-s', privateKey, '-m', manifestPath, '-x', signature, '-t', `DSH Client ${version}`], `${password}\n`);
    minisign(['-V', '-H', '-p', publicKey, '-m', manifestPath, '-x', signature]);
    writeFileSync(`${manifestPath}.sig`, `${readFileSync(signature).toString('base64')}\n`);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

module.exports = { createManifest };
if (require.main === module) {
  const [directory, tag] = process.argv.slice(2);
  signRelease(resolve(directory), tag).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
