package dev.threebot.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.content.res.Configuration;
import android.content.res.Resources;
import android.database.Cursor;
import android.graphics.Bitmap;
import android.graphics.Insets;
import android.graphics.Rect;
import android.net.ConnectivityManager;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.os.Message;
import android.provider.MediaStore;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyEvent;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.inputmethod.EditorInfo;
import android.webkit.CookieManager;
import android.webkit.GeolocationPermissions;
import android.webkit.JsPromptResult;
import android.webkit.JsResult;
import android.webkit.MimeTypeMap;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.SslErrorHandler;
import android.webkit.URLUtil;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebStorage;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.net.http.SslCertificate;
import android.net.http.SslError;
import android.widget.Button;
import android.widget.EditText;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;
import java.io.File;
import java.util.ArrayList;
import java.util.List;
import java.util.Objects;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;

/**
 * Threebot for Android: the gateway's own web app in a WebView, with native parts only where the page
 * can't do the job — choosing the gateway, the Bot directory, back, failures, files, the microphone,
 * links that leave the app and what other apps share.
 *
 * The page gets no JavaScript interface. The app reads the page's address and (after a load, a tap,
 * Back, resume or a light/dark change, never on an idle timer) its theme colour and language, loads
 * gateway URLs into it, and posts a WebMessage to the gateway's exact origin in two cases: after the
 * person shares something and confirms, and to save a file the page made itself. Notifications are
 * native ({@link Push}): the page only hears whether they work.
 */
public final class MainActivity extends Activity {
    static final String PREFS = "threebot", KEY_GATEWAY = "gateway", KEY_LANGUAGE = "language";
    private static final String STATE_URL = "url";
    private static final int REQUEST_FILES = 1, REQUEST_CAMERA = 2, REQUEST_MIC = 3, REQUEST_SCAN = 4, REQUEST_CAMERA_ACCESS = 5;
    private static final long SHARE_TIMEOUT_MS = 10_000, FILE_TIMEOUT_MS = 60_000, SHARE_SETTLE_MS = 800;
    /** After something that may change the page's theme colour, read it a few times while the page settles. */
    private static final long[] THEME_READS_MS = {250, 1_000, 3_000};
    /** The language counts only once the web app has drawn: its empty page says English until then. */
    private static final String THEME_SCRIPT =
        "(function(){var m=document.querySelector('meta[name=\"theme-color\"]'),r=document.getElementById('root');"
        + "return [m?m.getAttribute('content'):null,r&&r.childElementCount?document.documentElement.lang:null]})()";

    final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService io = Executors.newFixedThreadPool(3);
    private final List<WebView> popups = new ArrayList<>();
    /** Downloads started this run, so Forget can stop the ones still fetching with the old session. */
    private final List<Long> downloads = new ArrayList<>();

    private FrameLayout root, stage;
    private WebView web;
    private ProgressBar progress;
    private View handle, setup, failure;
    private BotSheet sheet;
    private UpdateNotice update;
    private Push push;
    private BrowserSignIn browserSignIn;
    private volatile Gateway gateway;
    private GatewayHttp http;
    private String userAgent;

    private boolean destroyed, resumed, imeVisible, pageLoading, signingIn, signInHere, lastGesture, offlineFailure;
    private Integer pageColor;
    private ValueCallback<Uri[]> fileCallback;
    private Uri captureUri;
    private File captureFile;
    private PermissionRequest micRequest;
    /** A threebot:// link that arrived before a gateway was chosen. */
    private String pendingLink;
    /** Per-share consent and delivery state, kept in memory only and bound to gateway and page. */
    private final ShareState share = new ShareState();
    private AlertDialog shareDialog;
    private ShareState.Prompt shareDialogPrompt;
    private Runnable shareTimer, shareTimeout;
    private WebMessagePort sharePort;
    /** The files the page may ask for right now; read on web view threads. */
    private volatile SharedFiles handing;
    private int shareReads;
    private final List<PageSave> pageSaves = new ArrayList<>();
    private Connector connector;
    private AlertDialog connectDialog;
    private Runnable cameraFallback;
    private long pageId;
    private OnBackInvokedCallback backCallback;
    private boolean backRegistered;
    private ConnectivityManager.NetworkCallback networkCallback;
    private int nightMode, lastError;
    /** The native screens' words in the web app's language; null while the phone's language applies. */
    private Resources words;
    private String language;

    private final Push.Host pushHost = new Push.Host() {
        @Override public Activity activity() { return MainActivity.this; }
        @Override public void runInPage(String script) { if (web != null && gateway != null && gateway.owns(web.getUrl())) web.evaluateJavascript(script, null); }
    };

    private final Runnable themeRead = () -> { if (resumed) readTheme(); };

    // ---- Lifecycle -------------------------------------------------------------------------------

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        WebView.setWebContentsDebuggingEnabled(BuildConfig.DEBUG);
        language = Page.language(prefs().getString(KEY_LANGUAGE, null));
        words = Language.resources(this, language);
        userAgent = WebSettings.getDefaultUserAgent(this) + " ThreebotAndroid/" + BuildConfig.VERSION_NAME;
        root = new FrameLayout(this);
        root.setBackgroundColor(Ui.color(this, R.color.background));
        stage = new FrameLayout(this);
        root.addView(stage, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        setContentView(root);
        edgeToEdge();
        update = new UpdateNotice(this, root, stage);
        browserSignIn = new BrowserSignIn(this, stage);
        sheet = new BotSheet(this);
        nightMode = getResources().getConfiguration().uiMode & Configuration.UI_MODE_NIGHT_MASK;
        if (Build.VERSION.SDK_INT >= 33) backCallback = this::goBack;
        watchNetwork();
        io.execute(() -> CaptureProvider.prune(this));

        push = Push.get(this);
        push.start(pushHost);
        gateway = Gateway.read(prefs().getString(KEY_GATEWAY, null), BuildConfig.DEBUG);
        if (gateway != null) {
            http = new GatewayHttp(gateway, userAgent);
            share.setGateway(gateway.origin);
        }
        String restore = saved == null ? null : saved.getString(STATE_URL);
        if (saved == null) restore = handleIntent(getIntent());
        if (gateway == null) showSetup(false); else startWeb(restore);
        confirmShare();
        if (saved == null) {
            connectFromLink(getIntent());
            receiveSignIn(getIntent());
        }
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        String target = handleIntent(intent);
        connectFromLink(intent);
        receiveSignIn(intent);
        if (gateway == null) return;
        if (target != null) {
            hideSetup();
            load(target);
        }
        confirmShare();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (web != null) web.onResume();
        watchTheme();
        deliverShare();
        if (gateway != null) update.refresh();
        push.resume();
        browserSignIn.resumed();
    }

    @Override protected void onPause() {
        resumed = false;
        push.pause();
        main.removeCallbacks(themeRead);
        cancelShareTimer();
        share.pauseDelivery();
        if (web != null) web.onPause();
        CookieManager.getInstance().flush();
        super.onPause();
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        if (web != null && gateway != null && gateway.owns(web.getUrl())) out.putString(STATE_URL, web.getUrl());
    }

    @Override protected void onDestroy() {
        destroyed = true;
        main.removeCallbacksAndMessages(null);
        cancelShareWork();
        dismissShareDialog();
        if (connectDialog != null) connectDialog.dismiss();
        for (PageSave save : new ArrayList<>(pageSaves)) save.cancel();
        share.forget();
        finishFiles(null);
        if (micRequest != null) { micRequest.deny(); micRequest = null; }
        if (networkCallback != null) {
            try { getSystemService(ConnectivityManager.class).unregisterNetworkCallback(networkCallback); } catch (RuntimeException ignored) { }
        }
        sheet.dismiss();
        push.stop(pushHost);
        for (WebView popup : new ArrayList<>(popups)) closePopup(popup);
        destroyWeb();
        io.shutdownNow();
        super.onDestroy();
    }

