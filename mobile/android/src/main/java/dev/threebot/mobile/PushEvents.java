package dev.threebot.mobile;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import org.unifiedpush.android.connector.FailedReason;
import org.unifiedpush.android.connector.PushService;
import org.unifiedpush.android.connector.data.PublicKeySet;
import org.unifiedpush.android.connector.data.PushEndpoint;
import org.unifiedpush.android.connector.data.PushMessage;

/** What the push library calls, also while the app is closed. The rules are in {@link Push}. */
public final class PushEvents extends PushService {
    @Override public void onNewEndpoint(PushEndpoint endpoint, String instance) {
        PublicKeySet keys = endpoint.getPubKeySet();
        if (keys != null) Push.get(this).endpoint(instance, endpoint.getUrl(), keys.getPubKey(), keys.getAuth());
    }

    @Override public void onMessage(PushMessage message, String instance) {
        // The gateway always encrypts for this phone. Anything that didn't decrypt isn't from it.
        if (message.getDecrypted()) Push.get(this).message(instance, message.getContent());
    }

    @Override public void onRegistrationFailed(FailedReason reason, String instance) { Push.get(this).refused(instance, reason); }

    @Override public void onUnregistered(String instance) { Push.get(this).unregistered(instance); }

    /** After an app update: confirm the endpoint without waiting for the app to be opened. */
    public static final class Updated extends BroadcastReceiver {
        @Override public void onReceive(Context context, Intent intent) {
            if (Intent.ACTION_MY_PACKAGE_REPLACED.equals(intent.getAction())) Push.get(context).updated();
        }
    }
}
