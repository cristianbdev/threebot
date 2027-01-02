package dev.threebot.mobile;

import android.annotation.SuppressLint;
import android.content.Context;
import android.content.ContextWrapper;
import android.content.res.Configuration;
import android.content.res.Resources;
import java.util.Locale;

/** The native screens speak the language the web app shows; without one they keep the phone's. */
final class Language {
    private Language() { }

    /** The app's resources in that language, in the context's current size and light or dark setting; null keeps the phone's. */
    @SuppressLint("AppBundleLocaleChanges") // build.gradle keeps every language in a bundle
    static Resources resources(Context context, String tag) {
        if (Page.language(tag) == null) return null;
        Configuration config = new Configuration();
        config.setLocale(Locale.forLanguageTag(tag));
        return context.createConfigurationContext(config).getResources();
    }

    /** For a web view: the same activity with its own, unchanged resources, which the web view adds its own to. */
    static Context phone(Context activity, Resources own) {
        return new ContextWrapper(activity) {
            @Override public Resources getResources() { return own; }
        };
    }
}
