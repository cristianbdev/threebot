package dev.threebot.mobile;

import android.Manifest;
import android.app.Activity;
import android.app.NotificationManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Bitmap;
import android.net.ConnectivityManager;
import android.net.Uri;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.webkit.CookieManager;
import android.webkit.WebResourceRequest;
import java.util.HashSet;
import java.util.List;
import java.util.Objects;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.UnifiedPush;

/**
 * Push notifications. Google's push servers take the same standard Web Push the gateway already sends
 * to browsers, signed with that gateway's own key, so there is no Firebase project and no relay: the
 * phone asks Play services for an endpoint under that key and hands it to the gateway exactly as
 * Chrome would. A phone without Play services can use a UnifiedPush app (such as ntfy) instead.
 *
 * Everything that talks to the gateway or changes the registration runs on one thread, in order, so
 * leaving a gateway can never be overtaken by a registration with it. Requests carry the page's own
 * cookies, so password, Tailscale and Cloudflare Access sign-in work with no extra credential.
 */
@android.annotation.SuppressLint("ApplySharedPref") // written before going on: a push can arrive in a process Android ends right after
final class Push {
    enum Status { CHECKING, ON, OFF, BLOCKED, SIGNED_OUT, NO_SERVICE, OLD_GATEWAY, UNREACHABLE, FAILED }

    /** The screen the app shows: an activity for permission prompts, and the gateway page to tell. */
    interface Host {
        Activity activity();
        void runInPage(String script);
    }

    static final int REQUEST_PERMISSION = 41;
    private static final String TAG_OFF = "off:", KEY_RECORD = "record", KEY_ASKED = "asked", KEY_LEFT = "left";
    /** Turned off by the person; or by signing out, which a later sign-in lifts (once the session was seen to end). */
    private static final String OFF_USER = "user", OFF_SIGN_OUT = "sign-out", OFF_SIGNED_OUT = "signed-out";
    /** The gateway forgets what a phone shows after 30 seconds of silence (WATCHING_MS in server/push.mts). */
    private static final long REPORT_MS = 15_000;
    private static final long ASK_MS = 3_000;
    private static final long[] RETRY_MS = {3_000, 10_000, 30_000, 60_000};

    @android.annotation.SuppressLint("StaticFieldLeak") // the application context, which lives as long as the process
    private static Push shared;

    static synchronized Push get(Context context) {
        if (shared == null) shared = new Push(context.getApplicationContext());
        return shared;
    }

    private final Context context;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final ExecutorService work = Executors.newSingleThreadExecutor();

    private volatile Status status = Status.CHECKING;
    private volatile String problem = "";
    private volatile Host host;
    private volatile Notice.View view = Notice.View.NOTHING;
    private volatile boolean front, paged;
    /** The gateway says whether it holds this phone. Older ones don't. */
    private volatile boolean tells;
    private final AtomicBoolean queued = new AtomicBoolean();
    private Runnable listener;
    private PushSheet sheet;
    /** Only on the work thread: the push service was asked once in this process to confirm the endpoint. */
    private String confirmed;
    private String reported;
    private long reportedAt;
    private int retries;
    private final Runnable tick = this::tick, retry = this::sync;

    private Push(Context context) { this.context = context; }

    // ---- Hooks from the activity ---------------------------------------------------------------------

    void start(Host host) {
        this.host = host;
        work.execute(() -> Notices.channels(context));
    }

    void stop(Host host) {
        if (this.host != host) return;
        this.host = null;
        close();
    }

    /** Away with the notifications screen: a notice was tapped, or the colours or language it was drawn in changed. */
    void close() {
        if (sheet != null) sheet.dismiss();
        sheet = null;
    }

    /** The app speaks another language now: its channels in Android's settings follow. */
    void language() { work.execute(() -> Notices.channels(context)); }

    void resume() {
        front = true;
        retries = 0;
        check();
        main.removeCallbacks(tick);
        main.postDelayed(tick, REPORT_MS);
        look();
    }

    void pause() {
        front = false;
        main.removeCallbacks(tick);
        main.removeCallbacks(retry);
        look();
    }

    /** What the page shows now; null while a native screen covers it. */
    void page(Gateway gateway, String url) {
        paged = url != null;
        view = Notice.View.of(gateway, url);
        look();
    }

    /** The page finished loading, perhaps right after a sign-in. */
    void loaded() {
        if (status != Status.ON) sync();
        tell();
    }

