package dev.threebot.mobile;

import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.regex.Pattern;

/**
 * One push from the gateway, and the rules for it, without Android types so they are tested on the
 * JDK. It is the same message the web app's worker reads (server/push.mts builds it, web/src/sw.ts
 * shows it in Chrome). A push is outside input: every field is checked, and it can only ever open a
 * page on the gateway the app already has.
 */
final class Notice {
    /** What needs the person, and what merely finished: the app's two notification channels. */
    enum Channel { NEEDS_YOU, FINISHED }

    private static final int MAX_TEXT = 4_096;
    // The patterns of shared/deep-link.mts (links) and server/push.mts (what a device says it shows).
    private static final Pattern ROOM = Pattern.compile("[A-Za-z0-9][A-Za-z0-9_-]{0,63}");
    private static final Pattern BOT = Pattern.compile("[A-Za-z0-9][A-Za-z0-9:_-]{0,199}");
    private static final Pattern ID = Pattern.compile("[A-Za-z0-9_:.-]{1,256}");
    private static final Pattern THREAD_VIEW = Pattern.compile("[A-Za-z0-9][A-Za-z0-9:_.%-]{0,299}");
    /** A picture the gateway serves, as a path: a Bot's avatar or badge, or the app's own icon. */
    private static final Pattern PICTURE = Pattern.compile("/[A-Za-z0-9._~%/-]{1,300}(\\?[A-Za-z0-9._~%=&-]{1,300})?");

    final String title, body, tag, kind, path, bot, room, thread, name, speaker, speakerName, icon, badge, iconData, badgeData;
    final long sentAt, timestamp;
    final boolean renotify;

    private Notice(Map<?, ?> push) {
        String title = text(push, "title"), body = text(push, "body"), tag = text(push, "tag");
        this.title = title == null ? "Threebot" : title;
        this.body = body == null ? "" : body;
        this.tag = tag == null || tag.length() > 512 ? "threebot" : tag;
        kind = text(push, "kind");
        bot = valid(BOT, text(push, "bot"));
        room = valid(ROOM, text(push, "room"));
        thread = valid(THREAD_VIEW, text(push, "thread"));
        path = route(text(push, "url"), room, bot);
        name = text(push, "name");
        speaker = valid(BOT, text(push, "speaker"));
        speakerName = text(push, "speakerName");
        icon = picture(text(push, "icon"));
        badge = picture(text(push, "badge"));
        iconData = image(text(push, "iconData"));
        badgeData = image(text(push, "badgeData"));
        timestamp = time(push.get("timestamp"));
        long sent = time(push.get("sentAt"));
        sentAt = sent > 0 ? sent : timestamp;
        renotify = Boolean.TRUE.equals(push.get("renotify"));
    }

    /** A push's text, or null when it isn't one this app can read. */
    static Notice parse(String json) {
        try {
            Object root = Json.parse(json);
            return root instanceof Map ? new Notice((Map<?, ?>) root) : null;
        } catch (IllegalArgumentException malformed) { return null; }
    }

    /** The request was answered somewhere: take its notice back instead of showing one. */
    boolean resolved() { return "resolved".equals(kind); }

    Channel channel() { return "waiting".equals(kind) ? Channel.NEEDS_YOU : Channel.FINISHED; }

    /** Whether this resolution takes back a notice sent at {@code shown} (both on the gateway's clock): never a newer one. */
    boolean takesBack(long shown) { return resolved() && (sentAt == 0 || shown == 0 || shown <= sentAt); }

    /** What the push is about, as the gateway compares it with what a device shows: a room, a conversation, or a Bot's chat. */
    String about() { return room != null ? "room:" + room : thread != null ? "thread:" + thread : bot != null ? "bot:" + bot : null; }

    /** The conversation Android groups this under: its room, or its Bot whatever the thread. Null for the test notice. */
    String conversation() { return room != null ? "room:" + room : bot != null ? "bot:" + bot : null; }

    /** The Bot's or room's own name; a routine's title says more ("Alpha · Daily brief"). */
    String conversationName() { return room == null && name != null ? name : title; }

    /** The text under that name: Android titles a conversation with its name alone, so what else the title says comes first. */
    String message() {
        String name = conversationName(), more = title.equals(name) ? "" : title.startsWith(name + " · ") ? title.substring(name.length() + 3) : title;
        return more.isEmpty() ? body : body.isEmpty() ? more : more + " · " + body;
    }

