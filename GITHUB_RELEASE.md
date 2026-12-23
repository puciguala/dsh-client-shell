# GitHub 构建、签名和发布

## 只构建测试包

测试与正式安装包统一由 GitHub Actions 生成，不执行本地打包。

在 GitHub 仓库进入 **Actions → Test build → Run workflow**，选分支并选择是否构建 Android。运行完成后从 **Artifacts** 下载对应架构的 ZIP 容器，解压取得安装包。测试包保留 14 天，不创建 Release、不启用桌面更新，也不需要更新签名密钥。

- `dsh-client-x86_64-apple-darwin-test-*`：Intel Mac `.dmg`。
- `dsh-client-aarch64-apple-darwin-test-*`：Apple Silicon Mac `.dmg`。
- `dsh-client-x86_64-pc-windows-msvc-test-*`：Windows x64 NSIS `.exe`。
- `dsh-client-android-test-*`：Android debug `.apk`，不限设备 ABI。工作流内保留原有 `DSH-Client-arm64-v8a-debug.apk` 文件名。

## 正式发布

GitHub Actions 的 Release 工作流在推送 `v*` 标签时触发。它会构建两种 Mac 架构、Windows x64 和一个不区分 ABI 的 Android APK；所有构建成功且更新清单通过签名验证后，才会新建并发布一个 Release。系统自动提供 `GITHUB_TOKEN`。Electron-builder 本身不会发布资产。

在 **Settings → Secrets and variables → Actions** 保留现有签名 Secrets：

- `TAURI_SIGNING_PRIVATE_KEY`：旧 Tauri 签名命令生成的私钥文件的完整 Base64 内容。
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：原签名密钥密码；无密码则留空。

这两个名称用于兼容既有 Secrets；生产构建中没有 Tauri。发布工作流使用独立 Minisign 签名，并在上传前用客户端同款固定公钥验证。公钥见 [update-public-key.txt](assets/update-public-key.txt)。如果确实需要生成新密钥，可信机器上的 `minisign -G` 可生成同格式密钥；工作流 Secrets 和应用公钥配置接收完整 Minisign 文件的单行标准 Base64（包括文本注释行），不是仅第二行的 Base64。不要提交或打印私钥。换公钥会导致已经安装的客户端无法验证新签名，不能直接用换钥代替更新。

更新 [package.json](package.json) 和 [package-lock.json](package-lock.json) 后提交（Android 自动使用同一版本），推送与应用版本完全一致的 tag。例如 `1.1.1` 对应：

```bash
git tag -a v1.1.1 -m "v1.1.1"
git push origin main refs/tags/v1.1.1
```

首次安装请下载 `.dmg` 或 Windows NSIS `.exe`。自动更新使用单独的 `electron-latest.json` 和 Minisign 签名，公钥验证覆盖版本以及各平台的下载 URL 和 SHA-512，客户端另行核对实际下载文件；Mac 更新 ZIP 不是手动安装包。Mac 应用采用 ad-hoc OS 签名，没有 Developer ID 或公证。Windows 安装器没有 Authenticode 发布者签名。不要把应用可核验的更新签名与操作系统签名、Gatekeeper 或 SmartScreen 混为一谈。

旧 Tauri 1.0 桌面版不会通过旧更新入口转到 Electron；请备份原客户端数据，退出旧应用，再手动安装。新客户端首次运行时会复制现有 `state.json`（设备 ID、Host 列表和偏好），不会覆盖新客户端已有的数据，也不会删除旧文件。新旧内核的网页 Cookie 不共用，打开 Host 时可能要重新配对。Mac 请把应用复制到可写的本机应用目录后运行，不要从挂载的 DMG 运行。Windows 安装器与旧 Tauri 安装注册不同，应在确认迁移数据后再清理旧安装。Linux 目前提供本地开发与 AppImage 构建，不随正式 Release 发布，也不内置更新入口。

Android Release 资产仍以 `DSH-Client-v<版本>-debug.apk` 作为显示名。Gradle 每次都使用 debug keystore，不同 CI Runner 生成的签名不一定相同；只有同签名 APK 才能覆盖安装。卸载再装会丢失本地配置。

私有 GitHub Releases 不允许匿名客户端获取更新清单或文件。需要自动更新时请使用客户端可匿名访问的同仓库 Release；不要把 GitHub Token 写入客户端。私有仓库可通过 Actions Artifacts 手动分发测试包。
