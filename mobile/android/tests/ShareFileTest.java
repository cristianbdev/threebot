package dev.threebot.mobile;

import java.io.ByteArrayInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.Arrays;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

// Uses only the JDK: hostile names, types and sizes, the limits, and when a share's files are let go.
public class ShareFileTest {
    public static void main(String[] args) throws Exception {
        names();
        limits();
        message();
        reading();
        state();
        System.out.println("Shared file name, limit, hand-over and clean-up checks passed.");
    }

    static void names() {
        assert ShareFile.cleanName("photo.jpg").equals("photo.jpg");
        assert ShareFile.cleanName("../../data/data/dev.threebot.mobile/app_webview/Cookies").equals("Cookies");
        assert ShareFile.cleanName("C:\\Users\\me\\report.pdf").equals("report.pdf");
        assert ShareFile.cleanName("..").equals("file") && ShareFile.cleanName("").equals("file") && ShareFile.cleanName(null).equals("file");
        assert ShareFile.cleanName("a/").equals("file") && ShareFile.cleanName(".bashrc").equals("bashrc");
        assert ShareFile.cleanName("invoice\u202Efdp.exe").equals("invoicefdp.exe") : "no reordering of the ending";
        assert ShareFile.cleanName("a\nb\u0000c\u200b.txt").equals("abc.txt");
        assert ShareFile.cleanName("a:b?.txt").equals("a_b_.txt");
        assert ShareFile.cleanName("caf\u00e9 \uD83D\uDE00.png").equals("caf\u00e9 \uD83D\uDE00.png");
        String cut = ShareFile.cleanName("x".repeat(500) + ".tar.gz");
        assert cut.length() == 200 && cut.endsWith("x.gz");
        assert ShareFile.cleanName("\uD83D\uDE00".repeat(200)).length() <= 200;
        assert ShareFile.cleanType("Image/JPEG; q=1").equals("image/jpeg");
        for (String bad : new String[]{null, "", "*/*", "image", "text/html\r\nSet-Cookie: a=b", "a/" + "b".repeat(200)}) {
            assert ShareFile.cleanType(bad).equals("application/octet-stream") : bad;
        }
    }

    static void limits() {
        assert ShareFile.of(0, "a", "text/plain", 5, true).reason == null;
        assert ShareFile.of(9, "a", "text/plain", ShareFile.MAX_BYTES, true).reason == null;
        assert ShareFile.of(10, "a", "text/plain", 5, true).reason.equals("too-many");
        assert ShareFile.of(0, "a", "text/plain", ShareFile.MAX_BYTES + 1, true).reason.equals("too-large");
        assert ShareFile.of(0, null, null, -7, false).reason.equals("unreadable");
        assert ShareFile.of(0, "a", null, Long.MIN_VALUE, true).size == -1;
        assert ShareFile.clipHoldsFiles(0, false) && !ShareFile.clipHoldsFiles(1, false);
        assert !ShareFile.clipHoldsFiles(0, true) : "a link shared from Chrome carries the page's icon in the clip";
        assert ShareFile.size(-1).isEmpty() && ShareFile.size(512).equals("512 B") && ShareFile.size(3 << 20).equals("3 MB");
    }

    static void message() {
        String token = "0123456789abcdef0123456789abcdef";
        List<ShareFile> files = Arrays.asList(ShareFile.of(0, "a \"b\".png", "image/png", 7, true), ShareFile.of(1, "big", null, ShareFile.MAX_BYTES + 1, true));
        Map<?, ?> parsed = (Map<?, ?>) Json.parse(ShareFile.message(null, files, token));
        assert parsed.get("type").equals("threebot.share.files") && parsed.get("text").equals("");
        Map<?, ?> first = (Map<?, ?>) ((List<?>) parsed.get("files")).get(0), second = (Map<?, ?>) ((List<?>) parsed.get("files")).get(1);
        assert first.get("name").equals("a _b_.png") && first.get("size").equals(7.0) && first.get("path").equals(ShareFile.PATH + token + "/0");
        assert second.get("reason").equals("too-large") && !second.containsKey("path");
        assert ShareFile.route(ShareFile.PATH + token + "/0", token) == 0 && ShareFile.route(ShareFile.PATH + token + "/9", token) == 9;
        for (String bad : new String[]{null, "/", ShareFile.PATH + token + "/10", ShareFile.PATH + token + "/0/..", ShareFile.PATH + "f".repeat(32) + "/0", ShareFile.PATH + token}) {
            assert ShareFile.route(bad, token) == -1 : bad;
        }
    }

    static void reading() throws Exception {
        AtomicBoolean ended = new AtomicBoolean();
        int[] reads = {0};
        InputStream some = new ShareFile.Limited(new ByteArrayInputStream(new byte[100]), ended, () -> reads[0]++);
        assert some.read(new byte[64], 0, 64) == 64 && some.read() == 0 && reads[0] == 2;
        ended.set(true);
        try { some.read(); assert false : "a share that ended can't be read"; } catch (IOException expected) { }
        // Claims nothing and never stops: ends just past the limit, which the page reports as too large.
        InputStream endless = new ShareFile.Limited(new InputStream() {
            @Override public int read() { return 1; }
            @Override public int read(byte[] b, int o, int n) { return n; }
        }, new AtomicBoolean(), () -> { });
        long total = 0;
        byte[] buffer = new byte[1 << 20];
        for (int n; (n = endless.read(buffer, 0, buffer.length)) != -1; ) total += n;
        assert total == ShareFile.MAX_BYTES + 1 && endless.read() == -1 : total;
    }

    static void state() {
        int[] ends = {0};
        class Fake implements ShareState.Files {
            @Override public String summary() { return "a.png (7 B)"; }
            @Override public void end() { ends[0]++; }
        }
        String g = "https://one.example.com";
        ShareState s = new ShareState();
        s.setGateway(g);
        s.setPage(1);
        assert s.receive(null, new Fake()) && s.pendingPrompt().preview.equals("a.png (7 B)");
        assert s.receive("look", new Fake()) && ends[0] == 1 : "a newer share lets the old files go";
        assert s.pendingPrompt().preview.equals("a.png (7 B)\n\nlook");
        assert s.decline(s.pendingPrompt().shareId) && ends[0] == 2;
        assert s.receive("", new Fake()) && s.confirm(s.pendingPrompt().shareId, g);
        ShareState.Attempt post = s.onCheckResult(s.beginCheck(g, 1), true, g, 1).handoff;
        assert post.files != null && s.beginPost(post, g, 1) && ends[0] == 2;
        assert s.finishPost(post, g, 1) && ends[0] == 3;
        assert s.receive("", new Fake());
        s.forget();
        assert ends[0] == 4;
        assert s.receive("text only") && s.pendingPrompt() == null;
    }
}
