const release = process.env.DSH_RELEASE_BUILD === '1';
const sidecar = `dsh-shell-core${process.platform === 'win32' ? '.exe' : ''}`;

module.exports = {
  appId: 'local.dsh.client',
  directories: { output: 'dist/desktop' },
  files: ['electron/**/*', '!electron/**/*.test.cjs', 'src/**/*', 'assets/icon.png'],
  extraResources: [
    { from: `native/target/release/${sidecar}`, to: `native/${sidecar}` },
    ...(release && process.platform !== 'linux' ? [{
      from: 'scripts/electron-update-enabled.json', to: 'electron-update-enabled.json',
    }] : []),
  ],
  publish: null,
  mac: {
    target: release ? ['dmg', 'zip'] : ['dmg'],
    artifactName: 'DSH-Client-${version}-mac-${arch}.${ext}',
    icon: 'assets/icon.icns',
    identity: '-',
    minimumSystemVersion: '13.0',
  },
  win: {
    target: 'nsis',
    artifactName: 'DSH-Client-${version}-win-${arch}.${ext}',
    icon: 'assets/icon.ico',
  },
  linux: {
    target: 'AppImage',
    artifactName: 'DSH-Client-${version}-linux-${arch}.${ext}',
    icon: 'assets/icon.png',
    category: 'Network',
  },
};
