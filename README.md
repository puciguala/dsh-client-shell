# dsh-client-shell

跨平台 DSH 客户端：桌面使用 Electron，Android 使用原生 Kotlin，两个平台共享 Rust 连接内核。桌面管理页分为连接管理、网络发现和设置；多个 Host 默认在同一工作区窗口用页签打开，各自使用隔离的网页视图。Android 使用全屏工作区。

## 桌面开发

```bash
npm ci
npm run check
npm run dev
npm run build
```

桌面开发需要 Node.js 22.12+、Rust stable 和系统原生编译工具链（macOS 的 Xcode Command Line Tools、Windows 的 MSVC、Linux 的 C 编译器）。命令使用当前机器的架构，安装包输出到 `dist/desktop/`。Linux 可以原生开发并构建 AppImage；运行安装包时可能需要发行版的 FUSE 2 兼容包。

Rust 连接内核位于 `native/`。开发命令会先编译 `dsh-shell-core`，打包命令会在 Electron 的 `resources/native/` 中捆绑其发布版，不要求用户安装 Rust。Client ID、Host 元数据与客户端偏好保存在应用数据目录的 `state.json`，不保存外部推送 Token。

工作区页签末尾的「+」用于打开已保存的连接，每个页签上的「×」只关闭该页签。拖动可调整顺序；拖出页签可独立成窗，拖到另一窗口的页签栏可合并。切换和移动页签不重新加载页面；页签和活动窗口标题只显示 Host 名称（设置过别名时显示别名）。

macOS 工作区的页签和原生红绿灯共用一行；Windows 和 Linux 保留原生标题栏，页签放在其下。Android 仍用单工作区并避开系统栏，从右下角「‹ 连接管理」返回选其他 Host。

桌面设置支持登录后启动、关闭管理窗口时隐藏到系统托盘、启动时检查更新和恢复上次使用的 Host。隐藏管理窗口不会改变工作区窗口的关闭行为；托盘菜单可以重新打开管理页或退出，macOS 无可见窗口时也可点击 Dock 图标恢复连接管理。

## Android

Android GitHub 测试包和内部发布包均为 ARM64（`arm64-v8a`）APK，由 Gradle 使用 debug keystore 自动签名，同时优化并剥离 Rust 调试符号。Android 和桌面使用同一品牌图标；正式发布签名仍需单独配置。

移动端除了扫描局域网，也会探测一台名为 `dsh` 的 Tailscale 主机。把运行桥接的设备在 Tailscale 中命名为 `dsh`，开启尾网 MagicDNS 和手机的「使用 Tailscale DNS」，再点「重新扫描」。该入口只探测 `dsh:3081`，不会枚举整个尾网；其他主机仍可手动添加 Tailscale IP 或可解析的 MagicDNS 地址。

本地完整构建需要 Node.js、Gradle 8.13、JDK 21、Android SDK API 36 / Build Tools 36.0.0、NDK 28.0.13004108（设置 `ANDROID_HOME`）及 Rust Android target：

```bash
rustup target add aarch64-linux-android
bash scripts/build-android.sh
```

产物位于 `dist/android/DSH-Client-arm64-v8a-debug.apk`。脚本也会校验 APK 的 ABI 和签名，并输出 APK 实际大小；x86_64 模拟器需另外构建对应 ABI。

## GitHub 自动打包与更新

发布和签名配置见 [GITHUB_RELEASE.md](GITHUB_RELEASE.md)。正式发布的 macOS、Windows 客户端支持签名更新；Android 由 GitHub Release 提供内部 debug APK。

## 安全边界

- 远程 DSH 页面只在保存的 Host 来源接收非秘密 `clientId` 与模式标记。
- 本地管理页和页签栏与远程 Host 使用不同 WebView；远程页面不具备本地 IPC 权限。
- Host 推送 Token 只在 Host 插件侧保存；外壳不缓存或转发 Token。
- 手动地址必须先通过 `/discover` 验证 `hostId`，不允许用地址覆盖已有 Host 身份。
