package dev.threebot.mobile;

import android.app.Activity;
import android.content.Intent;
import android.os.Bundle;

/**
 * Where other apps' links and shares arrive. Android may start this inside the other app's task or in one of its
 * own, so it only passes them to the one Threebot window (opening it if needed) and draws nothing. Without it each
 * share would open another window with its own page.
 */
public final class EntryActivity extends Activity {
    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        Intent came = getIntent();
        // Reopened from Recents: the old link or share was already passed on.
        if (saved == null && came != null && (came.getFlags() & Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) == 0) {
            Intent pass = new Intent(came).setClass(this, MainActivity.class);
            // A share's read permission goes along with it; nothing else of the sender's flags does.
            pass.setFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP
                | (came.getFlags() & Intent.FLAG_GRANT_READ_URI_PERMISSION));
            try { startActivity(pass); }
            catch (RuntimeException refused) { startActivity(new Intent(this, MainActivity.class).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)); }
        }
        finish();
    }
}
