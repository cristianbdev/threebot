package dev.threebot.mobile;

import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.net.Uri;
import android.os.Bundle;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.webkit.CookieManager;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.security.GeneralSecurityException;
import java.util.List;

/**
 * Signing in through the phone's browser, for providers that refuse to work inside an app, such as Google
 * (docs/designs/app-sign-in.md). Shows the code, opens the gateway's page in the browser, and puts the session
 * that comes back into the page's cookies, after the gateway itself has accepted it.
 */
final class BrowserSignIn {
    private static final String KEY = "key", GATEWAY = "gateway", STARTED = "started";

    private final MainActivity activity;
    private final FrameLayout stage;
    /** The one sign-in the browser is open for; private to the app, never backed up. */
    private final SharedPreferences pending;
    private View panel;
    private SignIn next;
    /** {@code tried}: the browser was opened with {@code next}, so its page may still show that code. */
    private boolean required, left, checking, tried;
    private String problem;
    /** Counts answers and cancels: a check that ends after either changes nothing. */
    private int attempt;

    BrowserSignIn(MainActivity activity, FrameLayout stage) {
        this.activity = activity;
        this.stage = stage;
        pending = activity.getSharedPreferences("sign-in", Context.MODE_PRIVATE);
    }

    /** Not for a paired computer: the browser doesn't know its certificate. */
    static boolean available(Gateway gateway) { return gateway != null && gateway.pin == null; }

    boolean showing() { return panel != null; }

    /** {@code required} when the page can't go on without it; otherwise the person asked from the menu. */
    void show(boolean required) {
        if (!available(activity.gateway())) return;
        this.required = required;
        if (checking) { render(); return; }
        left = false;
        problem = null;
        next = underWay();
        tried = next != null;
        if (tried) render(); else renew();
    }

    private void renew() {
        try { next = SignIn.create(); } catch (GeneralSecurityException impossible) { return; }
        tried = false;
        render();
    }

    /** The sign-in the browser was opened for, while it can still be answered. Later than that its key is deleted. */
    private SignIn underWay() {
        Gateway gateway = activity.gateway();
        SignIn asked = SignIn.restore(pending.getString(KEY, null));
        if (asked != null && gateway != null && gateway.address().equals(pending.getString(GATEWAY, null)) && SignIn.alive(pending.getLong(STARTED, 0), System.currentTimeMillis())) return asked;
        if (pending.contains(KEY)) pending.edit().clear().apply();
        return null;
    }

    /** Ends it, whatever the browser still does: cancelled, done, or another gateway. */
    void hide() {
        attempt++;
        next = null;
        checking = false;
        pending.edit().clear().apply();
        remove();
    }

    private void remove() {
        if (panel == null) return;
        stage.removeView(panel);
        panel = null;
        activity.panelChanged();
    }

    boolean cancellable() { return !required; }

    /** Back closes it only when there is a page to go back to. */
    boolean back() {
        if (panel == null || required) return false;
        hide();
        return true;
    }

