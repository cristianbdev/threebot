# Mobile Setup — Android

Install Threebot as a Chrome WebAPK on Android for native app-drawer integration, rich push notifications with Bot avatars, camera/photo/file attachments, and direct Android Share Sheet support. There is also a [native Android app in beta](#6-native-android-app-beta) that you can download and install. It is new, so start with the WebAPK below for everyday use.

New to using T3 Code from your phone? Start with [Use T3 Code from your phone](phone-access.md) for the short version and how to pick a link.

## Prerequisites

- **Android** with **Google Chrome** (recommended for full WebAPK install, Web Push, and Share Target support).
- **HTTPS address** for your Threebot gateway: Tailscale (`https://<host>.<tailnet>.ts.net`), Cloudflare Access (`https://bot.example.com`), or a Cloudflare Quick Tunnel (`https://*.trycloudflare.com`).

## 1. Install as a Chrome WebAPK

1. Open your HTTPS Threebot URL in **Google Chrome** on Android and sign in.
2. Wait for the **Install app** prompt, or tap the **⋮ menu → Add to Home screen → Install** (choose **Install**, not "Create shortcut").
3. Chrome builds and installs a native **WebAPK** package. Threebot now appears in your app drawer, Android **Settings → Apps**, and the Android Share Sheet, and runs full-screen (`display: standalone`) with no browser address bar.
4. When your Threebot gateway updates, the verified service worker (`sw.js`) downloads only changed chunks, verifies their SHA-256 hashes, and refreshes the app shell automatically.

> Using Tailscale or a custom Cloudflare Access domain gives you a stable URL so your WebAPK install, push subscription, and Share Target stay linked across gateway restarts.

## 2. Push Notifications on Android

1. Open the installed Threebot app and go to **Settings → Notifications**.
2. Turn **Push notifications** on and tap **Allow** on the Android notification permission prompt.
3. Tap **Send test notification** to verify immediate delivery and inspect any error details directly in the pane.

### Android Notification Features

- **Bot faces & status-bar badges:** Notifications show the specific Bot's face (uploaded photo or rendered avatar) and a clean monochrome silhouette badge in Android's status bar. Threebot's service worker caches these as `data:` URLs (with compact fallbacks embedded in the push payload) so images still appear reliably when your phone is offline or behind Cloudflare Access.
- **Smart coalescing:** Repeated completions from the same Bot update one notification instead of flooding your shade. Routine completions use per-routine tags (`routine:<taskId>`), and approval/question requests use per-conversation tags (`waiting:<slug>:<threadId>`) with RFC 8030 `Topic` headers so waiting requests are never overwritten by normal completions.
- **Cross-device auto-dismiss:** When you answer an approval, question, or secret card on your desktop, Threebot sends a `resolved` push with the same tag so the stale Android notification clears automatically.
- **Background reliability:** If alerts arrive late while your phone is locked, open Android **Settings → Apps → Threebot** (and **Chrome**) → **Battery → Unrestricted**, and make sure **Mobile data & Wi-Fi → Background data** is enabled.

## 3. File, Photo & Camera Attachment Picker

Tap **`+`** in any Bot or Room composer to attach content:

- **Camera:** Capture a new photo directly into the composer (useful for whiteboards, receipts, or hardware debugging).
- **Photos / Media:** Pick one or multiple screenshots, photos, or videos from your gallery.
- **Files:** Attach PDFs, Office documents, JSON/CSV exports, logs, ZIPs, or text files from Android's document picker or cloud storage providers.
- **Voice dictation & audio:** Tap the microphone button in the composer to dictate or send audio notes (grant microphone permission when prompted).

Attachments upload through T3 Code's signed upload URLs (`attachments.createUploadUrl`). Room messages support up to **10 files and 25 MB** total per message so every addressed Bot receives its own copy.

## 4. Android Share Target ("Share to a Bot")

Threebot's `manifest.webmanifest` registers a native Web Share Target (`POST /share-target`, `multipart/form-data`). Once installed as a Chrome WebAPK, **Threebot appears automatically in Android's Share Sheet**.

1. From Chrome, Photos, Files, YouTube, Gmail, or any other Android app, tap **Share**.
2. Select **Threebot** from the share targets.
3. Threebot's service worker caches the shared payload (title, text, URL, and up to **10 files, up to 100 MB per file**) locally in the Cache API and opens `/?share=<id>`.
4. Choose which **Bot** (or Room) should receive the share, optionally add instructions, and tap **Send**.

Supported shared file types include images, videos, audio, plain text, PDFs, JSON, ZIP archives, and Word/Excel/PowerPoint documents.

## 5. Remote Access & Phone OAuth on Android

- **Tailscale (`*.ts.net`):** Install the Tailscale Android app, sign in to your tailnet, and enable the VPN toggle. Open `https://<machine>.<tailnet>.ts.net` (or your `svc:threebot` failover address) in Chrome and install the WebAPK. Tailscale Serve identifies you by your tailnet account; if you set a Threebot password, you also sign in with it on each device.
- **Cloudflare Access:** Sign in with Google inside Chrome or the WebAPK. Set a long session duration (e.g., 1 month) in Cloudflare Zero Trust to avoid frequent re-authentication.
- **MCP OAuth PKCE on Android:** When signing in to an OAuth MCP server (Claude/Codex) from Android, approving in Chrome redirects to `http://127.0.0.1:<port>/...` and shows **This site can't be reached** (expected, since the callback server lives on your T3 Code host). Copy the full failed URL from Chrome's address bar, switch back to Threebot's sign-in dialog, paste it, and submit to finish the PKCE exchange securely on the host.

## 6. Native Android App (Beta)

The beta app opens your Threebot gateway in its own window, with the same Bots and web app you use in Chrome plus a few native touches. It needs Android 8.0 or newer.

> **Beta status:** Most features have been tested on few phones so far, so keep the Chrome WebAPK from Section 1 as a fallback. There is no Google Play release.

### Download and Install

1. On your phone, download [Threebot.apk](https://github.com/swk-tools/threebot/releases/latest/download/Threebot.apk).
2. Open the file. When Android asks, allow **Install unknown apps** for the app you opened it from, then tap **Install**.
3. Open **Threebot** and enter your gateway's `https://` address, the same one you use in Chrome.

If the link answers **Not Found**, the newest release came out without the Android app. Get the APK from an earlier one on the [Releases page](https://github.com/swk-tools/threebot/releases), such as the [first beta](https://github.com/swk-tools/threebot/releases/tag/android-v0.1.71).

#### Updates

The app looks for a newer stable release on GitHub at most once a day, when you open it. If there is one, a small **Update available** bar shows above the page and in the **⋮** menu. Tap it to download the new APK in your browser, then open the file to install it over the old one. You keep your gateway and sign-in. The app never downloads or installs anything by itself, and [PRIVACY.md](https://github.com/swk-tools/threebot/blob/main/PRIVACY.md#android-app-update-check) lists what the check sends.

The first beta, 0.1.71, can't look for updates. There, Threebot's own page shows the bar with a **Download** button, once your gateway is up to date and a newer app is out.

#### Check the Download

Each release lists the APK's SHA-256 in [`SHA256SUMS-android`](https://github.com/swk-tools/threebot/releases/latest/download/SHA256SUMS-android). Every copy is signed with the same certificate, and Android refuses an update signed with a different one. To check a file yourself, run `apksigner verify --print-certs Threebot.apk` from the Android build-tools. The certificate's SHA-256 must be:

```text
4e23881bedf212f2ad6358ea2f333bf95f4cb91a1ec7a128f632dce0e9c13629
```

### What the Native App Covers

- **Connect once.** On your computer, open the account menu, choose **Get Threebot for mobile** and keep the QR code on screen. In the app, tap **Scan QR code**. The app asks for the camera only when you scan or take a photo. It reads the code on the phone itself and doesn't need Google services. It shows the address, asks before connecting, and checks that it is a Threebot gateway before saving it. You can also type the address. Only `https://` addresses work. If the gateway is offline or Tailscale is off, tap **Use this address anyway**.
- **Scan with the phone's camera.** The code opens your gateway in the browser. Tap **Open in the Threebot app** there, and the app asks before it connects. Android opens a web address straight in an app only when the app was built for that address, which isn't possible for a gateway you host yourself.
- **Local Wi-Fi codes.** The code in the Mac app under **Threebot → Pair iPhone → Local Wi-Fi** also works on Android. It carries the fingerprint of your Mac's certificate. The app then accepts only that certificate. Scan it inside the app; a link can't carry it. On Android 11 and older the phone may not find `.local` addresses, so use Tailscale there.
- **Switch Bots.** Tap or swipe the slim handle on the right edge to open the Bot list. It uses your existing sign-in. Your main and pinned Bots come first, and search also finds hidden Bots. Long-press a Bot to share its link.
- **Menu.** The **⋮** menu in the Bot list has **Share link**, **Reload**, **Open in browser**, **Sign in with your browser**, **Notifications**, **Change server** and **Forget server**. Forget server signs the app out and removes the saved address. Your Bots stay on the gateway.
- **Sign in with Google.** See [Signing in with your browser](#signing-in-with-your-browser) below.
- **Push notifications.** See [Notifications in the app](#notifications-in-the-app) below.
- **App links.** `threebot://open` opens your gateway and `threebot://open?bot=<slug>` opens a Bot's chat. `threebot://connect?url=<address>` offers to connect to a gateway. A link never switches you to a different gateway without asking.
- **Share from other apps.** Share text, links, photos, videos, audio, PDFs, Office documents, ZIPs and other files to **Threebot**, confirm the gateway, then pick a Bot in the usual share dialog. The limits match the Chrome app: up to **10 files, 100 MB per file**. Nothing is sent to a Bot until you tap **Send**. The app streams files to the page and keeps no copies of its own; the page's copies are removed when you close the dialog, or the next time Threebot opens. If handing over text fails, the app offers **Copy text**.
- **Attachments, voice and downloads.** **`+`** opens Android's file picker and camera, and photos taken this way stay out of your gallery. Voice input asks for microphone access the first time. Downloads go to Android's Downloads, including files the page makes itself, such as an exported Bot or diagram. On Android 9 and older, files the page makes go to the app's own Downloads folder.
- **Your language.** The Bot list, menus and messages use the language you chose in Threebot's settings. Until you connect, they use your phone's language.
- **Stays inside Threebot.** Only your gateway and its sign-in pages open in the app. Other links open in their usual Android apps, and pages with an untrusted certificate are not loaded. The app reloads by itself when you are back online.

### Signing in with Your Browser

Google refuses to sign anyone in inside an app like this one. So when your gateway is behind Cloudflare Access, the app sends you to your phone's browser for that step and brings you back signed in. The first beta, 0.1.71, can't do this yet, and your gateway has to be up to date too.

1. The app shows a short code. Tap **Continue in browser**.
2. Sign in with Google there if it asks, and check that the page shows the same code.
3. Tap **Continue**. You are back in the app, signed in.

- **Didn't start it yourself?** If the page appears without you asking in the app, or the code is different, close it. To get a new code, tap **Start again** in the app.
- **When the session ends,** the app asks again. Your browser usually remembers you, so it takes three taps. How long a session lasts is the **Session Duration** you set in Cloudflare.
- **One-time PIN or GitHub login.** These also work inside the app: tap **Sign in here instead**.
- **Firefox.** It can't open the app from this page. Make Chrome your phone's default browser first.
- **Password.** To use the password your browser has saved, open the Bot list and tap **⋮ → Sign in with your browser**.
- **The gateway didn't accept the sign-in?** Turn off **Binding cookie** in the Access application's settings. It ties the session to one browser.
- **Signing the app out.** **⋮ → Forget server** deletes the session from the phone. To end a Cloudflare session everywhere, for example after losing the phone, revoke it in Cloudflare **Zero Trust**, which signs out your other devices too.

The session goes from your gateway to the app encrypted, so no other app on the phone can read it. [How it works](https://github.com/swk-tools/threebot/blob/main/docs/designs/app-sign-in.md) has the details.

### Notifications in the App

The first beta, 0.1.71, has no notifications: [install the newest version](#download-and-install) first.

The first time you are signed in, Android 13 and newer asks whether Threebot may send notifications. Tap **Allow** and that's it. Older versions don't ask: notifications are on. Notices arrive when the app is closed and after a restart, and they work like the WebAPK's: each shows the Bot's name and face, a newer one about the same thing replaces the old one, nothing shows for the chat you have open, and a request you answer elsewhere disappears.

- **Check or change it.** **⋮ → Notifications** in the Bot list, or **Settings → Notifications**, shows whether they work on this phone, sends a test and turns them on or off.
- **Sounds.** Android lists two kinds, **Needs you** (approvals and questions) and **Finished** (everything else), so each can have its own sound. On Android 11 and newer, touch and hold a notice to silence or prioritize one Bot.
- **Every notice comes twice?** The WebAPK or Chrome is sending them too. Open Threebot there and turn off push in **Settings → Notifications**, or remove the WebAPK.
- **Change server, Forget server and Sign out** stop that gateway's notices on this phone.
- **Stopped arriving?** Google can drop a phone's registration. Threebot makes a new one the next time you open the app. If that keeps failing, the Notifications screen says so and offers **Try again**.
- **Late notices.** Open Android **Settings → Apps → Threebot → Battery** and allow background use.
- **Phones without Google Play services** need a [UnifiedPush](https://unifiedpush.org/) app, such as [ntfy](https://ntfy.sh/). Install it and open it once, then tap **⋮ → Notifications → Try again**. It has to use a server on the public internet: your gateway doesn't send notices to addresses on your home network or tailnet.

The app needs no Firebase project and no relay. Your gateway sends the same encrypted Web Push it sends to Chrome, straight to Google's push service, and [PRIVACY.md](https://github.com/swk-tools/threebot/blob/main/PRIVACY.md#push-notifications) says what each side sees.

### What the Chrome WebAPK Still Covers (and Fallback)

Keep the Chrome WebAPK installed next to the beta app. Both use the same gateway and Bots, and the WebAPK still handles the following.

- **Gateways with a binding cookie.** If Cloudflare Access has to keep **Binding cookie** on, use Chrome.
- **Quick switch.** Tap **⋮ → Open in browser**, or **Open in browser** on the connection error screen, to open the same page in Chrome.

### Build, Test, and Install from Source

Most people should use the [download above](#download-and-install). These builds are for testing changes to the app.

#### Install a Debug Build from CI

1. Open the [Mobile workflow](https://github.com/swk-tools/threebot/actions/workflows/mobile.yml) and pick a recent successful run. Downloading requires a GitHub sign-in, and files are kept for 14 days.
2. Download the `android-debug-apk` artifact and unzip it to get `Threebot-debug.apk`.
3. Open the APK on your phone. When Android asks, allow **Install unknown apps** for the app you opened it from.
4. Open **Threebot Dev** and enter your gateway's `https://` address.

The debug build installs as **Threebot Dev**, separate from any other Threebot app. It is meant for testing and lets a connected computer inspect its pages. **Sign in with your browser** works only in the regular app, because a gateway hands the session to that app alone. If Android refuses to install a newer debug build over an older one, uninstall Threebot Dev first.

The same run also has an `android-release-unsigned-apk` artifact containing `Threebot-release-unsigned.apk`. Android will not install it unsigned.

#### Build Locally

You need JDK 21, Android SDK 36 (`platforms;android-36`, `build-tools;36.0.0`, `platform-tools`) and Gradle 9.4.1. Run these from `mobile/android/`.

```sh
# Rule tests on the plain JDK (no device or network needed)
gradle coreTest

# Debug APK, unsigned Release APK and Android Lint
gradle assembleDebug assembleRelease lintDebug
```

- **Debug APK** at `build/outputs/apk/debug/Threebot-debug.apk`. Install it on a USB-connected phone or an emulator with `adb install -r build/outputs/apk/debug/Threebot-debug.apk`. Debug builds also accept `http://127.0.0.1`, so after `adb reverse tcp:3780 tcp:3780` the app can reach a gateway running on your computer at `http://127.0.0.1:3780`.
- **Unsigned Release APK** at `build/outputs/apk/release/Threebot-release-unsigned.apk`. It accepts only `https://` gateways and has to be signed before Android will install it. Stable releases are signed by the [Release workflow](https://github.com/swk-tools/threebot/blob/main/.github/workflows/release.yml) in a separate job that never runs Gradle. An APK you sign with your own key can't update the official app, and it doesn't look for updates.
- **Changing a library or the Android plugin?** The build accepts only the exact files listed in `gradle/verification-metadata.xml` and stops when one differs or isn't listed. After you change a version, run `gradle --write-verification-metadata sha256 coreTest testDebugUnitTest assembleDebug assembleRelease lintDebug`, remove the old version's entries, and check that the new checksums match the files on Google's Maven and Maven Central. Gradle only records `aapt2` for the computer it runs on, so add the `linux` one by hand: CI and releases build on Linux.
