package dev.threebot.mobile;

import java.util.Map;

/**
 * This phone's push registration with one gateway, without Android types. {@code instance} is the
 * registration's name at the push service. A gateway, or a gateway whose key changed, always gets a
 * new one: Google keeps answering 410 (gone) when a name it knows is registered again under another
 * key, and a push that names any other instance is never shown.
 */
final class PushRecord {
    final String instance, origin, key, endpoint, p256dh, auth;
    /** With the certificate it must have, when it was paired over the local Wi-Fi. */
    final Gateway gateway;

    PushRecord(String instance, Gateway gateway, String key, String endpoint, String p256dh, String auth) {
        this.instance = instance;
        this.gateway = gateway;
        origin = gateway.origin;
        this.key = key;
        this.endpoint = endpoint;
        this.p256dh = p256dh;
        this.auth = auth;
    }

    /** Registered with the push service under this name; the endpoint arrives later. */
    static PushRecord start(String instance, Gateway gateway, String key) { return new PushRecord(instance, gateway, key, null, null, null); }

    PushRecord at(String endpoint, String p256dh, String auth) { return new PushRecord(instance, gateway, key, endpoint, p256dh, auth); }

    boolean ready() { return endpoint != null; }

    /** Whether it can carry this gateway's pushes: the same address, and the key the gateway signs with now. */
    boolean fits(Gateway gateway, String key) { return this.gateway.same(gateway) && this.key.equals(key); }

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
            return instance == null || gateway == null || key == null ? null : new PushRecord(instance, gateway, key, text(map, "endpoint"), text(map, "p256dh"), text(map, "auth"));
        } catch (IllegalArgumentException damaged) { return null; }
    }

    private static void add(StringBuilder out, String name, String value) {
        if (value == null) return;
        if (out.length() > 1) out.append(',');
        out.append(Json.quote(name)).append(':').append(Json.quote(value));
    }

    private static String text(Map<?, ?> map, String key) { return map.get(key) instanceof String ? (String) map.get(key) : null; }

    /** What {@code GET /api/push?endpoint=} says: the gateway's key, and whether it holds this phone. */
    static final class Support {
        final String key;
        final boolean registered;

        private Support(String key, boolean registered) { this.key = key; this.registered = registered; }

        /** Null when the answer names no usable key (87 base64url characters), as from something that isn't a gateway. */
        static Support parse(String json) {
            try {
                Object root = Json.parse(json);
                Object key = root instanceof Map ? ((Map<?, ?>) root).get("publicKey") : null;
                if (!(key instanceof String) || !((String) key).matches("[A-Za-z0-9_-]{87}=?")) return null;
                return new Support(((String) key).replace("=", ""), Boolean.TRUE.equals(((Map<?, ?>) root).get("registered")));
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
