function coreApi() {
  return window.__TAURI__?.core;
}

/** Desktop-only signed updater. Android uses the debug APK from GitHub Releases. */
export async function checkAndInstallUpdate(onProgress = () => {}) {
  const core = coreApi();
  if (!core?.invoke || !core?.Channel) return { available: false, message: '当前环境不支持桌面自动更新' };
  const metadata = await core.invoke('plugin:updater|check', {});
  if (!metadata) return { available: false, message: '当前已是最新版本' };
  const version = metadata.version || '新版本';
  if (!window.confirm(`发现 DSH Client ${version}，现在下载并安装吗？`)) return { available: true, cancelled: true, message: '已取消更新' };
  const channel = new core.Channel((event) => {
    if (event?.event === 'Started') onProgress(`开始下载更新（${event.content?.contentLength || 0} bytes）`);
    else if (event?.event === 'Progress') onProgress(`更新下载中：${event.content?.chunkLength || 0} bytes`);
    else if (event?.event === 'Finished') onProgress('更新下载完成，准备重启…');
  });
  await core.invoke('plugin:updater|download_and_install', { onEvent: channel, rid: metadata.rid });
  await core.invoke('plugin:process|restart');
  return { available: true, installed: true, message: '更新已安装，正在重启' };
}