    /** Every request the page makes passes here first, on a background thread. Signing out stops this phone's notices while its session still works. */
    void requested(WebResourceRequest request) {
        String url = request.getUrl().toString();
        if (!url.contains("/api/log")) return;
        Gateway gateway = gateway();
        if (gateway == null || !url.startsWith(gateway.origin + "/api/log")) return;
        String path = request.getUrl().getPath();
        if ("/api/logout".equals(path)) {
            // A picture or a video in a Bot's message can name this address too. That isn't the person signing out.
            if (PushRecord.media(request.getRequestHeaders())) return;
            try { leave(OFF_SIGN_OUT).get(4, TimeUnit.SECONDS); } catch (Exception slow) { /* it goes on; the push service forgets the phone anyway */ }
            // For the status: signed out, or off when the session outlives a sign-out.
            main.postDelayed(this::sync, 1_500);
        } else if ("/api/login".equals(path)) {
            main.postDelayed(this::sync, 1_500);
        }
    }

    /** {@code threebot://notifications} from the page's own Settings. */
    boolean link(Gateway gateway, String page, String url) {
        if (!"threebot://notifications".equals(url) || gateway == null || !gateway.owns(page)) return false;
        show();
        return true;
    }

    void show() {
        Host open = host;
        if (open == null) return;
        close();
        sheet = new PushSheet(open.activity(), this);
        check();
        sheet.show();
    }

    boolean permissionResult(int request) {
        if (request != REQUEST_PERMISSION) return false;
        sync();
        return true;
    }

    /** The page a tapped notice opens, or null when the intent isn't one or came from another gateway. */
    static String opened(Intent intent, Gateway gateway) {
        if (intent == null || gateway == null || !Notices.ACTION.equals(intent.getAction())) return null;
        if (!gateway.origin.equals(intent.getStringExtra(Notices.EXTRA_ORIGIN))) return null;
        return gateway.origin + Notice.route(intent.getStringExtra(Notices.EXTRA_PATH), null, null);
    }

    /**
     * Stops this phone's notices from the gateway it is registered with: Change server, Forget server
     * and sign-out. Call it while that gateway's cookies still exist. Nothing from it shows from here
     * on, whether or not it can be told.
     */
    Future<?> leave() { return leave(null); }

    /**
     * {@code off} also keeps it off. One write, under the lock every change of the registration takes:
     * a sync that was waiting for the gateway then finds out and stops (see {@link #still}).
     */
    private synchronized Future<?> leave(String off) {
        PushRecord left = record();
        Gateway gateway = off == null ? null : gateway();
        SharedPreferences.Editor edit = prefs().edit().remove(KEY_RECORD);
        if (left != null) edit.putStringSet(KEY_LEFT, with(left));
        // Turned off by the person: signing out and in again must not turn it back on.
        if (gateway != null && !OFF_USER.equals(off(gateway))) edit.putString(TAG_OFF + gateway.origin, off);
        edit.commit();
        setStatus(Status.CHECKING, "");
        String cookie = left == null ? null : cookie(left.origin);
        return work.submit(() -> {
            reported = null;
            Notices.clear(context);
            if (left != null) retire(left, cookie);
        });
    }

    // ---- The notifications screen --------------------------------------------------------------------

    Status status() { return status; }
    String problem() { return problem; }
    void listen(Runnable listener) { this.listener = listener; }
    /** Android reports a closed sheet late, when the next one may be listening already. */
    void unlisten(Runnable listener) { if (this.listener == listener) this.listener = null; }

    /** Try again, from the start. */
    void again() {
        retries = 0;
        synchronized (this) {
            PushRecord record = record();
            if (record != null) keep(record.trusted());
        }
        setStatus(Status.CHECKING, "");
        sync();
    }

    void turnOff() {
        leave(OFF_USER);
        sync();
    }

    void turnOn() {
        Gateway gateway = gateway();
        if (gateway == null) return;
        prefs().edit().remove(TAG_OFF + gateway.origin).commit();
        if (allowed()) { sync(); return; }
        Host open = host;
        if (open == null) return;
        // Android stops showing its prompt after a second refusal: its settings are the way then.
        if (Build.VERSION.SDK_INT >= 33 && (!prefs().getBoolean(KEY_ASKED, false) || open.activity().shouldShowRequestPermissionRationale(Manifest.permission.POST_NOTIFICATIONS))) ask(open);
        else openSettings();
    }