    @Override public void onConfigurationChanged(Configuration config) {
        super.onConfigurationChanged(config);
        words = Language.resources(this, language);
        int night = config.uiMode & Configuration.UI_MODE_NIGHT_MASK;
        if (night != nightMode) {
            // Light or dark changed without a restart (the page keeps its state): rebuild the native screens in the new colours.
            nightMode = night;
            rebuild();
            // The page follows prefers-color-scheme and sets its theme colour a moment later.
            watchTheme();
        }
        applyBars();
    }

    /** Draws the native screens again after a change of colours or language. */
    private void rebuild() {
        sheet.dismiss();
        sheet = new BotSheet(this);
        push.close();
        update.render();
        browserSignIn.render();
        if (handle != null) handle.setContentDescription(getString(R.string.bots_handle));
        if (setup != null) showSetup(gateway != null && web != null);
        if (failure != null && web != null) showFailure(web.getUrl(), lastError);
    }

    @Override public Resources getResources() { return words != null ? words : super.getResources(); }

    /** Follows the web app's language, or the phone's again when {@code tag} is null. */
    private void setLanguage(String tag) {
        if (Objects.equals(tag, language)) return;
        language = tag;
        words = Language.resources(this, tag);
        prefs().edit().putString(KEY_LANGUAGE, tag).apply();
        push.language();
        rebuild();
    }

    /** A tap or key on the page may change its theme or language (Settings, a Bot's colour) or finish an in-page sign-in. */
    @Override public void onUserInteraction() {
        super.onUserInteraction();
        watchTheme();
        shareInteraction();
    }

    /** Back from a page dialog, autofill, the Bot directory or another app. */
    @Override public void onWindowFocusChanged(boolean hasFocus) {
        super.onWindowFocusChanged(hasFocus);
        if (hasFocus) {
            watchTheme();
            shareInteraction();
        }
    }

