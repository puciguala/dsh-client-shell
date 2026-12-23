const assert = require('node:assert/strict');
const test = require('node:test');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { verifyManifest, verifyUpdateManifest, autoStart } = require('./desktop-helpers.cjs');

const wrap = (text) => Buffer.from(text).toString('base64');
// Published minisign-verify vectors used by the original Rust tests, with the
// same public key for raw and Blake2b-prehashed Ed25519 signatures.
const publicKey = wrap('untrusted comment: minisign public key\nRWQf6LRCGA9i53mlYecO4IzT51TGPpvWucNSCh1CBM0QTaLn73Y7GFO3\n');
const prehashed = [
  'untrusted comment: signature from minisign secret key',
  'RUQf6LRCGA9i559r3g7V1qNyJDApGip8MfqcadIgT9CuhV3EMhHoN1mGTkUidF/z7SrlQgXdy8ofjb7bNJJylDOocrCo8KLzZwo=',
  'trusted comment: timestamp:1556193335\tfile:test',
  'y/rUw2y8/hOUYjZU71eHp/Wo1KZ40fGy2VJEDl34XMJM+TX48Ss/17u3IvIfbVR1FkZZSNCisQbuQY+bHwhEBg==',
];
const raw = [
  prehashed[0],
  'RWQf6LRCGA9i59SLOFxz6NxvASXDJeRtuZykwQepbDEGt87ig1BNpWaVWuNrm73YiIiJbq71Wi+dP9eKL8OC351vwIasSSbXxwA=',
  'trusted comment: timestamp:1555779966\tfile:test',
  'QtKMXWyYcwdpZAlPF7tE2ENJkRd1ujvKjlj1m9RtHTBnZPa5WKU5uWRs5GoP5M/VqE81QFuMKI5k/SfNQUaOAA==',
];
const signature = wrap(prehashed.join('\n') + '\n');

test('strict Minisign wrapper validates prehashed and raw published vectors', () => {
  assert.equal(verifyManifest('test', `\n${signature}\n`, publicKey), true);
  assert.equal(verifyManifest('test', wrap(raw.join('\r\n') + '\r\n'), publicKey), true);
  assert.throws(() => verifyManifest('test\n', signature, publicKey), /签名验证失败/);
  assert.throws(() => verifyUpdateManifest('test', signature), /签名验证失败/);
  const badComment = [...prehashed];
  badComment[2] += '!';
  assert.throws(() => verifyManifest('test', wrap(badComment.join('\n')), publicKey), /签名验证失败/);
  const badGlobal = [...prehashed];
  badGlobal[3] = 'A' + badGlobal[3].slice(1);
  assert.throws(() => verifyManifest('test', wrap(badGlobal.join('\n')), publicKey), /签名验证失败/);
  const keyBytes = Buffer.from(Buffer.from(publicKey, 'base64').toString().split('\n')[1], 'base64');
  keyBytes[10] ^= 1; // a different key with the same ID must still fail cryptography
  assert.throws(() => verifyManifest('test', signature, wrap(`untrusted comment: invalid key\n${keyBytes.toString('base64')}`)), /签名验证失败/);
  for (const invalid of [signature + '!', signature.slice(0, -1), signature.slice(0, 20) + '\n' + signature.slice(20), wrap(prehashed.join('\n') + '\nextra'), wrap(prehashed.map((line, i) => i === 1 ? line + ' ' : line).join('\n'))]) {
    assert.throws(() => verifyManifest('test', invalid, publicKey), /无效的更新签名/);
  }
});

async function fixture(t) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-autostart-test-'));
  t.after(() => fs.rm(home, { recursive: true, force: true }));
  let native = false;
  const calls = [];
  const executable = '/Applications/DSH & Client.app/Contents/MacOS/DSH Client';
  const app = {
    isPackaged: true,
    getPath(name) { return name === 'home' ? home : executable; },
    getLoginItemSettings() { return { openAtLogin: native, status: native ? 'enabled' : 'not-registered' }; },
    setLoginItemSettings(options) { calls.push(options); native = options.openAtLogin; },
  };
  return { home, app, calls, executable };
}

test('macOS native login setting or legacy LaunchAgent is preserved and can be disabled', async (t) => {
  const { home, app, calls, executable } = await fixture(t);
  const file = path.join(home, 'Library/LaunchAgents/DSH Client.plist');
  const auto = (enabled) => autoStart(app, enabled, { platform: 'darwin' });
  assert.equal(await auto(), false);
  assert.equal(await auto(true), true);
  assert.deepEqual(calls, [{ openAtLogin: true }]);
  assert.equal(await auto(false), false);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, '<plist><string>/old/client</string></plist>');
  assert.equal(await auto(), true);
  const migrated = await fs.readFile(file, 'utf8');
  assert.ok(migrated.includes(executable.replace('&', '&amp;')));
  assert.ok(migrated.includes('<key>RunAtLoad</key><true/>'));
  assert.equal(calls.length, 2); // legacy preference doesn't require new SMAppService approval
  assert.equal(await auto(), true);
  assert.equal(await fs.readFile(file, 'utf8'), migrated);
  assert.equal(await auto(false), false);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
});

