# dsh-client-shell

跨平台 Tauri 2 外壳仓库。当前实现使用一个本地 Tauri WebView 和多个 Host iframe 标签；每个 Host 有独立的发现记录、WS 控制连接、presence、事件 ack 和页面地址。

## 桌面开发

```bash
npm install
npm run check
npm run dev
```

Rust 后台位于 `src-tauri/src/lib.rs`，Client ID 和 Host 元数据保存在应用数据目录的 `state.json`，不保存外部推送 Token。

## Android

配置保留 Android 移动入口。Android 调试/开发包由 Gradle 使用 debug keystore 自动签名，可以安装到设备继续验收；正式发布包仍需要 Android 签名配置。完整 Android 构建需要 Android Studio/JDK/SDK/NDK 和相应 Rust targets；当前开发环境没有这些工具，因此未声称 Android 构建已通过。移动端广播发现失败时仍保留手动地址校验。

## GitHub 自动打包与更新

发布工作流、updater 密钥配置和只需用户完成的 GitHub 步骤见 [GITHUB_RELEASE.md](GITHUB_RELEASE.md)。桌面端支持 Tauri updater；Android 由 GitHub Release 提供内部 debug APK。

## 安全边界

- 远程 DSH 页面只通过 URL 查询参数接收非秘密 `clientId`/模式标记。
- Tauri 原生 command 只授予本地主窗口，远程 iframe 不获得 native invoke 权限。
- Host 推送 Token 只在 Host 插件侧保存；外壳不缓存或转发 Token。
- 手动地址必须先通过 `/discover` 验证 `hostId`，不允许用地址覆盖已有 Host 身份。
