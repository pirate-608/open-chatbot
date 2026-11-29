# Open Chatbot 安卓套壳

纯 `android.webkit.WebView` 套壳，加载线上站点 `https://chat.67656.fun/`（改 `MainActivity.START_URL` 可换自托管地址）。无第三方依赖。

能力：JS / DOM storage（IndexedDB 同步）、附件文件选择、麦克风（Web Speech 语音）、返回键网页回退、外链跳系统浏览器。

## 出 APK（推荐：GitHub Actions，无需本地 SDK）

推送 `android/**` 或手动触发 `.github/workflows/android.yml`（ubuntu-latest）：JDK17 + Android SDK34 + Gradle8.7 自动 `assembleDebug`，产物在 Actions 运行页 **Artifacts → open-chatbot-apk** 下载 `app-debug.apk`。

## 出 APK（本地，需 Android Studio）

1. 安装 [Android Studio](https://developer.android.com/studio)（自带 JDK + SDK）。
2. **Open** 选择本 `android/` 目录，等待 Gradle sync（首次下载 AGP 8.5 / Gradle 8.7 / SDK 34）。
3. 菜单 **Build → Build Bundle(s)/APK(s) → Build APK(s)**，产物在 `app/build/outputs/apk/debug/app-debug.apk`。
4. 或命令行（需自行配好 SDK/Gradle）：`gradle assembleDebug`。

> 仓库未带 gradle-wrapper.jar 与本地 SDK；Android Studio 打开时会自动补齐 wrapper 并下载所需组件。

## 签名发布

debug APK 可直接安装测试。上架/分发请用 **Build → Generate Signed Bundle/APK** 生成签名包。

## 说明

- 套壳依赖网络（加载线上站）。若要完全离线本地包，可改为把 `dist/` 放入 `app/src/main/assets/` 并 `loadUrl("file:///android_asset/index.html")`，但 file:// 下 IndexedDB/跨域受限，推荐线上站或自托管 HTTPS。
- 麦克风权限已在 Manifest 声明并在运行时请求。