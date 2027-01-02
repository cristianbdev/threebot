package dev.threebot.mobile;

import java.math.BigInteger;
import java.security.KeyFactory;
import java.security.interfaces.ECPublicKey;
import java.security.KeyPairGenerator;
import java.security.spec.ECGenParameterSpec;
import java.security.spec.ECPrivateKeySpec;
import java.util.Base64;
import java.util.Collections;
import java.util.List;

// Uses only the JDK: opening the gateway's answer, and refusing everything that isn't one for this app and gateway.
public class SignInTest {
    // An answer the gateway really made, for the private key 0707…07. server/app-sign-in.test.mts holds the same values.
    private static final String KEY = "BB4YUy_UdUwC8wQdnHXOszuD_9gax85P6ILMscmLxYlupGwxHE4v9A3ZajZT5uRURdMt_khuztdcepDGoYiBwKM";
    private static final String CODE = "G83-82X";
    private static final String K = "BP-PfyEb0TOOQxyj5QkmzrosBD6i51jy2532VkWsgLLkAi1ik3yYpahLzEYN4sp6hWeMucZWqHFA04wxbb9Brmg";
    private static final String D = "8EwJ_ltX7HvsWRknYcP02d3AUvEwYUXpwFzEzXQ3l5vyCwrVeMNoGbwIEyvpy8FfMfH-ABkNqBpBSsiILs5Mw-0k4f7U2hdfujAiYL9VY3kguO-v4FRAhzLrYtJl2L8eJhm97bbWi9aYbYjo3BIApno-H0nLjB4ox5FKLGpZf2T5Rm4hDMa8SylZjgujKAbZUgUi_fQTnt4xQbm9H0xiRYy4ri-bWRw2ZQ8KzcWJ6SpdKDFZ8wrRuVwnkfpXbHtcgGNZpHXsw427b0-v";
    private static final long NOW = 1_800_000_000_000L;
    private static final Gateway BOT = Gateway.read("https://bot.example.com", false);

    public static void main(String[] args) throws Exception {
        SignIn app = known();
        assert app.url(BOT).equals("https://bot.example.com/auth/app?app=android&key=" + KEY);
        assert app.code().equals(CODE);

        List<SignIn.Cookie> cookies = app.open(K, D, BOT, NOW);
        assert cookies != null && cookies.size() == 1;
        SignIn.Cookie cookie = cookies.get(0);
        String value = "v1.4102444800000." + "0a".repeat(16) + "." + "0b".repeat(32);
        assert cookie.name.equals("bot_session") && cookie.value.equals(value);
        assert SignIn.request(cookies).equals("bot_session=" + value) && SignIn.request(Collections.emptyList()) == null;
        assert cookie.header(true, NOW).equals("bot_session=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure") : cookie.header(true, NOW);
        assert !cookie.header(false, NOW).contains("Secure") && cookie.header(true, 5_000_000_000_000L).contains("Max-Age=0");

        // Saved while the browser is open, and back.
        assert SignIn.restore(app.save()).open(K, D, BOT, NOW) != null;
        for (String bad : new String[]{null, "", ".", "a.b", app.save() + ".x", app.save().substring(5), "x".repeat(5000)}) assert SignIn.restore(bad) == null : bad;

        // Another sign-in's key, another gateway, anything changed: nothing opens.
        SignIn other = SignIn.create();
        assert other.open(K, D, BOT, NOW) == null && !other.code().equals(CODE) && !other.save().equals(SignIn.create().save());
        for (String origin : new String[]{"https://evil.example.com", "https://bot.example.com:8443"}) assert app.open(K, D, Gateway.read(origin, false), NOW) == null;
        for (int i = 0; i < D.length() - 1; i += 7) {
            String changed = D.substring(0, i) + (D.charAt(i) == 'A' ? 'B' : 'A') + D.substring(i + 1);
            assert app.open(K, changed, BOT, NOW) == null : i;
        }
        for (String bad : new String[]{null, "", KEY, K + "A", K.substring(1), " " + K}) assert app.open(bad, D, BOT, NOW) == null : bad;
        for (String bad : new String[]{null, "", "AAAA", D + "#x", D + "&k=" + KEY, D + "=", "A".repeat(70_000)}) assert app.open(K, bad, BOT, NOW) == null : bad;
        // A point off the curve could give away the private key.
        byte[] point = Base64.getUrlDecoder().decode(KEY);
        point[64] ^= 1;
        assert app.open(Base64.getUrlEncoder().withoutPadding().encodeToString(point), D, BOT, NOW) == null;

        // Ten minutes, and never from a clock that went back.
        assert SignIn.alive(NOW, NOW) && SignIn.alive(NOW, NOW + SignIn.LIFE_MS) && !SignIn.alive(NOW, NOW + SignIn.LIFE_MS + 1) && !SignIn.alive(NOW, NOW - 1);
        // Signing out of Cloudflare isn't a request to sign in.
        assert Gateway.isSignOut("https://team.cloudflareaccess.com/cdn-cgi/access/logout?returnTo=x") && !Gateway.isSignOut("https://team.cloudflareaccess.com/cdn-cgi/access/login/bot.example.com?x=/cdn-cgi/access/logout");
        assert !Gateway.isSignOut("https://evil.example/cdn-cgi/access/logout") && !Gateway.isSignOut(null);
        System.out.println("Browser sign-in key, answer and cookie checks passed.");
    }

    private static SignIn known() throws Exception {
        KeyPairGenerator generator = KeyPairGenerator.getInstance("EC");
        generator.initialize(new ECGenParameterSpec("secp256r1"));
        byte[] scalar = new byte[32];
        java.util.Arrays.fill(scalar, (byte) 7);
        byte[] priv = KeyFactory.getInstance("EC").generatePrivate(new ECPrivateKeySpec(new BigInteger(1, scalar), ((ECPublicKey) generator.generateKeyPair().getPublic()).getParams())).getEncoded();
        return SignIn.restore(Base64.getUrlEncoder().withoutPadding().encodeToString(priv) + "." + KEY);
    }
}
