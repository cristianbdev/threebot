package dev.threebot.mobile;

import java.math.BigInteger;
import java.nio.charset.StandardCharsets;
import java.security.GeneralSecurityException;
import java.security.KeyFactory;
import java.security.KeyPair;
import java.security.KeyPairGenerator;
import java.security.MessageDigest;
import java.security.PrivateKey;
import java.security.interfaces.ECPublicKey;
import java.security.spec.ECFieldFp;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECParameterSpec;
import java.security.spec.ECPoint;
import java.security.spec.ECPublicKeySpec;
import java.security.spec.PKCS8EncodedKeySpec;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Base64;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.regex.Pattern;
import javax.crypto.Cipher;
import javax.crypto.KeyAgreement;
import javax.crypto.Mac;
import javax.crypto.spec.GCMParameterSpec;
import javax.crypto.spec.SecretKeySpec;

/**
 * One sign-in through the phone's browser (docs/designs/app-sign-in.md): a one-time key pair, the address that asks
 * the gateway for its session, and the only way to open the answer. No Android types, so it is tested on the JDK.
 * Nothing here logs, and a failure never says what was inside.
 */
final class SignIn {
    /** How long the private key is kept, and so how long the person has to sign in. */
    static final long LIFE_MS = 10 * 60_000;
    /** What the browser sends the app, with the answer in the extras {@code k} and {@code d}. Never an address: a browser may hand those to other apps. */
    static final String ACTION = "dev.threebot.mobile.SIGNED_IN";
    private static final int MAX_ANSWER = 64 * 1024, MAX_SAVED = 1024;
    private static final long MAX_AGE_S = 400L * 24 * 3600;
    private static final String LETTERS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
    private static final Pattern KEY = Pattern.compile("[A-Za-z0-9_-]{87}"), SEALED = Pattern.compile("[A-Za-z0-9_-]+");
    private static final Pattern ACCESS = Pattern.compile("[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+\\.[A-Za-z0-9_-]+");
    private static final Pattern SESSION = Pattern.compile("v1\\.[0-9]{1,16}\\.[0-9a-f]{32}\\.[0-9a-f]{64}");

    /** A cookie for the gateway's own origin. */
    static final class Cookie {
        final String name, value;
        /** In seconds since 1970. */
        final long expires;
        Cookie(String name, String value, long expires) { this.name = name; this.value = value; this.expires = expires; }

        /** For this host only, out of reach of the page's scripts. */
        String header(boolean https, long nowMs) {
            return name + "=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + Math.max(0, expires - nowMs / 1000) + (https ? "; Secure" : "");
        }
    }

    private final PrivateKey priv;
    private final byte[] pub;

    private SignIn(PrivateKey priv, byte[] pub) { this.priv = priv; this.pub = pub; }

    static SignIn create() throws GeneralSecurityException {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        KeyPair pair = generator.generateKeyPair();
        return new SignIn(pair.getPrivate(), encode(((ECPublicKey) pair.getPublic()).getW()));
    }

    /** For the app's private storage while the browser is open: Android may end the app meanwhile. */
    String save() { return base64(priv.getEncoded()) + "." + base64(pub); }

    static SignIn restore(String saved) {
        if (saved == null || saved.length() > MAX_SAVED) return null;
        try {
            String[] parts = saved.split("\\.");
            if (parts.length != 2) return null;
            byte[] pub = Base64.getUrlDecoder().decode(parts[1]);
            decode(pub);
            return new SignIn(KeyFactory.getInstance("EC").generatePrivate(new PKCS8EncodedKeySpec(Base64.getUrlDecoder().decode(parts[0]))), pub);
        } catch (GeneralSecurityException | IllegalArgumentException damaged) { return null; }
    }

    static boolean alive(long startedMs, long nowMs) { return nowMs >= startedMs && nowMs - startedMs <= LIFE_MS; }

    String url(Gateway gateway) { return gateway.origin + "/auth/app?app=android&key=" + base64(pub); }

