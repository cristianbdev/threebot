package dev.threebot.mobile;

import java.util.Map;

/**
 * This phone's push registration with one gateway, without Android types. {@code instance} is the
 * registration's name at the push service. A gateway, or a gateway whose key changed, always gets a
 * new one: Google keeps answering 410 (gone) when a name it knows is registered again under another
 * key, and a push that names any other instance is never shown.
 */
final class PushRecord {
    /** {@link #rest} when enough new registrations were lost in a row: no more by itself until a day went by. */
    static final long STOP = -1;
    /** How long a registration must have lasted before the next one is made, by how many were lost in a row before it. */
    private static final long[] AGAIN_MS = {0, 60_000, 10 * 60_000};
    private static final long DAY_MS = 24L * 60 * 60_000;

    final String instance, origin, key, endpoint, p256dh, auth;
    /** With the certificate it must have, when it was paired over the local Wi-Fi. */
    final Gateway gateway;
    /** The gateway said it holds this endpoint. If it later doesn't, the push service called the endpoint gone, or the gateway lost its data. */
    final boolean held;
    /** The push service dropped it. */
    final boolean gone;
    /** Registrations with this gateway lost in a row before this one, none of which brought a push. */
    final int lost;
    /** When it was made. */
    final long made;

    private PushRecord(String instance, Gateway gateway, String key, String endpoint, String p256dh, String auth, boolean held, boolean gone, int lost, long made) {
        this.instance = instance;
        this.gateway = gateway;
        origin = gateway.origin;
        this.key = key;
        this.endpoint = endpoint;
        this.p256dh = p256dh;
        this.auth = auth;
        this.held = held;
        this.gone = gone;
        this.lost = lost;
        this.made = made;
    }

    /** Registered with the push service under this name; the endpoint arrives later. */
    static PushRecord start(String instance, Gateway gateway, String key, long now) { return new PushRecord(instance, gateway, key, null, null, null, false, false, 0, now); }

    /** The one that takes this one's place, after it was lost or the gateway's key changed. */
    PushRecord next(String instance, String key, long now) { return new PushRecord(instance, gateway, key, null, null, null, false, false, Math.min(lost + 1, AGAIN_MS.length), now); }

    /** A new endpoint is one the gateway hasn't seen. */
    PushRecord at(String endpoint, String p256dh, String auth) { return new PushRecord(instance, gateway, key, endpoint, p256dh, auth, false, gone, lost, made); }

    PushRecord accepted() { return new PushRecord(instance, gateway, key, endpoint, p256dh, auth, true, gone, lost, made); }
    PushRecord dropped() { return new PushRecord(instance, gateway, key, endpoint, p256dh, auth, held, true, lost, made); }
    /** A push arrived, or the person asked to try again: what was lost before no longer counts. */
    PushRecord trusted() { return new PushRecord(instance, gateway, key, endpoint, p256dh, auth, held, gone, 0, made); }

    boolean ready() { return endpoint != null; }

    /**
     * Whether a new registration must take its place, by what its gateway says now. Sending the same
     * endpoint again only helps when the gateway never had it: one that it let go of stays dead, and
     * the push service returns the same one for the same name.
     */
    boolean spent(Support now) { return gone || !key.equals(now.key) || (ready() && held && now.missing); }

    /** How long until the next registration may be made: 0 is now, and {@link #STOP} not by itself. Keeps a gateway or push service that drops every one from being asked forever. */
    long rest(long now) {
        long age = now - made;
        // Made in the future: the clock was moved back.
        if (age < 0 || age >= DAY_MS) return 0;
        return lost >= AGAIN_MS.length ? STOP : Math.max(0, AGAIN_MS[lost] - age);
    }

    /** The {@code POST /api/push/subscribe} body, as a browser sends it. */
    String subscription(String replaces) {
        return "{\"subscription\":{\"endpoint\":" + Json.quote(endpoint) + ",\"keys\":{\"p256dh\":" + Json.quote(p256dh) + ",\"auth\":" + Json.quote(auth) + "}}"
            + (replaces == null ? "" : ",\"replaces\":" + Json.quote(replaces)) + "}";
    }

