package dev.threebot.mobile;

import java.nio.charset.StandardCharsets;
import java.util.Arrays;

// Uses only the JDK and the bundled QR reader: what a scanned code or a threebot://connect link may do.
// The same cases as the iPhone app's PairingTests.swift, so both phones take the same codes.
public class PairingTest {
    private static final String MAC = "https://studio.local:3788/", PIN = "fa".repeat(32);
    /** Codes the web app's own generator (uqr) made for these two addresses, one hex digit per four modules. */
    private static final String PLAIN = "25:fe4f3f8829ba08baf8ae8ba73ae8ba87ae882d5a08feaabf800cb000d32dbb06030e084ae0d18e01f7800a1ce5804a2368b2baba85c9d490cfc1fe0009c8c8fea7ad8827a8e8ba3cfd0bac85e0ba491a8829fe40fe9d918";
    private static final String PINNED = "37:fe08bd0bf882a7ca5a08ba09249ae8baef42f2e8ba50bd4ae882c924fa08feaaaaabf800729f3800fbcf42f5501c30bd2970ea67ca33e88c692486505a0f42dee8e1d0bd4930d7e924b5b8adb29f33c8d7cf42e2e8b150bd2d307a67ca10380189249988022f42fab80890bd4d500a49249ab840b29f2588834f42f2b8c110bd4410bb27ca7fd8b129248d88960f42cfa000b0bd7880fec924aa9882329f3888baef42ffe0bad0bd1280baa7ca7d588289248908fecf42f2f8";

    public static void main(String[] args) {
        codes();
        links();
        certificate();
        pictures();
        System.out.println("QR pairing, connect link and pinned certificate checks passed.");
    }

    static void codes() {
        Gateway plain = Gateway.pairing("https://mac.example.ts.net");
        assert plain.origin.equals("https://mac.example.ts.net") && plain.pin == null && plain.address().equals(plain.origin);
        assert Gateway.pairing("HTTPS://Bot.Example.com:443/").origin.equals("https://bot.example.com");

        Gateway mac = Gateway.pairing(MAC + "#threebot-pin=" + PIN.toUpperCase());
        assert mac.pin.equals(PIN) && mac.pinCode().equals("FAFAFAFAFAFA");
        assert mac.address().equals(MAC + "#threebot-pin=" + PIN);
        assert mac.chat("desk").equals(MAC + "?bot=desk") : "the digest never goes into a request";
        assert mac.same(Gateway.read(mac.address(), false)) && !mac.same(Gateway.parse(MAC, false)) && !mac.same(null);
        assert Gateway.read("bot.example.com", false).origin.equals("https://bot.example.com");

        for (String refused : new String[]{null, "", "hello", "http://studio.local", "threebot://open", "https://a:b@mac.local",
            MAC + "?token=abc", MAC + "login", MAC + "#threebot-pin=a", MAC + "#other", "https://other.example/#threebot-pin=" + PIN,
            "https://studio.local/#threebot-pin=" + PIN, "https://studio.local.evil.example:3788/#threebot-pin=" + PIN,
            MAC + "#threebot-pin=" + "z".repeat(64), "WIFI:T:WPA;S:home;P:secret;;", "https://x.example/" + " ".repeat(600)}) {
            assert Gateway.pairing(refused) == null : refused;
        }
    }

    static void links() {
        assert Gateway.connectLink("threebot://connect?url=https%3A%2F%2Fbot.example.com%2F").origin.equals("https://bot.example.com");
        assert Gateway.connectLink("threebot://connect?url=https://bot.example.com:8443").origin.equals("https://bot.example.com:8443");
        for (String refused : new String[]{null, "threebot://connect", "threebot://connect?url=", "threebot://connect?url=http%3A%2F%2Fbot.example.com",
            "threebot://connect?url=https%3A%2F%2Fbot.example.com%2F%3Ftoken%3Dx", "threebot://connect?url=%zz", "threebot://open?url=https://bot.example.com",
            "threebot://connect?url=https%3A%2F%2Fa%40bot.example.com", "threebot://connect?url=https%3A%2F%2Fbot.example.com&bot=x",
            "threebot://connect?url=" + "https%3A%2F%2Fstudio.local%3A3788%2F%23threebot-pin%3D" + PIN}) {
            assert Gateway.connectLink(refused) == null : refused;
        }
        assert Gateway.isConnectLink("threebot://connect") && !Gateway.isConnectLink("threebot://open") && !Gateway.isConnectLink(null);
        assert Gateway.parse("https://bot.example.com", false).appLink("threebot://connect?url=https://evil.example") == null;
    }

    static void certificate() {
        byte[] der = "certificate".getBytes(StandardCharsets.UTF_8);
        String digest = "03c7af4ed53b0f9d3a5a2d8d7b6a2c35a3a6ab7f6ee7d3a1e5f1b9b2c1b8c9aa";
        assert !Gateway.pairing(MAC + "#threebot-pin=" + digest).trusts(der);
        assert Gateway.pairing(MAC + "#threebot-pin=" + sha256(der)).trusts(der);
        assert !Gateway.pairing(MAC + "#threebot-pin=" + sha256(der)).trusts(null);
        assert !Gateway.parse(MAC, false).trusts(der) : "no digest, no exception";
    }

    static void pictures() {
        QrReader reader = new QrReader();
        for (boolean dark : new boolean[]{false, true}) {
            assert "https://bot.example.ts.net/".equals(reader.read(picture(PLAIN, 6, dark), 1280, 720));
            assert Gateway.pairing(reader.read(picture(PINNED, 5, dark), 1280, 720)).pin.equals(PIN);
        }
        assert reader.read(new byte[1280 * 720], 1280, 720) == null;
    }

    /** A 1280 x 720 camera picture of the code: a grey desk, a light card, some shading. */
    private static byte[] picture(String code, int scale, boolean inverted) {
        int size = Integer.parseInt(code.substring(0, code.indexOf(':')));
        String rows = code.substring(code.indexOf(':') + 1);
        int stride = (size + 3) / 4, left = 400, top = 200;
        byte[] out = new byte[1280 * 720];
        Arrays.fill(out, (byte) 110);
        for (int y = -4 * scale; y < (size + 4) * scale; y++) {
            for (int x = -4 * scale; x < (size + 4) * scale; x++) {
                int column = Math.floorDiv(x, scale), row = Math.floorDiv(y, scale);
                boolean on = column >= 0 && row >= 0 && column < size && row < size
                    && (Character.digit(rows.charAt(row * stride + column / 4), 16) >> (3 - column % 4) & 1) == 1;
                out[(top + y) * 1280 + left + x] = (byte) ((on != inverted ? 40 : 215) + (x + y) / 40);
            }
        }
        return out;
    }

    private static String sha256(byte[] data) {
        try {
            StringBuilder hex = new StringBuilder();
            for (byte b : java.security.MessageDigest.getInstance("SHA-256").digest(data)) hex.append(String.format("%02x", b));
            return hex.toString();
        } catch (java.security.NoSuchAlgorithmException impossible) { throw new AssertionError(impossible); }
    }
}