    /** Reads an app link or shared text. Returns a gateway URL to open, or null. */
    private String handleIntent(Intent intent) {
        // Reopened from Recents after the process ended: the old link or share was already handled.
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0) return null;
        String noticed = Push.opened(intent, gateway);
        if (noticed != null) {
            push.close();
            return noticed;
        }
        if (Intent.ACTION_VIEW.equals(intent.getAction()) && intent.getData() != null) {
            String link = intent.getDataString();
            if (Gateway.isConnectLink(link)) return null;
            if (gateway == null) { pendingLink = link; return null; }
            return gateway.appLink(link);
        }
        if (Intent.ACTION_SEND.equals(intent.getAction()) || Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
            String text = Page.sharedText(extraText(intent));
            List<Uri> uris = SharedFiles.uris(intent, text != null);
            if (!uris.isEmpty()) receiveFiles(text, uris);
            else if (text == null) toast(R.string.share_empty);
            else receiveShare(text, null);
        }
        return null;
    }

    /** SEND_MULTIPLE may carry a list of texts, and another app may put anything there. */
    private static CharSequence extraText(Intent intent) {
        try {
            CharSequence one = intent.getCharSequenceExtra(Intent.EXTRA_TEXT);
            if (one != null) return one;
            List<CharSequence> many = intent.getCharSequenceArrayListExtra(Intent.EXTRA_TEXT);
            return many == null ? null : String.join("\n", many);
        } catch (RuntimeException malformed) { return null; }
    }

    // ---- Window: edge to edge, insets, keyboard, bar colours ----------------------------------------

    @SuppressWarnings("deprecation")
    private void edgeToEdge() {
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            if (Build.VERSION.SDK_INT < 35) {
                getWindow().setStatusBarColor(0);
                getWindow().setNavigationBarColor(0);
            }
            getWindow().setNavigationBarContrastEnforced(false);
            // The page and the native screens sit inside the system bars, the display cutout and the keyboard.
            root.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                setIme(insets.isVisible(WindowInsets.Type.ime()));
                return WindowInsets.CONSUMED;
            });
        } else {
            // Older Android fits the window to the bars itself and resizes it for the keyboard (adjustResize).
            root.getViewTreeObserver().addOnGlobalLayoutListener(() -> {
                Rect visible = new Rect();
                root.getWindowVisibleDisplayFrame(visible);
                setIme(root.getRootView().getHeight() - visible.bottom > Ui.dp(this, 120));
            });
        }
        applyBars();
    }

    private void setIme(boolean visible) {
        if (imeVisible == visible) return;
        imeVisible = visible;
        updateHandle();
        if (!visible) shareInteraction();
    }

    /** Paints behind the bars with the page's theme colour (or the app's), and picks light or dark bar icons. */
    @SuppressWarnings("deprecation")
    private void applyBars() {
        int color = pageColor != null && web != null && setup == null && failure == null && (browserSignIn == null || !browserSignIn.showing()) ? 0xff000000 | pageColor : Ui.color(this, R.color.background);
        root.setBackgroundColor(color);
        if (web != null) web.setBackgroundColor(color);
        boolean lightIcons = Page.isDark(color & 0xffffff);
        if (Build.VERSION.SDK_INT >= 30) {
            WindowInsetsController controller = getWindow().getInsetsController();
            if (controller != null) {
                int light = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                controller.setSystemBarsAppearance(lightIcons ? 0 : light, light);
            }
        } else {
            getWindow().setStatusBarColor(color);
            getWindow().setNavigationBarColor(color);
            int flags = getWindow().getDecorView().getSystemUiVisibility()
                & ~(View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR);
            if (!lightIcons) flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR | View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
            getWindow().getDecorView().setSystemUiVisibility(flags);
        }
    }

    private void watchTheme() {
        main.removeCallbacks(themeRead);
        if (!resumed || web == null) return;
        for (long delay : THEME_READS_MS) main.postDelayed(themeRead, delay);
    }

    private void readTheme() {
        if (web == null || gateway == null || !gateway.owns(web.getUrl())) return;
        WebView asked = web;
        asked.evaluateJavascript(THEME_SCRIPT, value -> {
            if (asked != web || gateway == null || !gateway.owns(asked.getUrl())) return;
            Object parsed;
            try { parsed = Json.parse(value); } catch (IllegalArgumentException malformed) { return; }
            if (!(parsed instanceof List) || ((List<?>) parsed).size() != 2) return;
            Object css = ((List<?>) parsed).get(0), lang = ((List<?>) parsed).get(1);
            Integer color = css instanceof String ? Page.themeColor((String) css) : null;
            if (color != null && !color.equals(pageColor)) {
                pageColor = color;
                applyBars();
            }
            String shown = lang instanceof String ? Page.language((String) lang) : null;
            // Never under an open Bot directory or someone typing an address; the next read catches up.
            if (shown != null && setup == null && !sheet.showing()) setLanguage(shown);
        });
    }

    // ---- Setup: choose, check and save the gateway ---------------------------------------------------

    private SharedPreferences prefs() { return getSharedPreferences(PREFS, MODE_PRIVATE); }

    private void showSetup(boolean cancellable) {
        hideSetup();
        hideFailure();
        sheet.dismiss();
        dismissShareDialog();
        cancelShareTimer();
        share.pauseDelivery();
        ScrollView scroll = new ScrollView(this);
        scroll.setFillViewport(true);
        scroll.setBackgroundColor(Ui.color(this, R.color.background));
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER_HORIZONTAL | Gravity.CENTER_VERTICAL);
        Ui.pad(column, this, 28, 32);
        scroll.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));

        ImageView icon = new ImageView(this);
        icon.setImageResource(R.drawable.threebot);
        icon.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        icon.setClipToOutline(true);
        icon.setBackground(Ui.round(0, Ui.dp(this, 20)));
        column.addView(icon, new LinearLayout.LayoutParams(Ui.dp(this, 84), Ui.dp(this, 84)));

        TextView title = Ui.text(this, getString(R.string.setup_title), 24, R.color.text, true);
        title.setGravity(Gravity.CENTER);
        title.setPadding(0, Ui.dp(this, 20), 0, Ui.dp(this, 6));
        column.addView(title);
        TextView message = Ui.text(this, getString(R.string.setup_message), 15, R.color.text_secondary, false);
        message.setGravity(Gravity.CENTER);
        column.addView(message, wide(0, 20));

        if (getPackageManager().hasSystemFeature(PackageManager.FEATURE_CAMERA_ANY)) {
            Button scan = Ui.button(this, R.string.scan_qr, true);
            scan.setOnClickListener(v -> startActivityForResult(new Intent(this, ScanActivity.class).putExtra(ScanActivity.LANGUAGE, language), REQUEST_SCAN));
            column.addView(scan, wide(0, 20));
        }

        EditText address = new EditText(this);
        address.setHint(R.string.setup_hint);
        address.setSingleLine(true);
        address.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        address.setImeOptions(EditorInfo.IME_ACTION_GO);
        address.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        address.setTextColor(Ui.color(this, R.color.text));
        address.setHintTextColor(Ui.color(this, R.color.text_secondary));
        address.setBackground(Ui.round(Ui.color(this, R.color.field), Ui.dp(this, 14)));
        address.setMinHeight(Ui.dp(this, 52));
        Ui.pad(address, this, 16, 10);
        Gateway previous = gateway != null ? gateway : Gateway.read(prefs().getString(KEY_GATEWAY, ""), BuildConfig.DEBUG);
        if (previous != null) address.setText(previous.display());
        column.addView(address, wide(0, 8));

        TextView error = Ui.text(this, "", 14, R.color.error, false);
        error.setVisibility(View.GONE);
        error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(error, wide(0, 8));

        Button connect = Ui.button(this, R.string.setup_connect, false);
        column.addView(connect, wide(8, 4));
        Button anyway = Ui.button(this, R.string.setup_anyway, false);
        anyway.setVisibility(View.GONE);
        column.addView(anyway, wide(0, 0));
        if (cancellable) {
            Button cancel = Ui.button(this, android.R.string.cancel, false);
            cancel.setOnClickListener(v -> cancelSetup());
            column.addView(cancel, wide(0, 0));
        }

        Gateway[] last = {previous};
        connector = chosen -> {
            anyway.setVisibility(View.GONE);
            if (chosen == null) { showError(error, getString(R.string.error_invalid)); return; }
            last[0] = chosen;
            address.setText(chosen.display());
            error.setVisibility(View.GONE);
            connect.setEnabled(false);
            connect.setText(R.string.setup_checking);
            GatewayHttp probe = new GatewayHttp(chosen, userAgent);
            io.execute(() -> {
                GatewayHttp.Probe result = null;
                try { result = probe.probe(); } catch (GatewayHttp.Failure unreachable) { /* reported below */ }
                GatewayHttp.Probe answer = result;
                foreground(() -> {
                    if (setup != scroll) return;
                    connect.setEnabled(true);
                    connect.setText(R.string.setup_connect);
                    if (answer == null && chosen.pin != null) {
                        showError(error, getString(R.string.error_wifi, chosen.display()));
                    } else if (answer == null) {
                        showError(error, getString(R.string.error_unreachable, chosen.display()));
                        anyway.setVisibility(View.VISIBLE);
                        anyway.setOnClickListener(v -> useGateway(chosen));
                    } else if (answer == GatewayHttp.Probe.NOT_THREEBOT) {
                        showError(error, getString(R.string.error_not_threebot));
                    } else {
                        useGateway(chosen);
                    }
                });
            });
        };
        Runnable check = () -> {
            String typed = address.getText().toString();
            // The address a scanned code filled in keeps its certificate.
            Gateway chosen = last[0] != null && last[0].display().equals(typed.trim()) ? last[0] : Gateway.read(typed, BuildConfig.DEBUG);
            connector.connect(chosen);
        };
        connect.setOnClickListener(v -> check.run());
        address.setOnEditorActionListener((v, action, event) -> {
            boolean enter = event != null && event.getKeyCode() == KeyEvent.KEYCODE_ENTER && event.getAction() == KeyEvent.ACTION_DOWN;
            if (action == EditorInfo.IME_ACTION_GO || enter) { if (connect.isEnabled()) check.run(); return true; }
            return false;
        });

        setup = scroll;
        stage.addView(scroll, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (!cancellable) address.requestFocus();
        applyBars();
        updateHandle();
        updateBack();
    }

    private LinearLayout.LayoutParams wide(int topDp, int bottomDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = Ui.dp(this, topDp);
        params.bottomMargin = Ui.dp(this, bottomDp);
        return params;
    }

    private static void showError(TextView view, String message) {
        view.setText(message);
        view.setVisibility(View.VISIBLE);
    }

    private void hideSetup() {
        if (setup == null) return;
        stage.removeView(setup);
        setup = null;
        connector = null;
        if (getCurrentFocus() != null) getSystemService(android.view.inputmethod.InputMethodManager.class)
            .hideSoftInputFromWindow(root.getWindowToken(), 0);
        applyBars();
        updateHandle();
        updateBack();
    }

    private void cancelSetup() {
        hideSetup();
        confirmShare();
        deliverShare();
    }

    private void useGateway(Gateway chosen) {
        if (gateway != null && !chosen.same(gateway)) push.leave();
        prefs().edit().putString(KEY_GATEWAY, chosen.address()).apply();
        boolean same = chosen.same(gateway) && web != null;
        String target = pendingLink != null ? chosen.appLink(pendingLink) : null;
        pendingLink = null;
        if (!same) {
            destroyWeb();
            sheet.reset();
            // Text confirmed for the old gateway is asked about again for the new one.
            cancelShareWork();
            dismissShareDialog();
            gateway = chosen;
            browserSignIn.hide();
            signInHere = false;
            http = new GatewayHttp(chosen, userAgent);
            share.setGateway(chosen.origin);
        }
        hideSetup();
        if (!same) setLanguage(null);
        if (same) {
            if (target != null) load(target);
            else deliverShare();
        } else {
            startWeb(target);
            push.sync();
        }
        confirmShare();
    }

    /** What the connect screen does with an address: check it, then save it. */
    private interface Connector { void connect(Gateway chosen); }

    /** A phone's own camera or the web page opened {@code threebot://connect}: another app's word, so it only asks. */
    private void connectFromLink(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0
            || !Intent.ACTION_VIEW.equals(intent.getAction()) || !Gateway.isConnectLink(intent.getDataString())) return;
        Gateway found = Gateway.connectLink(intent.getDataString());
        if (found == null) toast(R.string.connect_bad_link);
        // Already connected to it, perhaps with a paired certificate that a link can't carry.
        else if (gateway == null || !found.origin.equals(gateway.origin)) askToConnect(found, true);
    }

    /** Names the computer, and the one it replaces, before anything is contacted or saved. */
    private void askToConnect(Gateway found, boolean fromLink) {
        if (connectDialog != null) connectDialog.dismiss();
        StringBuilder message = new StringBuilder(found.display());
        if (found.pin != null) message.append("\n\n").append(getString(R.string.connect_code, found.pinCode()));
        if (gateway != null && !found.same(gateway)) message.append("\n\n").append(getString(R.string.connect_replaces, gateway.display()));
        message.append("\n\n").append(getString(fromLink ? R.string.connect_from_link : R.string.connect_check));
        connectDialog = new AlertDialog.Builder(this)
            .setTitle(R.string.connect_title)
            .setMessage(message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.setup_connect, (d, w) -> {
                if (setup == null) showSetup(gateway != null && web != null);
                connector.connect(found);
            })
            .setOnDismissListener(d -> { if (connectDialog == d) connectDialog = null; })
            .show();
    }

    private void forgetGateway() {
        if (gateway == null) return;
        new AlertDialog.Builder(this)
            .setTitle(getString(R.string.forget_title, gateway.display()))
            .setMessage(R.string.forget_message)
            .setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.forget_confirm, (d, w) -> {
                Future<?> silenced = push.leave();
                prefs().edit().remove(KEY_GATEWAY).apply();
                endSession(silenced);
                // One gateway at a time: its session and stored data go with it.
                CookieManager.getInstance().removeAllCookies(null);
                CookieManager.getInstance().flush();
                WebStorage.getInstance().deleteAllData();
                if (web != null) web.clearCache(true);
                destroyWeb();
                sheet.reset();
                stopDownloads();
                gateway = null;
                http = null;
                browserSignIn.hide();
                cancelShareWork();
                dismissShareDialog();
                share.forget();
                setLanguage(null);
                showSetup(false);
            })
            .show();
    }

    /** Ends this app's own session on the gateway too, if it has one. Best effort: the cookies are deleted either way. */
    private void endSession(Future<?> silenced) {
        GatewayHttp client = http;
        String cookie = cookie("/api/logout");
        if (client == null || cookie == null) return;
        new Thread(() -> {
            // Stopping the notifications still needs the session.
            try { silenced.get(20, TimeUnit.SECONDS); } catch (Exception late) { /* the gateway drops them when a push bounces */ }
            try { client.get("/api/logout", cookie, "application/json"); } catch (GatewayHttp.Failure offline) { /* it ends by itself */ }
        }, "sign-out").start();
    }

    // ---- Signing in through the browser --------------------------------------------------------------

    /** The browser's answer. Any app can send this too, so what it holds is only text to check. */
    private void receiveSignIn(Intent intent) {
        if (intent == null || (intent.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0 || !SignIn.ACTION.equals(intent.getAction())) return;
        String k, d;
        try { k = intent.getStringExtra("k"); d = intent.getStringExtra("d"); } catch (RuntimeException unreadable) { return; }
        browserSignIn.receive(k, d);
    }

    /** The sign-in screen came or went. */
    void panelChanged() {
        if (browserSignIn.showing() && progress != null) progress.setVisibility(View.GONE);
        applyBars();
        updateHandle();
        updateBack();
    }

    /** The provider's page inside the app after all: fine for a PIN or GitHub, refused by Google. */
    void signInHere() {
        signInHere = true;
        // The page's own saved copy answers every other address, so only this one reaches the provider.
        load(gateway.origin + "/login?next=%2F");
    }

    void signedIn() {
        hideSetup();
        load(web != null && gateway.owns(web.getUrl()) ? web.getUrl() : gateway.origin + "/");
    }

    // ---- The page ------------------------------------------------------------------------------------

    @SuppressLint("SetJavaScriptEnabled")
    private void startWeb(String url) {
        destroyWeb();
        web = new WebView(Language.phone(this, super.getResources()));
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        // Voice replies play without a second tap.
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setGeolocationEnabled(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(true);
        // Popups (Connect Apps) need a tap, as in a browser.
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setUserAgentString(userAgent);
        CookieManager.getInstance().setAcceptCookie(true);
        web.setWebViewClient(new PageClient());
        web.setWebChromeClient(new PageChrome());
        web.setDownloadListener(this::download);
        web.setOverScrollMode(View.OVER_SCROLL_NEVER);
        stage.addView(web, 0, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));

        progress = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progress.setMax(100);
        progress.setProgressTintList(android.content.res.ColorStateList.valueOf(Ui.color(this, R.color.accent)));
        progress.setVisibility(View.GONE);
        stage.addView(progress, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, Ui.dp(this, 3), Gravity.TOP));

        handle = buildHandle();
        stage.addView(handle, new FrameLayout.LayoutParams(Ui.dp(this, 28), Ui.dp(this, 88), Gravity.END | Gravity.CENTER_VERTICAL));

        pageColor = null;
        pageLoading = true;
        signingIn = false;
        advancePage();
        applyBars();
        web.loadUrl(url != null && gateway.owns(url) ? url : gateway.origin + "/");
        updateHandle();
        updateBack();
    }

    private void destroyWeb() {
        hideFailure();
        pageLoading = false;
        advancePage();
        if (progress != null) { stage.removeView(progress); progress = null; }
        if (handle != null) { stage.removeView(handle); handle = null; }
        if (web == null) return;
        WebView old = web;
        web = null;
        stage.removeView(old);
        old.stopLoading();
        old.setWebChromeClient(null);
        old.setWebViewClient(new WebViewClient());
        old.destroy();
        pageColor = null;
        updateBack();
    }

    /** A slim tab on the right edge, away from the page's own left-edge back swipe, that opens the Bot directory. */
    private View buildHandle() {
        FrameLayout target = new FrameLayout(this);
        target.setContentDescription(getString(R.string.bots_handle));
        target.setFocusable(true);
        target.setClickable(true);
        View pill = new View(this);
        pill.setBackground(Ui.round(0x80888890, Ui.dp(this, 3)));
        FrameLayout.LayoutParams pillSize = new FrameLayout.LayoutParams(Ui.dp(this, 5), Ui.dp(this, 44), Gravity.END | Gravity.CENTER_VERTICAL);
        pillSize.setMarginEnd(Ui.dp(this, 4));
        target.addView(pill, pillSize);
        target.setOnClickListener(v -> openSheet());
        return target;
    }

    /** The page moved, or a native screen covers it: the Bot directory's tab and the notifications follow. */
    private void updateHandle() {
        push.page(gateway, web != null && setup == null && failure == null && !browserSignIn.showing() ? web.getUrl() : null);
        if (handle == null) return;
        boolean show = web != null && setup == null && failure == null && !browserSignIn.showing() && !imeVisible && gateway != null && gateway.owns(web.getUrl());
        handle.setVisibility(show ? View.VISIBLE : View.GONE);
    }

    private void openSheet() {
        if (gateway != null && !isFinishing()) sheet.show();
    }

    void load(String url) {
        if (gateway == null || !gateway.owns(url)) return;
        hideFailure();
        if (web == null) startWeb(url); else web.loadUrl(url);
    }

    private void retry() {
        hideFailure();
        if (web == null) { startWeb(null); return; }
        String url = web.getUrl();
        web.loadUrl(gateway.owns(url) ? url : gateway.origin + "/");
    }

    private void openInBrowser() {
        if (gateway == null) return;
        String url = web != null && gateway.owns(web.getUrl()) ? web.getUrl() : gateway.origin + "/";
        openExternal(url);
    }

    private boolean goBackNow() {
        if (setup != null && gateway != null && web != null) { cancelSetup(); return true; }
        if (setup == null && browserSignIn.showing()) return browserSignIn.back();
        if (failure != null && web != null && web.canGoBack()) { hideFailure(); web.goBack(); return true; }
        if (web != null && setup == null && web.canGoBack()) { web.goBack(); return true; }
        return false;
    }

    private void goBack() { goBackNow(); updateBack(); }

    /** Android 12 and older only: from Android 13 the OnBackInvokedCallback above handles Back (enableOnBackInvokedCallback). */
    @SuppressLint("GestureBackNavigation")
    @SuppressWarnings("deprecation")
    @Override public void onBackPressed() {
        if (!goBackNow()) super.onBackPressed();
    }

    /** Android 13+: claim Back only while the page or setup can use it, so the system's own back animation works otherwise. */
    private void updateBack() {
        if (Build.VERSION.SDK_INT < 33 || backCallback == null) return;
        boolean want = (setup != null && gateway != null && web != null)
            || (setup == null && (browserSignIn.showing() ? browserSignIn.cancellable() : web != null && web.canGoBack()));
        if (want == backRegistered) return;
        if (want) getOnBackInvokedDispatcher().registerOnBackInvokedCallback(OnBackInvokedDispatcher.PRIORITY_DEFAULT, backCallback);
        else getOnBackInvokedDispatcher().unregisterOnBackInvokedCallback(backCallback);
        backRegistered = want;
    }

    // ---- Failures and connectivity -------------------------------------------------------------------

    private void watchNetwork() {
        ConnectivityManager connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity == null) return;
        networkCallback = new ConnectivityManager.NetworkCallback() {
            @Override public void onAvailable(Network network) {
                foreground(() -> { if (failure != null && offlineFailure) retry(); });
            }
        };
        try { connectivity.registerDefaultNetworkCallback(networkCallback); } catch (RuntimeException unavailable) { networkCallback = null; }
    }

    private boolean offline() {
        ConnectivityManager connectivity = getSystemService(ConnectivityManager.class);
        if (connectivity == null) return false;
        Network network = connectivity.getActiveNetwork();
        NetworkCapabilities caps = network == null ? null : connectivity.getNetworkCapabilities(network);
        return caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET);
    }

    private void showFailure(String failedUrl, int errorCode) {
        if (web == null || setup != null) return;
        hideFailure();
        advancePage();
        lastError = errorCode;
        String host = Uri.parse(failedUrl == null ? gateway.origin : failedUrl).getHost();
        if (host == null) host = gateway.display();
        offlineFailure = offline();
        String title, message;
        if (offlineFailure) {
            title = getString(R.string.failure_offline_title);
            message = getString(R.string.failure_offline);
        } else {
            title = getString(R.string.failure_title);
            switch (errorCode) {
                case WebViewClient.ERROR_HOST_LOOKUP: case WebViewClient.ERROR_CONNECT: case WebViewClient.ERROR_TIMEOUT:
                case WebViewClient.ERROR_IO: case WebViewClient.ERROR_PROXY_AUTHENTICATION:
                    message = getString(R.string.failure_unreachable, host); break;
                case WebViewClient.ERROR_FAILED_SSL_HANDSHAKE:
                    message = getString(R.string.failure_ssl, host); break;
                default:
                    message = getString(R.string.failure_other, host);
            }
        }
        LinearLayout column = new LinearLayout(this);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        column.setBackgroundColor(Ui.color(this, R.color.background));
        column.setClickable(true);
        Ui.pad(column, this, 32, 32);
        TextView heading = Ui.text(this, title, 22, R.color.text, true);
        heading.setGravity(Gravity.CENTER);
        heading.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        column.addView(heading, wide(0, 8));
        TextView body = Ui.text(this, message, 15, R.color.text_secondary, false);
        body.setGravity(Gravity.CENTER);
        column.addView(body, wide(0, 24));
        Button again = Ui.button(this, R.string.retry, true);
        again.setOnClickListener(v -> retry());
        column.addView(again, wide(0, 4));
        Button change = Ui.button(this, R.string.change_server, false);
        change.setOnClickListener(v -> showSetup(true));
        column.addView(change, wide(0, 0));
        Button browser = Ui.button(this, R.string.open_browser, false);
        browser.setOnClickListener(v -> openInBrowser());
        column.addView(browser, wide(0, 0));
        failure = column;
        stage.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        if (progress != null) progress.setVisibility(View.GONE);
        applyBars();
        updateHandle();
    }

    private void hideFailure() {
        if (failure == null) return;
        stage.removeView(failure);
        failure = null;
        offlineFailure = false;
        applyBars();
        updateHandle();
    }

    // ---- Links that leave the app, new windows, downloads -------------------------------------------

    private void openExternal(String url) {
        String action = Policy.externalAction(Policy.scheme(url));
        if (action == null) return;
        Intent intent = new Intent(action, Uri.parse(url));
        if (Intent.ACTION_VIEW.equals(action)) intent.addCategory(Intent.CATEGORY_BROWSABLE);
        try { startActivity(intent); } catch (ActivityNotFoundException | SecurityException none) { toast(R.string.no_app); }
    }

    private void route(Policy.Decision decision, String url) {
        switch (decision) {
            case ALLOW: case LOAD_IN_MAIN: load(url); break;
            case EXTERNAL: openExternal(url); break;
            default:
                if ("blob".equals(Policy.scheme(url)) || "data".equals(Policy.scheme(url))) toast(R.string.download_unsupported);
        }
    }

    private void closePopup(WebView popup) {
        if (!popups.remove(popup)) return;
        popup.stopLoading();
        popup.setWebViewClient(new WebViewClient());
        popup.destroy();
    }

    private void download(String url, String agent, String disposition, String mime, long length) {
        String scheme = Policy.scheme(url);
        if (scheme.equals("blob")) { savePageFile(url); return; }
        boolean fetchable = scheme.equals("https") || scheme.equals("http");
        if (!fetchable) { toast(R.string.download_unsupported); return; }
        if (gateway == null || !gateway.owns(url)) { openExternal(url); return; }
        String name = URLUtil.guessFileName(url, disposition, mime);
        if (gateway.pin != null) { downloadPinned(url, name, mime); return; }
        try {
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null) request.addRequestHeader("Cookie", cookie);
            request.addRequestHeader("User-Agent", agent != null ? agent : userAgent);
            if (mime != null) request.setMimeType(mime);
            request.setTitle(name);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            if (Build.VERSION.SDK_INT >= 29) request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, name);
            else request.setDestinationInExternalFilesDir(this, Environment.DIRECTORY_DOWNLOADS, name);
            downloads.add(getSystemService(DownloadManager.class).enqueue(request));
            Toast.makeText(this, getString(R.string.download_started, name), Toast.LENGTH_SHORT).show();
        } catch (RuntimeException failed) {
            toast(R.string.download_failed);
        }
    }

    /** A file the page built itself. Only the gateway's own page is asked, and only for an address of its own. */
    private void savePageFile(String url) {
        if (web == null || gateway == null || !gateway.owns(url.substring("blob:".length()))) { toast(R.string.download_unsupported); return; }
        int run = Downloads.run();
        PageSave[] started = new PageSave[1];
        started[0] = PageSave.start(this, web, gateway, url, name -> {
            pageSaves.remove(started[0]);
            if (!Downloads.stopped(run)) saved(name, R.string.download_unsupported);
        });
        pageSaves.add(started[0]);
    }

    /** Android's download service can't know this computer's certificate, so the app fetches the file itself. */
    private void downloadPinned(String url, String name, String mime) {
        GatewayHttp client = http;
        String path = url.substring(url.indexOf('/', url.indexOf("://") + 3));
        String cookie = CookieManager.getInstance().getCookie(url);
        Toast.makeText(this, getString(R.string.download_started, name), Toast.LENGTH_SHORT).show();
        int run = Downloads.run();
        // Its own thread, as it may take minutes, and the app's few are for the Bot list and sign-in checks.
        new Thread(() -> {
            Downloads out = null;
            String done = null;
            try {
                out = Downloads.create(getApplicationContext(), run, name, mime);
                if (client.copy(path, cookie, out)) { out.finish(); done = name; }
            } catch (java.io.IOException | GatewayHttp.Failure failed) { /* reported below */ }
            finally { if (out != null) out.discard(); }
            String result = done;
            if (!Downloads.stopped(run)) foreground(() -> saved(result, R.string.download_failed));
        }, "download").start();
    }

    private void saved(String name, int failure) {
        if (name == null) toast(failure);
        else if (!destroyed) Toast.makeText(this, getString(R.string.download_saved, name), Toast.LENGTH_LONG).show();
    }

    /** Stops this run's gateway downloads that haven't finished; finished files stay in Downloads. */
    private void stopDownloads() {
        Downloads.stopAll();
        if (downloads.isEmpty()) return;
        long[] ids = new long[downloads.size()];
        for (int i = 0; i < ids.length; i++) ids[i] = downloads.get(i);
        downloads.clear();
        DownloadManager manager = getSystemService(DownloadManager.class);
        background(() -> {
            DownloadManager.Query unfinished = new DownloadManager.Query().setFilterById(ids)
                .setFilterByStatus(DownloadManager.STATUS_PENDING | DownloadManager.STATUS_RUNNING | DownloadManager.STATUS_PAUSED);
            try (Cursor cursor = manager.query(unfinished)) {
                int column = cursor == null ? -1 : cursor.getColumnIndex(DownloadManager.COLUMN_ID);
                while (column >= 0 && cursor.moveToNext()) manager.remove(cursor.getLong(column));
            } catch (RuntimeException ignored) { /* the download service is unavailable */ }
        });
    }

    // ---- Files and camera ----------------------------------------------------------------------------

    private boolean chooseFiles(ValueCallback<Uri[]> callback, WebChromeClient.FileChooserParams params) {
        // A picker left open (or never answered) would block the next one: always answer the old callback.
        finishFiles(null);
        fileCallback = callback;
        List<String> types = Page.mimeTypes(params.getAcceptTypes(), ext -> MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext));
        boolean multiple = params.getMode() == WebChromeClient.FileChooserParams.MODE_OPEN_MULTIPLE;
        if (params.isCaptureEnabled() && Page.imagesOnly(types)) {
            if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) { if (startCamera()) return true; }
            else {
                // The app declares the camera for scanning, and Android then wants it allowed before the camera app may be opened too.
                cameraFallback = () -> pickFiles(types, multiple);
                requestPermissions(new String[]{Manifest.permission.CAMERA}, REQUEST_CAMERA_ACCESS);
                return true;
            }
        }
        return pickFiles(types, multiple);
    }

    private boolean pickFiles(List<String> types, boolean multiple) {
        Intent pick = new Intent(Intent.ACTION_GET_CONTENT).addCategory(Intent.CATEGORY_OPENABLE);
        if (types.size() == 1) pick.setType(types.get(0));
        else {
            pick.setType("*/*");
            if (!types.isEmpty()) pick.putExtra(Intent.EXTRA_MIME_TYPES, types.toArray(new String[0]));
        }
        if (multiple) pick.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        try {
            startActivityForResult(pick, REQUEST_FILES);
        } catch (ActivityNotFoundException none) {
            finishFiles(null);
            toast(R.string.picker_failed);
        }
        return true;
    }

    private boolean startCamera() {
        File directory = CaptureProvider.directory(this);
        if (!directory.isDirectory() && !directory.mkdirs()) return false;
        String name = "photo-" + System.currentTimeMillis() + ".jpg";
        captureFile = new File(directory, name);
        captureUri = CaptureProvider.uri(this, name);
        Intent camera = new Intent(MediaStore.ACTION_IMAGE_CAPTURE);
        camera.putExtra(MediaStore.EXTRA_OUTPUT, captureUri);
        camera.setClipData(ClipData.newRawUri("", captureUri));
        camera.addFlags(Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_READ_URI_PERMISSION);
        try {
            startActivityForResult(camera, REQUEST_CAMERA);
            return true;
        } catch (ActivityNotFoundException | SecurityException none) {
            captureUri = null;
            captureFile = null;
            return false;
        }
    }

    private void finishFiles(Uri[] files) {
        if (fileCallback == null) return;
        ValueCallback<Uri[]> callback = fileCallback;
        fileCallback = null;
        callback.onReceiveValue(files);
    }

    @SuppressWarnings("deprecation")
    @Override protected void onActivityResult(int request, int result, Intent data) {
        super.onActivityResult(request, result, data);
        if (request == REQUEST_FILES) {
            List<Uri> picked = new ArrayList<>();
            if (result == RESULT_OK && data != null) {
                ClipData clip = data.getClipData();
                if (clip != null) for (int i = 0; i < clip.getItemCount(); i++) if (clip.getItemAt(i).getUri() != null) picked.add(clip.getItemAt(i).getUri());
                if (picked.isEmpty() && data.getData() != null) picked.add(data.getData());
            }
            finishFiles(picked.isEmpty() ? null : picked.toArray(new Uri[0]));
        } else if (request == REQUEST_CAMERA) {
            boolean taken = result == RESULT_OK && captureFile != null && captureFile.length() > 0;
            if (!taken && captureFile != null && captureFile.exists() && !captureFile.delete()) captureFile.deleteOnExit();
            finishFiles(taken ? new Uri[]{captureUri} : null);
            captureUri = null;
            captureFile = null;
        } else if (request == REQUEST_SCAN && data != null) {
            Gateway found = Gateway.pairing(data.getStringExtra(ScanActivity.ADDRESS));
            int problem = data.getIntExtra(ScanActivity.PROBLEM, 0);
            if (result == RESULT_OK && found != null) askToConnect(found, false);
            else if (problem != 0) Toast.makeText(this, problem, Toast.LENGTH_LONG).show();
        }
    }

    // ---- Microphone ----------------------------------------------------------------------------------

    private void askMicrophone(PermissionRequest request) {
        String[] resources = request.getResources();
        boolean audioOnly = resources.length > 0;
        for (String resource : resources) audioOnly &= PermissionRequest.RESOURCE_AUDIO_CAPTURE.equals(resource);
        // Only the gateway's own page may use the microphone; frames from other sites and the camera are refused.
        if (gateway == null || !audioOnly || !gateway.owns(request.getOrigin().toString())) { request.deny(); return; }
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) { request.grant(resources); return; }
        if (micRequest != null) micRequest.deny();
        micRequest = request;
        requestPermissions(new String[]{Manifest.permission.RECORD_AUDIO}, REQUEST_MIC);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        if (push.permissionResult(request)) return;
        if (request == REQUEST_CAMERA_ACCESS && cameraFallback != null) {
            Runnable fallback = cameraFallback;
            cameraFallback = null;
            if (fileCallback != null && !(results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED && startCamera())) fallback.run();
            return;
        }
        if (request != REQUEST_MIC || micRequest == null) return;
        PermissionRequest pending = micRequest;
        micRequest = null;
        if (results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED) pending.grant(pending.getResources());
        else {
            pending.deny();
            if (!shouldShowRequestPermissionRationale(Manifest.permission.RECORD_AUDIO)) toast(R.string.mic_denied);
        }
    }

    // ---- Shared from other apps ----------------------------------------------------------------------

    private void receiveShare(String text, SharedFiles files) {
        shareReads++;
        cancelShareWork();
        dismissShareDialog();
        share.receive(text, files);
    }

    /** Names and sizes come from the sharing app, which may be slow, so they are asked for in the background. */
    private void receiveFiles(String text, List<Uri> uris) {
        int read = ++shareReads;
        new Thread(() -> {
            SharedFiles files = SharedFiles.describe(getApplicationContext(), uris);
            foreground(() -> {
                if (read != shareReads) return;
                boolean some = files.sendable();
                if (!some) toast(R.string.share_unreadable);
                if (!some && text == null) return;
                receiveShare(text, some ? files : null);
                confirmShare();
            });
        }, "share").start();
    }

    private void advancePage() {
        pageId++;
        cancelShareTimer();
        if (share.isPosting()) cancelSharePost();
        share.setPage(pageId);
    }

    private boolean pageReady() {
        return resumed && !destroyed && web != null && gateway != null && http != null
            && setup == null && failure == null && !browserSignIn.showing() && !pageLoading
            && gateway.owns(web.getUrl());
    }

    private void confirmShare() {
        ShareState.Prompt prompt = share.pendingPrompt();
        if (prompt == null || gateway == null || setup != null || isFinishing() || destroyed) return;
        if (shareDialog != null && shareDialog.isShowing()) {
            if (prompt.sameQuestion(shareDialogPrompt)) return;
            // Newer text (or another gateway) replaces the question on screen.
            dismissShareDialog();
        }
        Runnable decline = () -> share.decline(prompt.shareId);
        shareDialogPrompt = prompt;
        AlertDialog dialog = new AlertDialog.Builder(this)
            .setTitle(R.string.share_title)
            .setMessage(getString(prompt.files == null ? R.string.share_message : R.string.share_files_message, gateway.display()) + "\n\n" + prompt.preview)
            .setNegativeButton(android.R.string.cancel, (d, w) -> decline.run())
            .setOnCancelListener(d -> decline.run())
            .setPositiveButton(R.string.share_send, (d, w) -> {
                if (share.confirm(prompt.shareId, prompt.gateway)) deliverShare();
            })
            .create();
        dialog.setOnDismissListener(d -> {
            if (shareDialog == d) {
                shareDialog = null;
                shareDialogPrompt = null;
            }
        });
        shareDialog = dialog;
        dialog.show();
    }

    private void dismissShareDialog() {
        AlertDialog open = shareDialog;
        shareDialog = null;
        shareDialogPrompt = null;
        if (open != null && open.isShowing()) open.dismiss();
    }

    private void cancelShareTimer() {
        if (shareTimer == null) return;
        main.removeCallbacks(shareTimer);
        shareTimer = null;
    }

    private void cancelSharePost() {
        if (shareTimeout != null) {
            main.removeCallbacks(shareTimeout);
            shareTimeout = null;
        }
        if (sharePort != null) {
            try { sharePort.close(); } catch (RuntimeException ignored) { }
            sharePort = null;
        }
        handing = null;
    }

    private void cancelShareWork() {
        cancelShareTimer();
        cancelSharePost();
    }

    /** Waits for a loaded gateway page whose session is signed in, then hands the text over. */
    private void deliverShare() {
        if (!pageReady()) return;
        ShareState.Attempt check = share.beginCheck(gateway.origin, pageId);
        if (check != null) runShareCheck(check);
    }

    private void shareInteraction() {
        if (!pageReady()) return;
        ShareState.Retry retry = share.onInteraction(gateway.origin, pageId);
        if (retry != null) scheduleShareRetry(retry);
    }

    private void runShareCheck(ShareState.Attempt check) {
        cancelShareTimer();
        GatewayHttp client = http;
        if (client == null) {
            share.pauseIfActive(check);
            return;
        }
        String cookie = cookie("/api/session");
        background(() -> {
            boolean signedIn;
            try { signedIn = client.signedIn(cookie); } catch (GatewayHttp.Failure failed) { signedIn = false; }
            boolean ready = signedIn;
            foreground(() -> {
                if (!pageReady()) {
                    share.pauseIfActive(check);
                    return;
                }
                ShareState.CheckOutcome outcome = share.onCheckResult(check, ready, gateway.origin, pageId);
                if (outcome.kind == ShareState.CheckOutcome.Kind.IGNORED) return;
                if (outcome.kind == ShareState.CheckOutcome.Kind.SETTLE) {
                    scheduleSharePost(outcome.handoff);
                } else {
                    if (outcome.showSignInNotice) toast(R.string.share_sign_in);
                    if (outcome.retry != null) scheduleShareRetry(outcome.retry);
                }
            });
        });
    }

    private void scheduleShareTimer(Runnable action, long delayMs) {
        cancelShareTimer();
        Runnable task = () -> { shareTimer = null; action.run(); };
        shareTimer = task;
        main.postDelayed(task, delayMs);
    }

    private void scheduleShareRetry(ShareState.Retry retry) {
        scheduleShareTimer(() -> {
            if (!pageReady()) { share.pauseIfActive(retry.attempt); return; }
            ShareState.Attempt check = share.beginRetry(retry.attempt, gateway.origin, pageId);
            if (check != null) runShareCheck(check);
        }, retry.delayMs);
    }

    private void scheduleSharePost(ShareState.Attempt handoff) {
        scheduleShareTimer(() -> postShare(handoff), SHARE_SETTLE_MS);
    }

    private void postShare(ShareState.Attempt handoff) {
        if (!pageReady()) { share.pauseIfActive(handoff); return; }
        if (!share.beginPost(handoff, gateway.origin, pageId)) return;
        cancelSharePost();
        WebMessagePort[] ports = web.createWebMessageChannel();
        WebMessagePort ours = ports[0];
        SharedFiles files = (SharedFiles) handoff.files;
        long patience = files == null ? SHARE_TIMEOUT_MS : FILE_TIMEOUT_MS;
        Runnable timeout = new Runnable() {
            @Override public void run() {
                // Large files take as long as they take, while the page is still reading them.
                if (files != null && files.active(patience) && shareTimeout == this) main.postDelayed(this, patience);
                else if (finishSharePost(handoff)) shareFailed(handoff, R.string.share_no_answer);
            }
        };
        ours.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort port, WebMessage message) {
                if (!finishSharePost(handoff)) return;
                if (message != null && "ok".equals(message.getData())) toast(R.string.share_done);
                else shareFailed(handoff, files == null ? R.string.share_failed : R.string.share_files_failed);
            }
        }, main);
        sharePort = ours;
        shareTimeout = timeout;
        handing = files;
        if (files != null) toast(R.string.share_preparing);
        // Delivered only if the page is on the gateway's exact origin.
        web.postWebMessage(new WebMessage(files == null ? Page.shareMessage(handoff.text) : files.message(handoff.text), new WebMessagePort[]{ports[1]}), Uri.parse(handoff.gateway));
        main.postDelayed(timeout, patience);
    }

    private boolean finishSharePost(ShareState.Attempt handoff) {
        String currentGateway = gateway == null ? null : gateway.origin;
        if (!share.finishPost(handoff, currentGateway, pageId)) return false;
        cancelSharePost();
        return true;
    }

    private void shareFailed(ShareState.Attempt handoff, int message) {
        if (destroyed || isFinishing()) return;
        AlertDialog.Builder dialog = new AlertDialog.Builder(this).setMessage(message);
        if (handoff.text.isEmpty()) dialog.setPositiveButton(android.R.string.ok, null);
        else dialog.setNegativeButton(android.R.string.cancel, null)
            .setPositiveButton(R.string.copy_text, (d, w) -> {
                getSystemService(ClipboardManager.class).setPrimaryClip(ClipData.newPlainText("Threebot", handoff.text));
                if (Build.VERSION.SDK_INT < 33) toast(R.string.copied);
            });
        dialog.show();
    }

    // ---- Used by the Bot directory -------------------------------------------------------------------

    Gateway gateway() { return gateway; }
    GatewayHttp http() { return http; }

    /** The Cookie header the page itself would send to a gateway path. Never logged. */
    String cookie(String path) {
        return gateway == null ? null : CookieManager.getInstance().getCookie(gateway.origin + path);
    }

    String updateVersion() { return update.available(); }

    String currentBot() { return web == null || gateway == null ? null : gateway.bot(web.getUrl()); }

    void openBot(String slug) {
        if (gateway == null) return;
        hideSetup();
        load(gateway.chat(slug));
    }

    void shareLink(String slug, String name) {
        if (gateway == null) return;
        Intent send = new Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, gateway.chat(slug));
        if (name != null) send.putExtra(Intent.EXTRA_TITLE, name);
        try { startActivity(Intent.createChooser(send, getString(R.string.share_link))); } catch (ActivityNotFoundException none) { toast(R.string.no_app); }
    }

    void menu(int id) {
        if (id == R.string.reload) retry();
        else if (id == R.string.update_available) update.open();
        else if (id == R.string.open_browser) openInBrowser();
        else if (id == R.string.sign_in_browser) browserSignIn.show(false);
        else if (id == R.string.change_server) showSetup(true);
        else if (id == R.string.forget_server) forgetGateway();
        else if (id == R.string.notifications) push.show();
    }

    void background(Runnable task) {
        try { io.execute(task); } catch (RuntimeException shutDown) { /* the activity is going away */ }
    }

    void foreground(Runnable task) {
        main.post(() -> { if (!destroyed) task.run(); });
    }

    private void toast(int message) {
        if (!destroyed) Toast.makeText(this, getString(message), Toast.LENGTH_SHORT).show();
    }

    // ---- WebView callbacks ---------------------------------------------------------------------------

    private final class PageClient extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (view != web) return true;
            String url = request.getUrl().toString();
            boolean mainFrame = request.isForMainFrame();
            if (mainFrame && push.link(gateway, view.getUrl(), url)) return true;
            // A server redirect keeps the tap that started it.
            if (mainFrame && !request.isRedirect()) lastGesture = request.hasGesture();
            boolean gesture = request.hasGesture() || (request.isRedirect() && lastGesture);
            if (mainFrame && Gateway.isSignIn(url) && !Gateway.isSignOut(url) && !signingIn && !signInHere && BrowserSignIn.available(gateway)) {
                // Google refuses to work in here, so the browser comes first.
                pageLoading = false;
                browserSignIn.show(true);
                return true;
            }
            if (mainFrame && Gateway.isSignIn(url) && !Gateway.isSignOut(url)) signingIn = true;
            Policy.Decision decision = Policy.decide(gateway, url, mainFrame, false, gesture, signingIn);
            if (decision == Policy.Decision.ALLOW) return false;
            if (decision == Policy.Decision.EXTERNAL) openExternal(url);
            return true;
        }

        /** The page reading a shared file: those addresses are never asked of the gateway. Anything else is only looked at. */
        @Override public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            if (SharedFiles.isRoute(request.getUrl())) return SharedFiles.respond(getApplicationContext(), gateway, handing, request);
            push.requested(request);
            return null;
        }

        @Override public void onPageStarted(WebView view, String url, Bitmap favicon) {
            if (view != web) return;
            pageLoading = true;
            advancePage();
            if (gateway.owns(url)) signingIn = false;
            if (progress != null) progress.setVisibility(View.VISIBLE);
            updateHandle();
        }

        @Override public void onPageCommitVisible(WebView view, String url) {
            if (view == web && failure != null && !offlineFailure) hideFailure();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view != web) return;
            pageLoading = false;
            if (progress != null) progress.setVisibility(View.GONE);
            updateHandle();
            updateBack();
            watchTheme();
            deliverShare();
            push.loaded();
        }

        @Override public void doUpdateVisitedHistory(WebView view, String url, boolean reload) {
            if (view != web) return;
            if (gateway.owns(url)) signInHere = false;
            updateHandle();
            updateBack();
            watchTheme();
            deliverShare();
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (view != web || !request.isForMainFrame()) return;
            if (error.getErrorCode() == ERROR_UNSUPPORTED_SCHEME) return;
            pageLoading = false;
            showFailure(request.getUrl().toString(), error.getErrorCode());
        }

        @SuppressLint("WebViewClientOnReceivedSslError")
        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            // The paired computer's own certificate, whose digest was in the code on its screen.
            if (view == web && gateway != null && gateway.pin != null && gateway.owns(error.getUrl())
                && gateway.trusts(SslCertificate.saveState(error.getCertificate()).getByteArray("x509-certificate"))) {
                handler.proceed();
                return;
            }
            // Never proceed past any other certificate error.
            handler.cancel();
            if (view == web && gateway != null && (gateway.owns(error.getUrl()) || error.getUrl().equals(view.getUrl()))) {
                showFailure(error.getUrl(), ERROR_FAILED_SSL_HANDSHAKE);
            }
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != web) { closePopup(view); return true; }
            // The page's process ended (memory pressure or a crash): start a fresh page where it was.
            String last = view.getUrl();
            web = null;
            stage.removeView(view);
            view.destroy();
            startWeb(last);
            return true;
        }
    }

    private final class PageChrome extends WebChromeClient {
        @Override public void onProgressChanged(WebView view, int value) {
            if (view == web && progress != null) progress.setProgress(value);
        }

        @Override public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (view != web) return false;
            return chooseFiles(callback, params);
        }

        @Override public void onPermissionRequest(PermissionRequest request) {
            askMicrophone(request);
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (request == micRequest) micRequest = null;
        }

        @Override public void onGeolocationPermissionsShowPrompt(String origin, GeolocationPermissions.Callback callback) {
            callback.invoke(origin, false, false);
        }

        /** A page opening a window: its first destination decides, as a navigation the person asked for. */
        @SuppressLint("SetJavaScriptEnabled")
        @Override public boolean onCreateWindow(WebView view, boolean dialog, boolean userGesture, Message result) {
            if (view != web || !userGesture || gateway == null) return false;
            WebView popup = new WebView(Language.phone(MainActivity.this, MainActivity.super.getResources()));
            popup.setWebViewClient(new WebViewClient() {
                boolean decided;

                void decide(WebView child, String url) {
                    if (decided || url == null || url.isEmpty() || url.equals("about:blank")) return;
                    decided = true;
                    child.stopLoading();
                    route(Policy.decide(gateway, url, true, true, true, false), url);
                    main.post(() -> closePopup(child));
                }

                @Override public boolean shouldOverrideUrlLoading(WebView child, WebResourceRequest request) {
                    decide(child, request.getUrl().toString());
                    return true;
                }

                @Override public void onPageStarted(WebView child, String url, Bitmap favicon) { decide(child, url); }
            });
            popups.add(popup);
            ((WebView.WebViewTransport) result.obj).setWebView(popup);
            result.sendToTarget();
            main.postDelayed(() -> closePopup(popup), 60_000);
            return true;
        }

        @Override public void onCloseWindow(WebView window) { closePopup(window); }

        @Override public boolean onJsAlert(WebView view, String url, String message, JsResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            new AlertDialog.Builder(MainActivity.this).setMessage(message)
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        // Memory's Forget asks with confirm().
        @Override public boolean onJsConfirm(WebView view, String url, String message, JsResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            new AlertDialog.Builder(MainActivity.this).setMessage(message)
                .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm())
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        // The sidebar names a new section with prompt().
        @Override public boolean onJsPrompt(WebView view, String url, String message, String defaultValue, JsPromptResult result) {
            if (!dialogsAllowed(view, url)) { result.cancel(); return true; }
            EditText input = new EditText(MainActivity.this);
            input.setSingleLine(true);
            if (defaultValue != null) input.setText(defaultValue);
            FrameLayout box = new FrameLayout(MainActivity.this);
            Ui.pad(box, MainActivity.this, 20, 4);
            box.addView(input);
            new AlertDialog.Builder(MainActivity.this).setMessage(message).setView(box)
                .setNegativeButton(android.R.string.cancel, (d, w) -> result.cancel())
                .setPositiveButton(android.R.string.ok, (d, w) -> result.confirm(input.getText().toString()))
                .setOnCancelListener(d -> result.cancel())
                .show();
            return true;
        }

        private boolean dialogsAllowed(WebView view, String url) {
            return view == web && gateway != null && gateway.owns(url) && !isFinishing() && !destroyed;
        }
    }
}
