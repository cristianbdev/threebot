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
    private static final String QUERY = "k=BP-PfyEb0TOOQxyj5QkmzrosBD6i51jy2532VkWsgLLkAi1ik3yYpahLzEYN4sp6hWeMucZWqHFA04wxbb9Brmg&d=8EwJ_ltX7HvsWRknYcP02d3AUvEwYUXpwFzEzXQ3l5vyCwrVeMNoGbwIEyvpy8FfMfH-ABkNqBpBSsiILs5Mw-0k4f7U2hdfujAiYL9VY3kguO-v4FRAhzLrYtJl2L8eJhm97bbWi9aYbYjo3BIApno-H0nLjB4ox5FKLGpZf2T5Rm4hDMa8SylZjgujKAbZUgUi_fQTnt4xQbm9H0xiRYy4ri-bWRw2ZQ8KzcWJ6SpdKDFZ8wrRuVwnkfpXbHtcgGNZpHXsw427b0-v";
    private static final long NOW = 1_800_000_000_000L;
    private static final Gateway BOT = Gateway.read("https://bot.example.com", false);

    public static void main(String[] args) throws Exception {
        SignIn app = known();
        String link = "threebot://signed-in?" + QUERY;
        assert app.url(BOT).equals("https://bot.example.com/auth/app?app=android&key=" + KEY);
        assert app.code().equals(CODE);

        List<SignIn.Cookie> cookies = app.open(link, BOT, NOW);
        assert cookies != null && cookies.size() == 1;
        SignIn.Cookie cookie = cookies.get(0);
        String value = "v1.4102444800000." + "0a".repeat(16) + "." + "0b".repeat(32);
        assert cookie.name.equals("bot_session") && cookie.value.equals(value);
        assert SignIn.request(cookies).equals("bot_session=" + value) && SignIn.request(Collections.emptyList()) == null;
        assert cookie.header(true, NOW).equals("bot_session=" + value + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=34560000; Secure") : cookie.header(true, NOW);
        assert !cookie.header(false, NOW).contains("Secure") && cookie.header(true, 5_000_000_000_000L).contains("Max-Age=0");

        // Saved while the browser is open, and back.
        assert SignIn.restore(app.save()).open(link, BOT, NOW) != null;
        for (String bad : new String[]{null, "", ".", "a.b", app.save() + ".x", app.save().substring(5), "x".repeat(5000)}) assert SignIn.restore(bad) == null : bad;

        // Another sign-in's key, another gateway, anything changed: nothing opens.
        SignIn other = SignIn.create();
        assert other.open(link, BOT, NOW) == null && !other.code().equals(CODE) && !other.save().equals(SignIn.create().save());
        for (String origin : new String[]{"https://evil.example.com", "https://bot.example.com:8443"}) assert app.open(link, Gateway.read(origin, false), NOW) == null;
        for (int i = "threebot://signed-in?k=".length(); i < link.length() - 1; i += 7) {
            char c = link.charAt(i) == 'A' ? 'B' : 'A';
            assert app.open(link.substring(0, i) + c + link.substring(i + 1), BOT, NOW) == null : i;
        }
        for (String bad : new String[]{null, "", "threebot://signed-in", "threebot://signed-in?k=&d=", "threebot://open?" + QUERY, link + "#x", link + "&k=" + KEY,
            "https://bot.example.com/?" + QUERY, "threebot://signed-in?k=" + KEY + "&d=AAAA", "threebot://signed-in?k=" + KEY + "&d=" + "A".repeat(70_000)}) {
            assert app.open(bad, BOT, NOW) == null : bad;
        }
        // A point off the curve could give away the private key.
        byte[] point = Base64.getUrlDecoder().decode(KEY);
        point[64] ^= 1;
        assert app.open("threebot://signed-in?k=" + Base64.getUrlEncoder().withoutPadding().encodeToString(point) + "&d=" + QUERY.split("&d=")[1], BOT, NOW) == null;
        assert SignIn.isAnswer(link) && !SignIn.isAnswer("threebot://open") && !SignIn.isAnswer(null);
        // It selects nothing else in the app.
        assert BOT.appLink(link) == null && !Gateway.isConnectLink(link);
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
