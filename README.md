# dsh-client-shell

跨平台 Tauri 2 外壳。桌面管理页分为连接管理、网络发现和设置。多个 Host 默认在同一工作区窗口用页签打开，每个 Host 保持自己的原生 WebView；移动端仍使用全屏工作区。

## 桌面开发

```bash
npm install
npm run check
npm run dev
```

Rust 后台位于 `src-tauri/src/lib.rs`，Client ID、Host 元数据与客户端偏好保存在应用数据目录的 `state.json`，不保存外部推送 Token。

工作区页签末尾的「+」用于打开已保存的连接，每个页签上的「×」只关闭该页签。拖动可调整顺序；拖出页签可独立成窗，拖到另一窗口的页签栏可合并。切换和移动页签不重新加载页面；页签和活动窗口标题只显示 Host 名称（设置过别名时显示别名）。

macOS 工作区的页签和原生红绿灯共用一行；Windows 和 Linux 保留原生标题栏，页签放在其下。Android 仍用全屏单工作区，从顶部「‹ 连接管理」返回选其他 Host，不占用手机屏幕加一排桌面页签。

桌面设置支持登录后启动、关闭管理窗口时隐藏到系统托盘、启动时检查更新和恢复上次使用的 Host。隐藏管理窗口不会改变工作区窗口的关闭行为；托盘菜单可以重新打开管理页或退出，macOS 无可见窗口时也可点击 Dock 图标恢复连接管理。

## Android

配置保留 Android 移动入口。Android 调试/开发包由 Gradle 使用 debug keystore 自动签名，可以安装到设备继续验收；正式发布包仍需要 Android 签名配置。完整 Android 构建需要 Android Studio/JDK/SDK/NDK 和相应 Rust targets；当前开发环境没有这些工具，因此未声称 Android 构建已通过。移动端广播发现失败时仍保留手动地址校验。

## GitHub 自动打包与更新

发布工作流、updater 密钥配置和只需用户完成的 GitHub 步骤见 [GITHUB_RELEASE.md](GITHUB_RELEASE.md)。桌面端支持 Tauri updater；Android 由 GitHub Release 提供内部 debug APK。

## 安全边界

- 远程 DSH 页面只在保存的 Host 来源接收非秘密 `clientId` 与模式标记。
- 本地管理页和页签栏与远程 Host 使用不同 WebView；远程页面不具备本地 IPC 权限。
- Host 推送 Token 只在 Host 插件侧保存；外壳不缓存或转发 Token。
- 手动地址必须先通过 `/discover` 验证 `hostId`，不允许用地址覆盖已有 Host 身份。