    // ---- What the page shows -------------------------------------------------------------------------

    /** What a gateway page has open, from its address: {@code room}, or {@code bot} and {@code thread}. */
    static final class View {
        final String bot, room, thread;

        private View(String bot, String room, String thread) { this.bot = bot; this.room = room; this.thread = thread; }

        static final View NOTHING = new View(null, null, null);

        static View of(Gateway gateway, String pageUrl) {
            if (gateway == null || !gateway.owns(pageUrl)) return NOTHING;
            Map<String, String> query = query(pageUrl);
            String room = valid(ROOM, query.get("room")), bot = valid(BOT, query.get("bot")), thread = valid(THREAD_VIEW, query.get("thread"));
            if (room != null) return new View(null, room, null);
            return bot == null ? NOTHING : new View(bot, null, thread);
        }

        /** The gateway's own key for it (viewKey in server/push.mts), or null for nothing. */
        String key() { return room != null ? "room:" + room : thread != null ? "thread:" + thread : bot != null ? "bot:" + bot : null; }

        /** The {@code POST /api/push/presence} body for the device with this endpoint. */
        String report(String endpoint) {
            return "{\"endpoint\":" + Json.quote(endpoint) + ",\"bot\":" + quote(bot) + ",\"room\":" + quote(room) + ",\"thread\":" + quote(thread) + "}";
        }

        private static String quote(String value) { return value == null ? "null" : Json.quote(value); }
    }

    // ---- Checks --------------------------------------------------------------------------------------

    /**
     * The gateway page a notice opens, rebuilt from the parts of its link that are valid (as
     * parseAppRoute does), so nothing else in the link survives. Falls back to the push's own room or
     * Bot, then to the start page.
     */
    static String route(String url, String room, String bot) {
        if (url != null && url.length() <= 2_048 && url.startsWith("/") && !url.startsWith("//") && !url.contains("\\")) {
            Map<String, String> query = query("https://gateway.invalid" + url);
            String toRoom = valid(ROOM, query.get("room")), toBot = valid(BOT, query.get("bot"));
            if (toRoom != null) return "/?room=" + toRoom;
            if (toBot != null) {
                StringBuilder path = new StringBuilder("/?bot=").append(encode(toBot));
                String thread = valid(ID, query.get("thread")), environment = valid(ID, query.get("environment")), request = valid(ID, query.get("request"));
                if (thread != null) path.append("&thread=").append(encode(thread));
                if (thread != null && environment != null) path.append("&environment=").append(encode(environment));
                if (request != null) path.append("&request=").append(encode(request));
                return path.toString();
            }
        }
        return room != null ? "/?room=" + room : bot != null ? "/?bot=" + encode(bot) : "/";
    }

    private static Map<String, String> query(String url) {
        Map<String, String> out = new LinkedHashMap<>();
        try {
            String raw = new URI(url).getRawQuery();
            if (raw == null) return out;
            for (String pair : raw.split("&")) {
                int equals = pair.indexOf('=');
                if (equals > 0) out.putIfAbsent(pair.substring(0, equals), URLDecoder.decode(pair.substring(equals + 1), StandardCharsets.UTF_8.name()));
            }
        } catch (URISyntaxException | java.io.UnsupportedEncodingException | IllegalArgumentException ignored) { /* an unreadable link names nothing */ }
        return out;
    }

    /** The patterns above only let ":" and "%" through that a query should not carry bare. */
    private static String encode(String value) { return value.replace("%", "%25").replace(":", "%3A"); }

    private static String valid(Pattern pattern, String value) { return value != null && pattern.matcher(value).matches() ? value : null; }

    private static String picture(String path) { return path != null && !path.startsWith("//") && !path.contains("..") ? valid(PICTURE, path) : null; }

    /** The base64 of an embedded picture, or null. */
    private static String image(String data) {
        if (data == null || !data.startsWith("data:image/")) return null;
        int comma = data.indexOf(";base64,");
        return comma < 0 ? null : data.substring(comma + 8);
    }

    private static String text(Map<?, ?> push, String key) {
        Object value = push.get(key);
        return value instanceof String && !((String) value).isEmpty() && ((String) value).length() <= MAX_TEXT ? (String) value : null;
    }

    private static long time(Object value) {
        return value instanceof Double && !((Double) value).isNaN() && (Double) value > 0 && (Double) value < 1e15 ? ((Double) value).longValue() : 0;
    }
}
