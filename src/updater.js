/** Desktop-only signed updater. Android uses the debug APK from GitHub Releases. */
export async function checkAndInstallUpdate(onProgress = () => {}) {
  const desktop = window.__DSH_DESKTOP__;
  if (!desktop) return { available: false, message: '当前环境不支持桌面自动更新' };
  const metadata = await desktop.core.invoke('check_update');
  if (!metadata) return { available: false, message: '当前已是最新版本' };
  const version = metadata.version || '新版本';
  if (!window.confirm(`发现 DSH Client ${version}，现在下载并安装吗？`)) return { available: true, cancelled: true, message: '已取消更新' };
  const stop = await desktop.event.listen('update-progress', ({ payload }) => onProgress(payload));
  try { await desktop.core.invoke('install_update'); }
  finally { stop(); }
  return { available: true, installed: true, message: '更新已安装，正在重启' };
}
