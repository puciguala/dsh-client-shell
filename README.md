# dsh-client-shell

跨平台 DSH 客户端：桌面使用 Electron 和 Node.js，Android 使用原生 Kotlin。桌面管理页分为连接管理、网络发现和设置；多个 Host 默认在同一工作区窗口用页签打开，各自使用隔离的网页视图。Android 使用全屏工作区。

## 桌面开发

```bash
npm ci
npm run check
npm run dev
```

桌面开发需要 Node.js 22.12+。本地仅用于开发和回归检查，安装包统一由 GitHub Actions 构建。Linux 可以原生开发，不随正式 Release 发布。

桌面连接内核在 Electron 主进程内运行，不启动独立进程。Client ID、Host 元数据与客户端偏好保存在应用数据目录的 `state.json`，不保存外部推送 Token。

工作区页签末尾的「+」用于打开已保存的连接，每个页签上的「×」只关闭该页签。拖动可调整顺序；拖出页签可独立成窗，拖到另一窗口的页签栏可合并。切换和移动页签不重新加载页面；页签和活动窗口标题只显示 Host 名称（设置过别名时显示别名）。

macOS 工作区的页签和原生红绿灯共用一行；Windows 工作区的页签与窗口按钮共用一行，点击左侧 DSH 图标打开连接菜单；Linux 保留原生标题栏，页签放在其下。Android 仍用单工作区并避开系统栏，从右下角「‹ 连接管理」返回选其他 Host。

桌面设置支持登录后启动、关闭管理窗口时隐藏到系统托盘、启动时检查更新和恢复上次使用的 Host。隐藏管理窗口不会改变工作区窗口的关闭行为；托盘菜单可以重新打开管理页或退出，macOS 无可见窗口时也可点击 Dock 图标恢复连接管理。

## Android

Android GitHub 测试包和内部发布包不包含 JNI 库，同一个 APK 适用于 Android 9（API 28）及以上的设备或模拟器，无需针对 ARM64 或 x86_64 分别构建。Gradle 使用 debug keystore 自动签名；正式发布签名仍需单独配置。Android 和桌面使用同一品牌图标。

移动端除了扫描局域网，还会通过已连接的 Tailscale VPN 探测一台已知设备。在「网络发现」填入设备名（如 `office-mac`）、完整的 MagicDNS 名称（如 `office-mac.example.ts.net`）或 Tailscale IPv4 地址，点「重新扫描」保存；留空使用 `dsh`。后续自动扫描会使用保存的目标。使用名称时需开启尾网 MagicDNS 和手机的「使用 Tailscale DNS」，同时确保 DSH Client 未被排除在 VPN 之外。发现使用 TCP `3081`；若返回 HTTP 401，还需收到 UDP `3082` 的发现回复才会显示待配对地址。不会枚举整个尾网。其他主机或自定义端口仍可通过「手动添加」输入 DSH Web 地址。

Android 安装包统一由 GitHub Actions 使用 Gradle 8.13、JDK 21、Android SDK API 36 和 Build Tools 36.0.0 构建，无需本地安装打包工具链。工作流运行 Kotlin 单元测试，并校验 APK 包名、版本、签名及不包含动态库。

## GitHub 自动打包与更新

发布和签名配置见 [GITHUB_RELEASE.md](GITHUB_RELEASE.md)。正式发布的 macOS、Windows 客户端支持签名更新；Android 由 GitHub Release 提供内部 debug APK。

## 安全边界

- 远程 DSH 页面只在保存的 Host 来源接收非秘密 `clientId` 与模式标记。
- 本地管理页和页签栏与远程 Host 使用不同 WebView；远程页面不具备本地 IPC 权限。
- Host 推送 Token 只在 Host 插件侧保存；外壳不缓存或转发 Token。
- 手动地址必须先通过 `/discover` 验证 `hostId`，不允许用地址覆盖已有 Host 身份。