test('Linux migration preserves old name and uses the XDG path and escaped AppImage', async (t) => {
  const { home, app } = await fixture(t);
  const env = { XDG_CONFIG_HOME: path.join(home, 'custom'), APPIMAGE: '/opt/DSH %$" Client.AppImage' };
  const legacy = path.join(home, '.config/autostart/DSH Client.desktop');
  const file = path.join(env.XDG_CONFIG_HOME, 'autostart/DSH Client.desktop');
  await fs.mkdir(path.dirname(legacy), { recursive: true });
  await fs.writeFile(legacy, '[Desktop Entry]\nExec=/old/exe\n');
  const auto = (enabled) => autoStart(app, enabled, { platform: 'linux', env });
  assert.equal(await auto(), true);
  assert.ok((await fs.readFile(file, 'utf8')).includes('Exec="/opt/DSH %%\\\\$\\\\" Client.AppImage"'));
  await assert.rejects(fs.access(legacy), { code: 'ENOENT' });
  const disabled = '[Desktop Entry]\nHidden=true\nExec=/old/exe\n';
  await fs.writeFile(file, disabled);
  assert.equal(await auto(), false);
  assert.equal(await fs.readFile(file, 'utf8'), disabled);
  assert.equal(await auto(true), true);
  assert.equal(await auto(false), false);
  await assert.rejects(fs.access(file), { code: 'ENOENT' });
});

test('Windows migration honors Run scope and StartupApproved without touching registry', async () => {
  const executable = 'C:\\Program Files\\DSH Client\\DSH Client.exe';
  const machine = { scope: 'LocalMachine', command: '"C:\\old\\client.exe"', approval: [2, ...Array(11).fill(0)] };
  const user = { scope: 'CurrentUser', command: null, approval: [] };
  const calls = [];
  const app = {
    isPackaged: true,
    getPath: () => executable,
    setLoginItemSettings(options) {
      calls.push(options);
      user.command = options.openAtLogin ? `"${executable}"` : null;
      user.approval = [];
    },
  };
  const registry = async (action, exe) => {
    if (action) calls.push(action);
    if (action === 'enable') machine.command = `"${exe}"`;
    if (action === 'disable') machine.command = null;
    return [machine, user];
  };
  const auto = (enabled) => autoStart(app, enabled, { platform: 'win32', registry });
  assert.equal(await auto(), true);
  assert.deepEqual(calls, ['enable']);
  assert.equal(await auto(), true);
  assert.deepEqual(calls, ['enable']);
  assert.equal(await auto(false), false);
  assert.deepEqual(calls, ['enable', 'disable']);
  user.command = '"C:\\old\\client.exe"';
  user.approval = [3, ...Array(11).fill(0)];
  assert.equal(await auto(), false);
  assert.deepEqual(calls, ['enable', 'disable']);
  assert.equal(await auto(true), true);
  assert.equal(calls.at(-1).name, 'DSH Client');
  assert.equal(user.command, `"${executable}"`);
  assert.equal(await auto(false), false);
  assert.equal(user.command, null);
  // A disabled all-users entry must not be silently re-enabled (or require
  // administrator rights) when the current user enables their own login item.
  machine.command = '"C:\\old\\client.exe"';
  machine.approval = [3, ...Array(11).fill(0)];
  assert.equal(await auto(), false);
  assert.equal(await auto(true), true);
  assert.equal(machine.command, '"C:\\old\\client.exe"');
  assert.deepEqual(machine.approval, [3, ...Array(11).fill(0)]);
  assert.equal(await auto(false), false);
  machine.approval[0] = 2;
  await assert.rejects(autoStart(app, undefined, { platform: 'win32', registry: async (action) => {
    if (action) throw new Error('Access denied');
    return [machine, user];
  } }), /无法读取开机自启设置：Access denied/);
});

test('unpackaged profile never invokes OS login-item APIs', async () => {
  const app = { isPackaged: false, getPath() { throw new Error('real path read'); } };
  assert.equal(await autoStart(app), false);
  assert.equal(await autoStart(app, true), true);
  assert.equal(await autoStart(app), true);
  assert.equal(await autoStart(app, false), false);
  await assert.rejects(autoStart(app, 'false'), /设置无效/);
});