    /** Draws it again in new colours or another language. */
    void render() {
        if (next == null) return;
        Gateway gateway = activity.gateway();
        if (gateway == null) { hide(); return; }
        if (panel != null) stage.removeView(panel);
        ScrollView scroll = new ScrollView(activity);
        scroll.setFillViewport(true);
        scroll.setClickable(true);
        scroll.setBackgroundColor(Ui.color(activity, R.color.background));
        LinearLayout column = new LinearLayout(activity);
        column.setOrientation(LinearLayout.VERTICAL);
        column.setGravity(Gravity.CENTER);
        Ui.pad(column, activity, 32, 32);
        add(column, Ui.text(activity, activity.getString(R.string.sign_in_title), 24, R.color.text, true), 8);
        add(column, Ui.text(activity, activity.getString(R.string.sign_in_message, gateway.display()), 15, R.color.text_secondary, false), 24);
        add(column, Ui.text(activity, activity.getString(R.string.sign_in_code), 15, R.color.text_secondary, false), 8);
        TextView code = Ui.text(activity, next.code(), 30, R.color.text, true);
        code.setLetterSpacing(0.08f);
        // Read out one by one, not as a word.
        code.setContentDescription(next.code().replace("", " ").trim());
        add(column, code, 24);
        if (problem != null) {
            TextView error = Ui.text(activity, problem, 14, R.color.error, false);
            error.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
            add(column, error, 16);
        }
        Button open = Ui.button(activity, checking ? R.string.sign_in_checking : R.string.sign_in_continue, true);
        open.setEnabled(!checking);
        open.setOnClickListener(v -> start());
        column.addView(open, wide(8));
        if (tried && !checking) {
            Button again = Ui.button(activity, R.string.sign_in_restart, false);
            again.setOnClickListener(v -> { pending.edit().clear().apply(); problem = null; renew(); });
            column.addView(again, wide(0));
        }
        if (required) {
            Button here = Ui.button(activity, R.string.sign_in_here, false);
            here.setOnClickListener(v -> { hide(); activity.signInHere(); });
            column.addView(here, wide(0));
            Button change = Ui.button(activity, R.string.change_server, false);
            change.setOnClickListener(v -> activity.menu(R.string.change_server));
            column.addView(change, wide(0));
        } else {
            Button cancel = Ui.button(activity, android.R.string.cancel, false);
            cancel.setOnClickListener(v -> hide());
            column.addView(cancel, wide(0));
        }
        scroll.addView(column, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT));
        panel = scroll;
        stage.addView(panel, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT));
        activity.panelChanged();
    }

    private void add(LinearLayout column, TextView text, int bottomDp) {
        text.setGravity(Gravity.CENTER);
        column.addView(text, wide(bottomDp));
    }

    private LinearLayout.LayoutParams wide(int bottomDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.bottomMargin = Ui.dp(activity, bottomDp);
        return params;
    }

    private void start() {
        Gateway gateway = activity.gateway();
        if (next == null || !available(gateway)) return;
        // Again with the same code, as its page may still be open, until the code is too old.
        if (tried && underWay() == null) { failed(activity.getString(R.string.sign_in_expired)); return; }
        if (!tried) pending.edit().putString(KEY, next.save()).putString(GATEWAY, gateway.address()).putLong(STARTED, System.currentTimeMillis()).apply();
        tried = true;
        Intent view = new Intent(Intent.ACTION_VIEW, Uri.parse(next.url(gateway)));
        // The phone's browser, never an app that claims the gateway's address.
        view.setSelector(new Intent(Intent.ACTION_VIEW, Uri.parse("https:")).addCategory(Intent.CATEGORY_BROWSABLE));
        // Asks for a Custom Tab, a browser window over this app. Browsers without them open an ordinary tab.
        Bundle session = new Bundle();
        session.putBinder("android.support.customtabs.extra.SESSION", null);
        view.putExtras(session);
        view.putExtra("androidx.browser.customtabs.extra.SHARE_STATE", 2);
        try {
            activity.startActivity(view);
            left = true;
        } catch (ActivityNotFoundException | SecurityException none) {
            problem = activity.getString(R.string.no_app);
            render();
        }
    }

    /** Back in the app without an answer. The code stays: the browser's page may still be open, to compare or to finish. */
    void resumed() {
        boolean alive = underWay() != null;
        if (!left || checking || panel == null) return;
        left = false;
        if (!alive) { failed(activity.getString(R.string.sign_in_expired)); return; }
        problem = activity.getString(R.string.sign_in_unfinished);
        render();
    }

    /**
     * What the browser sent. Any app can send something, so what isn't the answer to the sign-in under way changes
     * nothing and says nothing.
     */
    void receive(String k, String d) {
        Gateway gateway = activity.gateway();
        SignIn asked = SignIn.restore(pending.getString(KEY, null));
        if (asked == null || !available(gateway) || !gateway.address().equals(pending.getString(GATEWAY, null))) return;
        List<SignIn.Cookie> cookies = asked.open(k, d, gateway, System.currentTimeMillis());
        if (cookies == null) return;
        boolean alive = SignIn.alive(pending.getLong(STARTED, 0), System.currentTimeMillis());
        pending.edit().clear().apply();
        left = false;
        if (!alive) { failed(activity.getString(R.string.sign_in_expired)); return; }
        int mine = ++attempt;
        checking = true;
        problem = null;
        next = asked;
        render();
        GatewayHttp client = activity.http();
        activity.background(() -> {
            Boolean accepted;
            try { accepted = client.signedIn(SignIn.request(cookies)); } catch (GatewayHttp.Failure unreachable) { accepted = null; }
            Boolean result = accepted;
            activity.foreground(() -> {
                if (mine != attempt) return;
                checking = false;
                if (result == null) failed(activity.getString(R.string.error_unreachable, gateway.display()));
                else if (!result) failed(activity.getString(R.string.sign_in_refused, gateway.display()));
                else {
                    CookieManager store = CookieManager.getInstance();
                    for (SignIn.Cookie cookie : cookies) store.setCookie(gateway.origin + "/", cookie.header(gateway.origin.startsWith("https://"), System.currentTimeMillis()));
                    store.flush();
                    hide();
                    activity.signedIn();
                }
            });
        });
    }

    private void failed(String message) {
        problem = message;
        renew();
    }
}
