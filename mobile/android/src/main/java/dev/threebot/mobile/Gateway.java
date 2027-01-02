package dev.threebot.mobile;

import java.io.UnsupportedEncodingException;
import java.net.URI;
import java.net.URISyntaxException;
import java.net.URLDecoder;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/** Native navigation is pinned to one user-chosen gateway. Links can select a Bot, never a gateway. */
final class Gateway {
    private static final Pattern LINK = Pattern.compile("^threebot://open/?\\?bot=([a-zA-Z0-9][a-zA-Z0-9_-]{0,199})$");
    private static final Pattern SLUG = Pattern.compile("[a-zA-Z0-9][a-zA-Z0-9_-]{0,199}");
    /** Cloudflare Access sign-in pages, which may stand in front of a remote gateway. */
    private static final String SIGN_IN_SUFFIX = ".cloudflareaccess.com";
    /** The code a computer shows for its own Wi-Fi address ends in its certificate's SHA-256 digest. */
    private static final Pattern LOCAL_PIN = Pattern.compile("^threebot-pin=([0-9a-fA-F]{64})$");
    private static final String CONNECT = "threebot://connect?url=";
    final String origin;
    /** SHA-256 of the one certificate this address may use, in lower-case hex, or null for ordinary trust. */
    final String pin;

    private Gateway(String origin) { this(origin, null); }
    private Gateway(String origin, String pin) { this.origin = origin; this.pin = pin; }

    /**
     * The address in a QR code from "Get Threebot for mobile", under the iPhone app's rules (GatewayOrigin.pairing):
     * an https origin and nothing else, so no sign-in links, paths or passwords. Only a computer's own Wi-Fi
     * address ({@code *.local:3788}) may carry a certificate digest.
     */
    static Gateway pairing(String code) {
        if (code == null || code.length() > 512) return null;
        try {
            URI uri = new URI(code);
            if (!"https".equalsIgnoreCase(uri.getScheme()) || uri.getRawQuery() != null) return null;
            if (uri.getRawPath() != null && !uri.getRawPath().isEmpty() && !uri.getRawPath().equals("/")) return null;
            Gateway plain = parse(code, false);
            if (plain == null || uri.getRawFragment() == null) return plain;
            Matcher digest = LOCAL_PIN.matcher(uri.getRawFragment());
            if (!digest.matches() || uri.getPort() != 3788 || !uri.getHost().toLowerCase(Locale.ROOT).endsWith(".local")) return null;
            return new Gateway(plain.origin, digest.group(1).toLowerCase(Locale.ROOT));
        } catch (URISyntaxException ignored) { return null; }
    }

    /** {@code threebot://connect?url=<https origin>}, which the web app offers on a phone. Never a certificate digest. */
    static Gateway connectLink(String link) {
        if (link == null || !link.startsWith(CONNECT)) return null;
        try {
            Gateway target = pairing(URLDecoder.decode(link.substring(CONNECT.length()), "UTF-8"));
            return target == null || target.pin != null ? null : target;
        } catch (UnsupportedEncodingException | IllegalArgumentException ignored) { return null; }
    }

    static boolean isConnectLink(String link) { return link != null && link.startsWith("threebot://connect"); }

    /** What is saved: the origin, with the certificate digest when there is one. */
    String address() { return pin == null ? origin : origin + "/#threebot-pin=" + pin; }

    /** A saved or typed address. */
    static Gateway read(String text, boolean debug) {
        Gateway paired = text != null && text.contains("#threebot-pin=") ? pairing(text.trim()) : null;
        return paired != null ? paired : parse(text, debug);
    }

    boolean same(Gateway other) { return other != null && address().equals(other.address()); }

    /** The start of the digest, as the computer shows it beside its code. */
    String pinCode() { return pin == null ? null : pin.substring(0, 12).toUpperCase(Locale.ROOT); }

    /** Whether a certificate (DER) is the pinned one. */
    boolean trusts(byte[] certificate) {
        if (pin == null || certificate == null) return false;
        try {
            StringBuilder hex = new StringBuilder();
            for (byte b : MessageDigest.getInstance("SHA-256").digest(certificate)) hex.append(String.format(Locale.ROOT, "%02x", b));
            return hex.toString().equals(pin);
        } catch (NoSuchAlgorithmException impossible) { return false; }
    }

    static Gateway parse(String text, boolean debug) {
        if (text == null) return null;
        text = text.trim();
        if (text.isEmpty() || text.startsWith("/") || text.contains("\\")) return null;
        boolean inferred = !text.contains("://");
        try {
            URI uri = new URI(inferred ? "https://" + text : text);
            if (uri.getHost() == null || uri.getRawUserInfo() != null || uri.getRawAuthority().endsWith(":")) return null;
            int port = uri.getPort();
            if (port == 0 || port > 65535) return null;
            String host = uri.getHost().toLowerCase(Locale.ROOT);
            if (host.contains("%")) return null;
            boolean local = host.equals("127.0.0.1") || host.equals("localhost") || host.equals("[::1]");
            boolean clear = debug && local && (inferred || "http".equalsIgnoreCase(uri.getScheme()));
            if (!clear && !"https".equalsIgnoreCase(uri.getScheme())) return null;
            return new Gateway((clear ? "http://" : "https://") + host
                + (port == -1 || port == (clear ? 80 : 443) ? "" : ":" + port));
        } catch (URISyntaxException ignored) { return null; }
    }

    boolean owns(String url) {
        if (url == null || !url.contains("://")) return false;
        Gateway target = parse(url, origin.startsWith("http://"));
        return target != null && target.origin.equals(origin);
    }

    /** {@code host} or {@code host:port}, for people. */
    String display() { return origin.substring(origin.indexOf("://") + 3); }

    static String botLink(String url) {
        Matcher match = LINK.matcher(url == null ? "" : url);
        return match.matches() ? match.group(1) : null;
    }

    /** Where an app link opens: a Bot's chat, the start page for a bare {@code threebot://open}, or nothing. */
    String appLink(String url) {
        if ("threebot://open".equals(url) || "threebot://open/".equals(url)) return origin + "/";
        String slug = botLink(url);
        return slug == null ? null : chat(slug);
    }

    String chat(String slug) {
        return origin + "/" + (slug != null && SLUG.matcher(slug).matches() ? "?bot=" + slug : "");
    }

    /** The shareable Bot slug open in a gateway page ({@code ?bot=}), if any. Archived references are not shareable. */
    String bot(String pageUrl) {
        if (!owns(pageUrl)) return null;
        try {
            String query = new URI(pageUrl).getRawQuery();
            if (query == null) return null;
            for (String pair : query.split("&")) {
                if (pair.startsWith("bot=")) {
                    String value = pair.substring(4);
                    return SLUG.matcher(value).matches() ? value : null;
                }
            }
        } catch (URISyntaxException ignored) { }
        return null;
    }

    /** Cloudflare's own sign-out page, which the app must not take for a request to sign in. */
    static boolean isSignOut(String url) {
        try { return isSignIn(url) && "/cdn-cgi/access/logout".equals(new URI(url).getPath()); } catch (URISyntaxException ignored) { return false; }
    }

    static boolean isSignIn(String url) {
        try {
            URI uri = new URI(url);
            String host = uri.getHost();
            if (!"https".equalsIgnoreCase(uri.getScheme()) || host == null || uri.getRawUserInfo() != null) return false;
            host = host.toLowerCase(Locale.ROOT);
            return host.endsWith(SIGN_IN_SUFFIX) && host.length() > SIGN_IN_SUFFIX.length();
        } catch (URISyntaxException | NullPointerException ignored) { return false; }
    }
}
