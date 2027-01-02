package dev.threebot.mobile;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.drawable.ColorDrawable;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.Window;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;

/** The Notifications screen: whether this phone gets the gateway's notices, why not, a test, and the switch. */
final class PushSheet {
    private final Activity activity;
    private final Push push;
    private final Dialog dialog;
    private final TextView subtitle, state, result, note;
    private final Button main, toggle, settings;
    private final Runnable render = this::render;

    @SuppressWarnings("deprecation") // getSystemWindowInsetBottom, only below Android 11
    PushSheet(Activity activity, Push push) {
        this.activity = activity;
        this.push = push;
        dialog = new Dialog(activity);
        dialog.requestWindowFeature(Window.FEATURE_NO_TITLE);

        LinearLayout sheet = new LinearLayout(activity);
        sheet.setOrientation(LinearLayout.VERTICAL);
        float radius = Ui.dp(activity, 22);
        GradientDrawable background = new GradientDrawable();
        background.setColor(Ui.color(activity, R.color.surface));
        background.setCornerRadii(new float[]{radius, radius, radius, radius, 0, 0, 0, 0});
        int side = Ui.dp(activity, 20), top = Ui.dp(activity, 20), bottom = Ui.dp(activity, 12);
        sheet.setPadding(side, top, side, bottom);

        sheet.addView(Ui.text(activity, activity.getString(R.string.notifications), 20, R.color.text, true));
        subtitle = Ui.text(activity, "", 13, R.color.text_secondary, false);
        sheet.addView(subtitle);
        state = Ui.text(activity, "", 16, R.color.text, false);
        state.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        sheet.addView(state, wide(16, 16));
        result = Ui.text(activity, "", 14, R.color.text_secondary, false);
        result.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        result.setVisibility(View.GONE);
        main = Ui.button(activity, R.string.push_test, true);
        sheet.addView(main, wide(0, 4));
        sheet.addView(result, wide(4, 4));
        toggle = Ui.button(activity, R.string.push_turn_off, false);
        toggle.setOnClickListener(v -> { said(null); push.turnOff(); });
        sheet.addView(toggle, wide(0, 0));
        settings = Ui.button(activity, R.string.push_settings, false);
        settings.setOnClickListener(v -> push.openSettings());
        sheet.addView(settings, wide(0, 0));
        note = Ui.text(activity, "", 13, R.color.text_secondary, false);
        sheet.addView(note, wide(8, 8));

        ScrollView scroll = new ScrollView(activity);
        scroll.setBackground(background);
        scroll.addView(sheet);
        scroll.setOnApplyWindowInsetsListener((view, insets) -> {
            int bars = android.os.Build.VERSION.SDK_INT >= 30
                ? insets.getInsets(WindowInsets.Type.systemBars()).bottom
                : insets.getSystemWindowInsetBottom();
            view.setPadding(0, 0, 0, bars);
            return insets;
        });
        dialog.setContentView(scroll);
        dialog.setCanceledOnTouchOutside(true);
        dialog.setOnDismissListener(d -> push.unlisten(render));
    }

    void show() {
        Window window = dialog.getWindow();
        if (window != null) {
            window.setBackgroundDrawable(new ColorDrawable(0));
            window.setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
            window.setGravity(Gravity.BOTTOM);
        }
        render();
        push.listen(render);
        dialog.show();
    }

    boolean showing() { return dialog.isShowing(); }

    void dismiss() { if (dialog.isShowing()) dialog.dismiss(); }

    private void render() {
        Gateway gateway = push.gateway();
        subtitle.setText(gateway == null ? "" : gateway.display());
        Push.Status status = push.status();
        String text = activity.getString(words(status));
        state.setText(push.problem().isEmpty() ? text : text + "\n" + push.problem());
        boolean on = status == Push.Status.ON;
        toggle.setVisibility(on ? View.VISIBLE : View.GONE);
        settings.setVisibility(on ? View.VISIBLE : View.GONE);
        note.setText(push.restricted() ? activity.getString(R.string.push_restricted) : activity.getString(R.string.push_chrome));
        note.setVisibility(on ? View.VISIBLE : View.GONE);
        // Kept while checking: a test that failed because the registration was gone leads to a new one.
        if (!on && status != Push.Status.CHECKING) said(null);
        main.setVisibility(status == Push.Status.CHECKING ? View.GONE : View.VISIBLE);
        if (on) {
            main.setText(R.string.push_test);
            main.setOnClickListener(v -> test());
        } else if (status == Push.Status.OFF || status == Push.Status.BLOCKED) {
            main.setText(R.string.push_turn_on);
            main.setOnClickListener(v -> push.turnOn());
        } else {
            main.setText(R.string.retry);
            main.setOnClickListener(v -> push.again());
        }
    }

    private void test() {
        main.setEnabled(false);
        said(activity.getString(R.string.push_testing));
        push.test(problem -> {
            main.setEnabled(true);
            String failed = activity.getString(R.string.push_test_failed);
            said(problem == null ? activity.getString(R.string.push_test_sent) : problem.isEmpty() ? failed : failed + "\n" + problem);
        });
    }

    private void said(String text) {
        result.setText(text == null ? "" : text);
        result.setVisibility(text == null ? View.GONE : View.VISIBLE);
    }

    private static int words(Push.Status status) {
        switch (status) {
            case ON: return R.string.push_on;
            case OFF: return R.string.push_off;
            case BLOCKED: return R.string.push_blocked;
            case SIGNED_OUT: return R.string.push_signed_out;
            case NO_SERVICE: return R.string.push_no_service;
            case OLD_GATEWAY: return R.string.push_old_gateway;
            case UNREACHABLE: return R.string.push_unreachable;
            case FAILED: return R.string.push_failed;
            default: return R.string.push_checking;
        }
    }

    private LinearLayout.LayoutParams wide(int topDp, int bottomDp) {
        LinearLayout.LayoutParams params = new LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT);
        params.topMargin = Ui.dp(activity, topDp);
        params.bottomMargin = Ui.dp(activity, bottomDp);
        return params;
    }
}