    /** What the gateway's page shows too. */
    String code() {
        try {
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            sha.update("threebot-app-code-v1".getBytes(StandardCharsets.US_ASCII));
            byte[] digest = sha.digest(pub);
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < 6; i++) out.append(i == 3 ? "-" : "").append(LETTERS.charAt(digest[i] & 31));
            return out.toString();
        } catch (GeneralSecurityException impossible) { throw new IllegalStateException(impossible); }
    }

    /**
     * The cookies in an answer, or null unless this gateway made it for this key. Any app can send one, so
     * everything in it is checked, even after it decrypts.
     */
    List<Cookie> open(String k, String d, Gateway gateway, long nowMs) {
        if (k == null || d == null || d.length() > MAX_ANSWER || !KEY.matcher(k).matches() || !SEALED.matcher(d).matches()) return null;
        try {
            byte[] theirs = Base64.getUrlDecoder().decode(k), sealed = Base64.getUrlDecoder().decode(d);
            byte[] keys = derive(theirs, gateway.origin);
            Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
            cipher.init(Cipher.DECRYPT_MODE, new SecretKeySpec(keys, 0, 32, "AES"), new GCMParameterSpec(128, keys, 32, 12));
            return cookies(new String(cipher.doFinal(sealed), StandardCharsets.UTF_8), nowMs);
        } catch (GeneralSecurityException | IllegalArgumentException notOurs) { return null; }
    }

    private static List<Cookie> cookies(String json, long nowMs) {
        Object root = Json.parse(json);
        Object list = root instanceof Map && Double.valueOf(1).equals(((Map<?, ?>) root).get("v")) ? ((Map<?, ?>) root).get("cookies") : null;
        if (!(list instanceof List) || ((List<?>) list).size() > 2) return null;
        List<Cookie> out = new ArrayList<>();
        for (Object item : (List<?>) list) {
            if (!(item instanceof Map)) return null;
            Object name = ((Map<?, ?>) item).get("name"), value = ((Map<?, ?>) item).get("value"), expires = ((Map<?, ?>) item).get("expires");
            Pattern shape = "CF_Authorization".equals(name) ? ACCESS : "bot_session".equals(name) ? SESSION : null;
            if (shape == null || !(value instanceof String) || ((String) value).length() > 8192 || !shape.matcher((String) value).matches()) return null;
            if (!(expires instanceof Double)) return null;
            long now = nowMs / 1000, until = ((Double) expires).longValue();
            out.add(new Cookie((String) name, (String) value, Math.min(until, now + MAX_AGE_S)));
        }
        return Collections.unmodifiableList(out);
    }

    /** The Cookie header for asking the gateway about them, or null when there are none. */
    static String request(List<Cookie> cookies) {
        StringBuilder out = new StringBuilder();
        for (Cookie cookie : cookies) out.append(out.length() > 0 ? "; " : "").append(cookie.name).append('=').append(cookie.value);
        return out.length() == 0 ? null : out.toString();
    }

    /** ECDH, then HKDF-SHA256 over the origin and both keys: 32 bytes of AES key and a 12-byte nonce, used once. */
    private byte[] derive(byte[] theirs, String origin) throws GeneralSecurityException {
        ECPoint point = decode(theirs);
        KeyAgreement agreement = KeyAgreement.getInstance("ECDH");
        agreement.init(priv);
        agreement.doPhase(KeyFactory.getInstance("EC").generatePublic(new ECPublicKeySpec(point, CURVE)), true);
        byte[] secret = hmac(new byte[32], agreement.generateSecret());
        byte[] start = ("threebot-app-sign-in-v1\0" + origin + "\0").getBytes(StandardCharsets.US_ASCII);
        byte[] first = hmac(secret, start, pub, theirs, new byte[]{1});
        byte[] out = Arrays.copyOf(first, 44);
        System.arraycopy(hmac(secret, first, start, pub, theirs, new byte[]{2}), 0, out, 32, 12);
        return out;
    }

    private static byte[] hmac(byte[] key, byte[]... parts) throws GeneralSecurityException {
        Mac mac = Mac.getInstance("HmacSHA256");
        mac.init(new SecretKeySpec(key, "HmacSHA256"));
        for (byte[] part : parts) mac.update(part);
        return mac.doFinal();
    }

    // ---- P-256 points as the gateway writes them: 4, x, y --------------------------------------------

    private static final BigInteger P = new BigInteger("ffffffff00000001000000000000000000000000ffffffffffffffffffffffff", 16);
    private static final BigInteger A = P.subtract(BigInteger.valueOf(3));
    private static final BigInteger B = new BigInteger("5ac635d8aa3a93e7b3ebbd55769886bc651d06b0cc53b0f63bce3c3e27d2604b", 16);
    private static final ECParameterSpec CURVE = new ECParameterSpec(new java.security.spec.EllipticCurve(new ECFieldFp(P), A, B),
        new ECPoint(new BigInteger("6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296", 16),
            new BigInteger("4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5", 16)),
        new BigInteger("ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551", 16), 1);

    private static byte[] encode(ECPoint point) {
        byte[] out = new byte[65];
        out[0] = 4;
        put(point.getAffineX(), out, 1);
        put(point.getAffineY(), out, 33);
        return out;
    }

    private static void put(BigInteger value, byte[] out, int at) {
        byte[] bytes = value.toByteArray();
        int from = Math.max(0, bytes.length - 32), length = bytes.length - from;
        System.arraycopy(bytes, from, out, at + 32 - length, length);
    }

    /** Refuses a point that isn't on the curve itself: not every Android version's ECDH is sure to. */
    private static ECPoint decode(byte[] raw) throws GeneralSecurityException {
        if (raw.length != 65 || raw[0] != 4) throw new GeneralSecurityException("Not a point");
        BigInteger x = new BigInteger(1, Arrays.copyOfRange(raw, 1, 33)), y = new BigInteger(1, Arrays.copyOfRange(raw, 33, 65));
        boolean on = x.compareTo(P) < 0 && y.compareTo(P) < 0
            && y.multiply(y).subtract(x.multiply(x).add(A).multiply(x).add(B)).mod(P).signum() == 0;
        if (!on) throw new GeneralSecurityException("Not on the curve");
        return new ECPoint(x, y);
    }

    private static String base64(byte[] bytes) { return Base64.getUrlEncoder().withoutPadding().encodeToString(bytes); }
}