    void openSettings() {
        Host open = host;
        if (open == null) return;
        try { open.activity().startActivity(new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.getPackageName())); }
        catch (ActivityNotFoundException none) { /* every Android has this screen */ }
    }

    /** One push to this phone only. Answers on the main thread: null when it went out, otherwise why not. */
    void test(java.util.function.Consumer<String> answer) {
        work.execute(() -> {
            String why = "";
            PushRecord record = record();
            if (record != null && record.ready()) {
                try {
                    GatewayHttp.Response response = http(record.gateway).post("/api/push/test", cookie(record.origin), "{\"endpoint\":" + Json.quote(record.endpoint) + "}");
                    why = PushRecord.testProblem(response.text());
                    if (PushRecord.testRemoved(response.text())) drop(record.instance);
                } catch (GatewayHttp.Failure unreachable) { why = Notices.words(context).getString(R.string.push_unreachable); }
            }
            String result = why;
            // The gateway may have just let go of an endpoint the push service called gone: register again.
            if (result != null) check();
            main.post(() -> answer.accept(result));
        });
    }

    /** Android holds this app back, so notices can come late. */
    boolean restricted() {
        return Build.VERSION.SDK_INT >= 28 && context.getSystemService(android.app.ActivityManager.class).isBackgroundRestricted();
    }

    // ---- Registering ---------------------------------------------------------------------------------

    /** Sync, without saying "on" from before until the gateway has said it again. */
    private void check() {
        if (status == Status.ON) setStatus(Status.CHECKING, "");
        sync();
    }

    void sync() {
        main.removeCallbacks(retry);
        // One that waits covers them all: it reads everything when it starts.
        if (queued.compareAndSet(false, true)) work.execute(() -> { queued.set(false); syncNow(); });
    }

    private void syncNow() {
        Gateway gateway = gateway();
        PushRecord record = record();
        if (record != null && (gateway == null || !record.gateway.same(gateway))) { leave(); record = null; }
        if (record == null || record.ready()) retireLeft();
        if (gateway == null) return;
        String off = off(gateway);
        if (off != null && record != null) { leave(); record = null; }
        if (OFF_USER.equals(off)) { setStatus(Status.OFF, ""); return; }

        GatewayHttp.Response response;
        try {
            response = http(gateway).get("/api/push" + (record != null && record.ready() ? "?endpoint=" + Uri.encode(record.endpoint) : ""), cookie(gateway.origin), "application/json");
        } catch (GatewayHttp.Failure unreachable) { setStatus(Status.UNREACHABLE, ""); later(); return; }
        PushRecord.Support support;
        synchronized (this) {
            if (!still(gateway, off, record)) { sync(); return; }
            if (response.status == 404) { setStatus(Status.OLD_GATEWAY, ""); return; }
            if (response.status == 401 || response.status == 403 || (response.status >= 300 && response.status < 400)) {
                if (OFF_SIGN_OUT.equals(off)) prefs().edit().putString(TAG_OFF + gateway.origin, OFF_SIGNED_OUT).commit();
                setStatus(Status.SIGNED_OUT, "");
                return;
            }
            if (response.status != 200) { setStatus(Status.UNREACHABLE, ""); later(); return; }
            support = PushRecord.Support.parse(response.text());
            if (support == null) { setStatus(Status.OLD_GATEWAY, ""); return; }
            tells = support.registered || support.missing;
            // Still signed in right after a sign-out (Tailscale and Cloudflare Access do that): it stays off until turned on.
            if (OFF_SIGN_OUT.equals(off)) { setStatus(Status.OFF, ""); return; }
            if (off != null) prefs().edit().remove(TAG_OFF + gateway.origin).commit();
        }

        String distributor = distributor();
        if (distributor == null) { setStatus(Status.NO_SERVICE, ""); return; }
        if (!allowed()) {
            setStatus(Status.BLOCKED, "");
            Host open = host;
            // Asked once by itself: connected and signed in, to a gateway that can send, with the page on screen.
            if (Build.VERSION.SDK_INT >= 33 && open != null && !prefs().getBoolean(KEY_ASKED, false)) main.postDelayed(() -> {
                // Not over the address screen, when the person just left this gateway or is about to.
                if (front && paged && host == open && status == Status.BLOCKED && !prefs().getBoolean(KEY_ASKED, false)) ask(open);
            }, ASK_MS);
            return;
        }
        if (record == null || record.spent(support)) {
            PushRecord next;
            synchronized (this) {
                if (!still(gateway, null, record)) { sync(); return; }
                // As it is now: a push may have arrived on it, or been dropped, while the gateway answered.
                record = record();
                long now = System.currentTimeMillis(), wait = record == null ? 0 : record.rest(now);
                if (wait != 0) {
                    // New registrations keep getting lost. Say so, and try again later or when asked.
                    setStatus(Status.FAILED, "");
                    main.removeCallbacks(retry);
                    if (wait != PushRecord.STOP && front) main.postDelayed(retry, wait);
                    return;
                }
                String instance = UUID.randomUUID().toString();
                next = record == null ? PushRecord.start(instance, gateway, support.key, now) : record.next(instance, support.key, now);
                SharedPreferences.Editor edit = prefs().edit().putString(KEY_RECORD, next.save());
                if (record != null) edit.putStringSet(KEY_LEFT, with(record));
                edit.commit();
            }
            record = next;
            confirmed = null;
            retries = 0;
        }
        if (!record.ready()) {
            // The push service usually answers in a second or two. It keeps trying, but says so.
            setStatus(retries > 1 ? Status.FAILED : Status.CHECKING, "");
            register(record, distributor);
            return;
        }
        if (support.registered) on(record);
        else upload(record, null);
        // Once per start, as the push service asks: it answers with the same endpoint, or the new one.
        if (!record.instance.equals(confirmed)) register(record, distributor);
    }

    /** Nothing changed while the gateway was answering: the person didn't sign out, turn it off or leave. Hold the lock. */
    private boolean still(Gateway gateway, String off, PushRecord record) {
        Gateway now = gateway();
        PushRecord held = record();
        return now != null && now.same(gateway) && Objects.equals(off, off(gateway))
            && Objects.equals(record == null ? null : record.instance, held == null ? null : held.instance);
    }

    /** The gateway holds it, so it works, unless the person left in the meantime. */
    private synchronized void on(PushRecord record) {
        PushRecord now = record();
        if (now == null || now.gone || !now.instance.equals(record.instance) || !Objects.equals(now.endpoint, record.endpoint)) return;
        if (!now.held) keep(now.accepted());
        setStatus(Status.ON, "");
    }

    /** Hold the lock. */
    private void keep(PushRecord record) { prefs().edit().putString(KEY_RECORD, record.save()).commit(); }

    private void register(PushRecord record, String distributor) {
        confirmed = record.instance;
        try {
            UnifiedPush.saveDistributor(context, distributor);
            UnifiedPush.register(context, record.instance, null, record.key);
            // The answer comes as a broadcast. Without one, try again.
            if (!record.ready()) later();
        } catch (RuntimeException refused) { setStatus(Status.FAILED, ""); later(); }
    }

    private void upload(PushRecord record, String replaces) {
        try {
            GatewayHttp.Response response = http(record.gateway).post("/api/push/subscribe", cookie(record.origin), record.subscription(replaces));
            if (response.status == 409 && replaces != null) { upload(record, null); return; }
            if (response.status == 200) {
                retries = 0;
                reported = null;
                on(record);
                main.post(this::look);
            } else if (response.status == 401 || response.status == 403 || (response.status >= 300 && response.status < 400)) setStatus(Status.SIGNED_OUT, "");
            else setStatus(Status.FAILED, error(response.text()));
        } catch (GatewayHttp.Failure unreachable) { setStatus(Status.UNREACHABLE, ""); later(); }
    }

    /** Google's own service when the phone has it, else the person's UnifiedPush app, else null. */
    private String distributor() {
        List<String> found = UnifiedPush.getDistributors(context);
        if (found.contains(context.getPackageName())) return context.getPackageName();
        String saved = UnifiedPush.getSavedDistributor(context);
        return saved != null && found.contains(saved) ? saved : found.isEmpty() ? null : found.get(0);
    }

    /** Tells the old gateway and the push service to stop. Offline, it is kept and tried again later. */
    private void retire(PushRecord left, String cookie) {
        if (left.ready()) {
            try { http(left.gateway).post("/api/push/unsubscribe", cookie, "{\"endpoint\":" + Json.quote(left.endpoint) + "}"); }
            catch (GatewayHttp.Failure unreachable) { /* it hears "gone" from the push service on its next push */ }
        }
        if (context.getSystemService(ConnectivityManager.class).getActiveNetwork() == null) return;
        UnifiedPush.unregister(context, left.instance);
        forgotten(left);
    }

    private void retireLeft() {
        for (String saved : new HashSet<>(prefs().getStringSet(KEY_LEFT, new HashSet<>()))) {
            PushRecord left = PushRecord.load(saved);
            if (left != null) retire(left, cookie(left.origin));
        }
    }

    /** The registrations still to be taken back, and this one. Hold the lock until it is written. */
    private Set<String> with(PushRecord left) {
        Set<String> kept = new HashSet<>(prefs().getStringSet(KEY_LEFT, new HashSet<>()));
        kept.add(left.save());
        return kept;
    }

    private synchronized void forgotten(PushRecord left) {
        Set<String> kept = new HashSet<>(prefs().getStringSet(KEY_LEFT, new HashSet<>()));
        kept.removeIf(saved -> { PushRecord each = PushRecord.load(saved); return each == null || each.instance.equals(left.instance); });
        prefs().edit().putStringSet(KEY_LEFT, kept).commit();
    }

    private void later() {
        if (!front || retries >= RETRY_MS.length) return;
        main.removeCallbacks(retry);
        main.postDelayed(retry, RETRY_MS[retries++]);
    }

    // ---- Answers from the push service (PushEvents) ----------------------------------------------------

    void endpoint(String instance, String url, String p256dh, String auth) {
        work.execute(() -> {
            PushRecord record, next;
            synchronized (this) {
                record = record();
                if (record == null || record.gone || !record.instance.equals(instance)) return;
                if (url.equals(record.endpoint) && p256dh.equals(record.p256dh) && auth.equals(record.auth)) return;
                next = record.at(url, p256dh, auth);
                keep(next);
            }
            upload(next, record.endpoint);
            retireLeft();
        });
    }

    void refused(String instance, FailedReason reason) {
        work.execute(() -> {
            PushRecord record = record();
            if (record == null || !record.instance.equals(instance) || record.ready()) return;
            setStatus(reason == FailedReason.NETWORK ? Status.UNREACHABLE : Status.FAILED, "");
            later();
        });
    }

    /** The push service dropped the registration by itself (its app was removed, or the token revoked): start over. */
    void unregistered(String instance) {
        work.execute(() -> { if (drop(instance)) syncNow(); });
    }

    /** This registration is dead, whatever the gateway says about it. False when it isn't the one in use. */
    private synchronized boolean drop(String instance) {
        PushRecord record = record();
        if (record == null || !record.instance.equals(instance)) return false;
        keep(record.dropped());
        setStatus(Status.CHECKING, "");
        return true;
    }

    /** The app was updated: ask for the endpoint again, and pass it on if it changed. */
    void updated() {
        work.execute(() -> {
            PushRecord record = record();
            String distributor = record == null || record.gone ? null : distributor();
            if (distributor != null) register(record, distributor);
        });
    }

    void message(String instance, byte[] content) {
        PushRecord record = record();
        Gateway gateway = gateway();
        // Only the registration in use, with the gateway the app is on: a former gateway's push stops here.
        if (record == null || gateway == null || !record.instance.equals(instance) || !record.gateway.same(gateway)) {
            work.execute(this::retireLeft);
            return;
        }
        if (record.lost > 0) synchronized (this) {
            // A push got through: this registration is good.
            PushRecord now = record();
            if (now != null && now.instance.equals(instance)) keep(now.trusted());
        }
        Notice notice = Notice.parse(new String(content, java.nio.charset.StandardCharsets.UTF_8));
        if (notice == null) return;
        // The gateway holds back what is on screen; this covers the moment before it heard.
        if (!notice.resolved() && front && notice.about() != null && notice.about().equals(view.key())) return;
        Bitmap face = Notices.face(context, record.origin, notice.icon);
        // Shown at once with the small copy it carries, then with the full picture when that is not kept yet.
        show(notice, record, face, false);
        if (face == null && notice.icon != null && !notice.resolved()) work.execute(() -> sharpen(notice, record));
    }

    /** Leaving drops the registration, then clears the notices: looked at under the same lock, none can appear after that. */
    private void show(Notice notice, PushRecord record, Bitmap face, boolean quiet) {
        synchronized (Notices.class) {
            PushRecord now = record();
            if (now != null && now.instance.equals(record.instance)) Notices.show(context, notice, record.origin, face, quiet);
        }
    }

    private void sharpen(Notice notice, PushRecord record) {
        try {
            GatewayHttp.Response response = http(record.gateway).get(notice.icon, cookie(record.origin), "image/*");
            Bitmap face = response.status == 200 ? Notices.keep(context, record.origin, notice.icon, response.body) : null;
            if (face != null && Notices.showing(context, notice)) show(notice, record, face, true);
        } catch (GatewayHttp.Failure offline) { /* the small copy stays */ }
    }

    // ---- What this phone shows -----------------------------------------------------------------------

    private void tick() {
        if (!front) return;
        main.postDelayed(tick, REPORT_MS);
        // While a chat is open, look() notices that the gateway no longer holds this phone. Otherwise ask.
        boolean unseen = status == Status.ON && tells && (view.key() == null || sheet != null && sheet.showing());
        if (unseen || status == Status.SIGNED_OUT || status == Status.UNREACHABLE) sync();
        look();
    }

    /** Tells the gateway what is on screen (or that nothing is), so it holds back a push about it. */
    private void look() {
        Notice.View now = front ? view : Notice.View.NOTHING;
        work.execute(() -> {
            PushRecord record = record();
            if (status != Status.ON || record == null || !record.ready()) return;
            String key = now.key();
            Notices.seen(context, key);
            if (key == null ? reported == null : key.equals(reported) && System.currentTimeMillis() - reportedAt < REPORT_MS - 1_000) return;
            try {
                GatewayHttp.Response response = http(record.gateway).post("/api/push/presence", cookie(record.origin), now.report(record.endpoint));
                reported = key;
                reportedAt = System.currentTimeMillis();
                // It says it isn't watching a phone it no longer holds: register again.
                if (key != null && response.status == 200 && response.text().contains("\"watching\":false")) syncNow();
                else if (response.status == 401) setStatus(Status.SIGNED_OUT, "");
            } catch (GatewayHttp.Failure offline) { reported = null; }
        });
    }

    // ---- Small helpers -------------------------------------------------------------------------------

    private void ask(Host open) {
        if (Build.VERSION.SDK_INT < 33) return;
        prefs().edit().putBoolean(KEY_ASKED, true).commit();
        open.activity().requestPermissions(new String[]{Manifest.permission.POST_NOTIFICATIONS}, REQUEST_PERMISSION);
    }

    boolean allowed() {
        return (Build.VERSION.SDK_INT < 33 || context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED)
            && context.getSystemService(NotificationManager.class).areNotificationsEnabled();
    }

    private void setStatus(Status status, String problem) {
        if (this.status == status && this.problem.equals(problem)) return;
        this.status = status;
        this.problem = problem;
        main.post(() -> {
            if (listener != null) listener.run();
            tell();
        });
    }

    /** The page's own Settings shows the same state. It gets a word, never the endpoint. */
    private void tell() {
        Host open = host;
        if (open != null) open.runInPage("window.threebotPush=" + Json.quote(status.name().toLowerCase(java.util.Locale.ROOT)) + ";window.dispatchEvent(new Event(\"threebot:push\"))");
    }

    private SharedPreferences prefs() { return context.getSharedPreferences("push", Context.MODE_PRIVATE); }
    private PushRecord record() { return PushRecord.load(prefs().getString(KEY_RECORD, null)); }
    private String off(Gateway gateway) { return prefs().getString(TAG_OFF + gateway.origin, null); }

    Gateway gateway() {
        return Gateway.read(context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE).getString(MainActivity.KEY_GATEWAY, null), BuildConfig.DEBUG);
    }

    private static GatewayHttp http(Gateway gateway) { return new GatewayHttp(gateway, "ThreebotAndroid/" + BuildConfig.VERSION_NAME); }

    private static String cookie(String origin) {
        try { return CookieManager.getInstance().getCookie(origin + "/api/push"); }
        catch (RuntimeException noWebView) { return null; /* Android's WebView is being updated */ }
    }

    private static String error(String json) {
        try {
            Object root = Json.parse(json);
            Object error = root instanceof java.util.Map ? ((java.util.Map<?, ?>) root).get("error") : null;
            return error instanceof String ? (String) error : "";
        } catch (IllegalArgumentException malformed) { return ""; }
    }
}
