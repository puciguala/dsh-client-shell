# GitHub 自动构建与更新设置

仓库配置已经包含 [.github/workflows/release.yml](.github/workflows/release.yml)。推送 `v*` 标签后，GitHub Actions 会：

- 在 macOS Runner 分别构建 Intel (`x86_64`) 和 Apple Silicon (`aarch64`) 两个 `.dmg`；
- 在 Windows Runner 构建 `.exe` / `.msi`；
- 在 Ubuntu Runner 安装 Android SDK/NDK，构建内部使用的 debug APK，并上传到同一个 Release。

## 只构建测试包，不发 Release

仓库还包含 [.github/workflows/test-build.yml](.github/workflows/test-build.yml)。它只上传 GitHub Actions Artifact，不创建 Release，也不会触发桌面自动更新。

使用方式：

```text
GitHub 仓库 → Actions → Test build → Run workflow
```

选择分支并点击 **Run workflow**。完成后进入这次运行页面，在 **Artifacts** 区域下载：

- `dsh-client-macos-test-*`
- `dsh-client-x86_64-apple-darwin-test-*`
- `dsh-client-aarch64-apple-darwin-test-*`
- `dsh-client-windows-test-*`
- `dsh-client-android-test-*`

测试 Artifact 下载时，GitHub 会统一套一层 ZIP，这是 GitHub Actions Artifact 的容器格式；解压后 macOS 内是 `.dmg`，Windows 内是 NSIS 安装 `.exe`，并不是应用本身被打成 ZIP。测试流程只上传 `.dmg`、Windows `.exe` 和 Android `.apk`，不上传 MSI。

测试包默认保留 14 天。把仓库设为 **Private**，只有有仓库权限的你自己能看到和下载这些包；它们不会出现在 Releases 页面。

## 只需要你做的事情

### 1. 创建 GitHub 仓库并推送

两个本地仓库需要分别创建 GitHub Repository，然后在各自目录执行：

```bash
git remote add origin git@github.com:<你的账号>/dsh-client-shell.git
git push -u origin main
```

插件仓库同理。当前外壳的 Release workflow 只在 `dsh-client-shell` 仓库生效。

### 2. 生成 updater 密钥

在你自己的可信终端执行：

```bash
npm install
npm run tauri signer generate -w ~/.tauri/dsh-client.key
```

保存输出的私钥内容，不要提交到 Git。把输出的公钥写入 `src-tauri/tauri.conf.json` 的 `pubkey`，并把 GitHub owner 写入 `endpoints`：

```json
"pubkey": "这里替换为公钥",
"endpoints": [
  "https://github.com/<你的账号>/dsh-client-shell/releases/latest/download/latest.json"
]
```

### 3. 添加 GitHub Secrets

在 **Settings → Secrets and variables → Actions** 添加：

- `TAURI_SIGNING_PRIVATE_KEY`：`~/.tauri/dsh-client.key` 的完整内容；
- `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`：生成密钥时设置的密码；如果没有密码，可以设为空值。

`GITHUB_TOKEN` 是 GitHub Actions 自动提供的，不需要手动创建。

### 4. 发布版本

修改 [package.json](package.json) 和 [tauri.conf.json](src-tauri/tauri.conf.json) 的版本号，然后：

```bash
git add package.json src-tauri/tauri.conf.json
git commit -m "发布 v0.1.1"
git tag v0.1.1
git push origin main --tags
```

工作流完成后，Release 中会出现 macOS、Windows 和 Android debug APK。桌面端使用 `检查更新` 按钮读取 `latest.json`，校验更新签名后下载、安装并重启。

正式 Release 可能额外包含 `.app.tar.gz`、`.msi` 和 updater 签名文件。`.app.tar.gz` 是 Tauri updater 的桌面更新载荷，不是给用户手动安装的主包；手动安装优先使用 macOS `.dmg` 和 Windows NSIS `.exe`。

## Android 说明

官方 Tauri updater 不支持 Android。因此 Android 版本会作为 debug APK 上传到 GitHub Release，由内部用户下载并覆盖安装。Gradle debug keystore 由 GitHub Runner 自动处理，不需要配置正式发布签名。

## 私有仓库说明

如果 GitHub Repository 是私有的，桌面应用不能把 GitHub Token 内置进客户端。私有 Release 的更新下载需要额外的内部下载代理或公开 Release；否则 `latest.json` 可以访问但安装包下载会被 GitHub 拒绝。
