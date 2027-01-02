package dev.threebot.mobile;

import android.annotation.SuppressLint;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Build;
import android.text.TextUtils;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.net.HttpURLConnection;
import java.net.URL;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * A slim bar above the page when GitHub has a newer stable Threebot.apk. Only for copies signed with
 * Threebot's own key and not installed by Google Play. Tapping it opens the download in the browser;
 * the app itself never downloads or installs anything.
 */
final class UpdateNotice {
    private static final String KEY_CHECKED = "checked", KEY_VERSION = "version", KEY_SNOOZED = "snoozed";
    private static final int TIMEOUT_MS = 15_000;

    private final MainActivity activity;
    private final FrameLayout root;
    private final View page;
    private final SharedPreferences prefs;
    private View bar;
    /** Whether this copy may ask at all. Worked out once, off the main thread. */
    private volatile Boolean eligible;

    /** Both views are children of the same frame: the bar takes its height from the top of the page. */
    UpdateNotice(MainActivity activity, FrameLayout root, View page) {
        this.activity = activity;
        this.root = root;
        this.page = page;
        prefs = activity.getSharedPreferences("update", Context.MODE_PRIVATE);
    }

    /** Called when the app comes to the front. Asks GitHub at most once a day, and never while offline. */
    void refresh() {
        activity.background(() -> {
            if (eligible == null) eligible = signedByThreebot(activity) && !fromPlay(activity);
            if (!eligible) return;
            long now = System.currentTimeMillis();
            ConnectivityManager network = activity.getSystemService(ConnectivityManager.class);
            if (Update.due(now, prefs.getLong(KEY_CHECKED, 0)) && network != null && network.getActiveNetwork() != null) {
                // Counted before asking, so a failure also waits a day.
                prefs.edit().putLong(KEY_CHECKED, now).apply();
                String version = latest();
                if (version != null) prefs.edit().putString(KEY_VERSION, version).apply();
            }
            activity.foreground(this::render);
        });
    }

    /** The newer version last seen on GitHub, or null. */
    String available() {
        String version = prefs.getString(KEY_VERSION, null);
        return Boolean.TRUE.equals(eligible) && Update.newer(version, BuildConfig.VERSION_CODE) ? version : null;
    }

    void open() {
        String version = available();
        if (version == null) return;
        Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(Update.download(version))).addCategory(Intent.CATEGORY_BROWSABLE);
        try { activity.startActivity(view); }
        catch (ActivityNotFoundException | SecurityException none) { Toast.makeText(activity, R.string.no_app, Toast.LENGTH_SHORT).show(); return; }
        snooze(Update.DAY_MS);
    }

    private void snooze(long duration) {
        prefs.edit().putLong(KEY_SNOOZED, System.currentTimeMillis() + duration).apply();
        render();
    }

    /** Shows, hides or repaints the bar. Main thread only. */
    void render() {
        if (bar != null) root.removeView(bar);
        bar = null;
        String version = available();
        boolean show = version != null && !Update.snoozed(System.currentTimeMillis(), prefs.getLong(KEY_SNOOZED, 0));
        int height = show ? Ui.dp(activity, 48) : 0;
        if (show) {
            bar = build(version);
            root.addView(bar, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, height, Gravity.TOP));
        }
        FrameLayout.LayoutParams params = (FrameLayout.LayoutParams) page.getLayoutParams();
        if (params.topMargin != height) {
            params.topMargin = height;
            page.setLayoutParams(params);
        }
    }

    private View build(String version) {
        LinearLayout row = new LinearLayout(activity);
        row.setGravity(Gravity.CENTER_VERTICAL);
        row.setBackgroundColor(Ui.color(activity, R.color.surface));
        TextView get = Ui.button(activity, R.string.update_available, false);
        get.setText(activity.getString(R.string.update_available, version));
        get.setTextSize(14);
        get.setSingleLine(true);
        get.setEllipsize(TextUtils.TruncateAt.END);
        get.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
        Ui.pad(get, activity, 20, 0);
        get.setOnClickListener(v -> open());
        row.addView(get, new LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.MATCH_PARENT, 1));
        TextView later = Ui.button(activity, R.string.update_later, false);
        later.setTextSize(14);
        later.setTextColor(Ui.color(activity, R.color.text_secondary));
        Ui.pad(later, activity, 20, 0);
        later.setOnClickListener(v -> snooze(Update.SNOOZE_MS));
        row.addView(later, new LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.MATCH_PARENT));
        return row;
    }

    /** The latest stable version that really has an APK, or null. Two HEAD requests that carry nothing about this phone. */
    private static String latest() {
        String version = Update.version(redirect(Update.LATEST));
        // GitHub redirects even when the release has no APK; the versioned address then answers 404.
        return version != null && redirect(Update.download(version)) != null ? version : null;
    }

    private static String redirect(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setRequestMethod("HEAD");
            connection.setInstanceFollowRedirects(false);
            connection.setUseCaches(false);
            connection.setConnectTimeout(TIMEOUT_MS);
            connection.setReadTimeout(TIMEOUT_MS);
            // Android's default names the phone model.
            connection.setRequestProperty("User-Agent", "Threebot");
            return connection.getResponseCode() == HttpURLConnection.HTTP_MOVED_TEMP ? connection.getHeaderField("Location") : null;
        } catch (IOException | RuntimeException unreachable) {
            return null;
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    @SuppressWarnings("deprecation") // GET_SIGNATURES and its field, only on Android 8
    @SuppressLint("PackageManagerGetSignatures") // one exact certificate is accepted, and this only decides whether to show a link
    private static boolean signedByThreebot(Context context) {
        try {
            PackageManager packages = context.getPackageManager();
            Signature[] signers;
            if (Build.VERSION.SDK_INT >= 28) {
                PackageInfo info = packages.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNING_CERTIFICATES);
                signers = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
            } else {
                signers = packages.getPackageInfo(context.getPackageName(), PackageManager.GET_SIGNATURES).signatures;
            }
            if (signers == null || signers.length != 1) return false;
            StringBuilder hex = new StringBuilder();
            for (byte b : MessageDigest.getInstance("SHA-256").digest(signers[0].toByteArray())) hex.append(String.format("%02x", b));
            return BuildConfig.SIGNING_CERT.contentEquals(hex);
        } catch (PackageManager.NameNotFoundException | NoSuchAlgorithmException impossible) {
            return false;
        }
    }

    @SuppressWarnings("deprecation") // getInstallerPackageName, only below Android 11
    private static boolean fromPlay(Context context) {
        PackageManager packages = context.getPackageManager();
        try {
            String installer = Build.VERSION.SDK_INT >= 30
                ? packages.getInstallSourceInfo(context.getPackageName()).getInstallingPackageName()
                : packages.getInstallerPackageName(context.getPackageName());
            return "com.android.vending".equals(installer);
        } catch (PackageManager.NameNotFoundException | IllegalArgumentException unknown) {
            return false;
        }
    }
}
