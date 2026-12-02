# Gemini-to-Gemini Android 客户端

轻量级原生 Android WebView 客户端（纯 Android SDK，零第三方膨胀依赖，支持 Android 7.0 ~ Android 15）。

## 核心特性

- **系统分享 & 「用 Gemini 打开」直连**：完整注册 `ACTION_SEND`、`ACTION_SEND_MULTIPLE` 与 `ACTION_VIEW` Intent 过滤器，支持在**微信、系统相册、文件管理、浏览器**等任意 App 中点击「分享」或「更多打开方式 → 用 Gemini 打开」，将图片、PDF、音频、文档或纯文本一键直传到 Gemini 对话输入框（自动走服务端流式上传通道，免手动选图）。
- **自定义自托管服务器地址**：首次打开填入你的自托管服务地址（如 `https://gemini.example.com` 或内网 IP）并持久化保存；长按桌面 `Gemini` 应用图标点击 **「切换服务器地址」** 可随时修改。
- **完整移动端能力**：登录 Cookie 持久化、原生多文件选择器、生成图片/文件调用系统 `DownloadManager` 保存至「下载」目录、语音麦克风权限与硬件返回键适配。

## 本地编译命令（JDK 17 + Android SDK 34）

```bash
cd android
# 方式 1：使用已安装的 gradle
gradle assembleRelease

# 方式 2：在 Android Studio 中直接打开 android/ 目录，点击 Build -> Build APK(s)
```

生成的 APK 位于：`android/app/build/outputs/apk/release/app-release.apk`。

> **签名说明**：默认使用调试密钥或环境变量 `ANDROID_KEYSTORE_PATH` / `ANDROID_KEYSTORE_PASS` / `ANDROID_KEY_ALIAS` / `ANDROID_KEY_PASS` 指定的正式签名证书。切勿将 `.jks` / `.keystore` 私钥提交至代码仓库。