    String save() {
        StringBuilder out = new StringBuilder("{");
        add(out, "instance", instance);
        add(out, "gateway", gateway.address());
        add(out, "key", key);
        add(out, "endpoint", endpoint);
        add(out, "p256dh", p256dh);
        add(out, "auth", auth);
        if (held) add(out, "held", "1");
        if (gone) add(out, "gone", "1");
        add(out, "lost", Integer.toString(lost));
        add(out, "made", Long.toString(made));
        return out.append("}").toString();
    }

    static PushRecord load(String saved) {
        try {
            Object root = saved == null ? null : Json.parse(saved);
            if (!(root instanceof Map)) return null;
            Map<?, ?> map = (Map<?, ?>) root;
            // Only the app writes this, so a debug build's loopback address may come back as it was saved.
            Gateway gateway = Gateway.read(text(map, "gateway"), true);
            String instance = text(map, "instance"), key = text(map, "key");
            return instance == null || gateway == null || key == null ? null : new PushRecord(instance, gateway, key, text(map, "endpoint"), text(map, "p256dh"), text(map, "auth"),
                text(map, "held") != null, text(map, "gone") != null, (int) number(map, "lost"), number(map, "made"));
        } catch (IllegalArgumentException damaged) { return null; }
    }

    private static void add(StringBuilder out, String name, String value) {
        if (value == null) return;
        if (out.length() > 1) out.append(',');
        out.append(Json.quote(name)).append(':').append(Json.quote(value));
    }

    private static String text(Map<?, ?> map, String key) { return map.get(key) instanceof String ? (String) map.get(key) : null; }

    private static long number(Map<?, ?> map, String key) {
        String text = text(map, key);
        return text == null ? 0 : Long.parseLong(text);
    }

    /** What {@code GET /api/push?endpoint=} says: the gateway's key, and whether it holds this phone. */
    static final class Support {
        final String key;
        /** An older gateway doesn't say: then neither is true. */
        final boolean registered, missing;

        private Support(String key, Object registered) {
            this.key = key;
            this.registered = Boolean.TRUE.equals(registered);
            missing = Boolean.FALSE.equals(registered);
        }

        /** Null when the answer names no usable key (87 base64url characters), as from something that isn't a gateway. */
        static Support parse(String json) {
            try {
                Object root = Json.parse(json);
                Object key = root instanceof Map ? ((Map<?, ?>) root).get("publicKey") : null;
                if (!(key instanceof String) || !((String) key).matches("[A-Za-z0-9_-]{87}=?")) return null;
                return new Support(((String) key).replace("=", ""), ((Map<?, ?>) root).get("registered"));
            } catch (IllegalArgumentException malformed) { return null; }
        }
    }

    /** Whether a request loads a picture or a video, by the headers Android's WebView sends for one. */
    static boolean media(Map<String, String> headers) {
        for (Map.Entry<String, String> header : headers.entrySet()) {
            if (header.getKey().equalsIgnoreCase("range")) return true;
            if (header.getKey().equalsIgnoreCase("accept") && header.getValue().startsWith("image/")) return true;
        }
        return false;
    }

    /** Whether the gateway let go of this phone over a test, because the push service called its endpoint gone. */
    static boolean testRemoved(String json) {
        try {
            Object root = Json.parse(json), removed = root instanceof Map ? ((Map<?, ?>) root).get("removed") : null;
            return removed instanceof Double && (Double) removed > 0;
        } catch (IllegalArgumentException malformed) { return false; }
    }

    /** What the gateway said about a test: null when it went out, otherwise why not ("" when it gave no reason). */
    static String testProblem(String json) {
        try {
            Object root = Json.parse(json);
            if (!(root instanceof Map)) return "";
            Object sent = ((Map<?, ?>) root).get("sent"), error = ((Map<?, ?>) root).get("error");
            if (sent instanceof Double && (Double) sent > 0) return null;
            return error instanceof String ? (String) error : "";
        } catch (IllegalArgumentException malformed) { return ""; }
    }
}
