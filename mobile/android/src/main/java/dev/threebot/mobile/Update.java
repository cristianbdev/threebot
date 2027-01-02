package dev.threebot.mobile;

import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** The rules for "Update available": which answer from GitHub counts, and when to ask and show. Plain JDK, no Android. */
final class Update {
    /** GitHub answers with a redirect that names the latest stable release. Prereleases are never "latest". */
    static final String LATEST = "https://github.com/swk-tools/threebot/releases/latest/download/Threebot.apk";
    static final long DAY_MS = 24L * 60 * 60 * 1000;
    /** Stable releases can be daily, so "not now" means a week, not one version. */
    static final long SNOOZE_MS = 7 * DAY_MS;

    private static final Pattern VERSION = Pattern.compile("(0|[1-9][0-9]?)\\.(0|[1-9][0-9]{0,2})\\.(0|[1-9][0-9]{0,3})");
    private static final Pattern DOWNLOAD = Pattern.compile(
        "https://github\\.com/swk-tools/threebot/releases/download/v(" + VERSION.pattern() + ")/Threebot\\.apk");

    private Update() { }

    /** The version in the redirect's Location, or null for anything but this project's own release download. */
    static String version(String location) {
        Matcher match = location == null ? null : DOWNLOAD.matcher(location);
        return match != null && match.matches() ? match.group(1) : null;
    }

    static String download(String version) {
        return "https://github.com/swk-tools/threebot/releases/download/v" + version + "/Threebot.apk";
    }

    /** The versionCode build.gradle gives a stable version, or -1 for anything else. */
    static int code(String version) {
        Matcher match = version == null ? null : VERSION.matcher(version);
        if (match == null || !match.matches()) return -1;
        return Integer.parseInt(match.group(1)) * 10_000_000 + Integer.parseInt(match.group(2)) * 10_000 + Integer.parseInt(match.group(3));
    }

    /** At most once a day. A last check in the future means the clock was moved back. */
    static boolean due(long now, long lastCheck) { return lastCheck > now || now - lastCheck >= DAY_MS; }

    static boolean newer(String version, int installedCode) { return code(version) > installedCode; }

    static boolean snoozed(long now, long until) { return now < until && until - now <= SNOOZE_MS; }
}
