package dev.threebot.mobile;

import android.net.Uri;
import android.util.Base64;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebView;
import java.io.IOException;
import java.util.Map;

/**
 * Saves a file the page made itself (a {@code blob:} address, which only the page can read). The app asks the
 * page for it over a private message port and gets it back one piece at a time, so a large file is never held
 * in the app's memory. Gateways from before this answer "error" or nothing.
 */
final class PageSave {
    private static final long ANSWER_MS = 10_000;
    private static final int MAX_PIECE = 1 << 20;

    interface Done { void done(String savedName); }

    private final MainActivity activity;
    private final WebMessagePort port;
    private final Done done;
    private final int run = Downloads.run();
    private final Runnable silence = () -> end(null);
    private Downloads out;
    private String name;
    private long expected, written;
    private volatile boolean ended;

    static PageSave start(MainActivity activity, WebView web, Gateway gateway, String url, Done done) {
        WebMessagePort[] ports = web.createWebMessageChannel();
        PageSave save = new PageSave(activity, ports[0], done);
        web.postWebMessage(new WebMessage("{\"type\":\"threebot.save\",\"url\":" + Json.quote(url) + "}", new WebMessagePort[]{ports[1]}), Uri.parse(gateway.origin));
        return save;
    }

    private PageSave(MainActivity activity, WebMessagePort port, Done done) {
        this.activity = activity;
        this.port = port;
        this.done = done;
        port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
            @Override public void onMessage(WebMessagePort from, WebMessage message) { receive(message == null ? null : message.getData()); }
        }, activity.main);
        activity.main.postDelayed(silence, ANSWER_MS);
    }

    /** The page left, or the app is closing. */
    void cancel() { end(null); }

    private void receive(String data) {
        if (ended) return;
        activity.main.removeCallbacks(silence);
        if (data == null || data.length() > MAX_PIECE) { end(null); return; }
        activity.background(() -> {
            boolean ok = false, last = false;
            synchronized (this) {
                try {
                    if (!ended) {
                        if (out == null) begin(data);
                        else if (data.equals("end")) {
                            last = true;
                            if (written != expected) throw new IOException("Incomplete");
                            out.finish();
                        } else {
                            byte[] piece = Base64.decode(data, Base64.DEFAULT);
                            written += piece.length;
                            if (piece.length == 0 || written > expected) throw new IOException("Unexpected bytes");
                            out.write(piece);
                        }
                        ok = true;
                    }
                } catch (IOException | RuntimeException failed) { /* reported below */ }
            }
            boolean good = ok, finished = last;
            activity.foreground(() -> {
                if (ended) return;
                if (!good || finished) { end(good ? name : null); return; }
                activity.main.postDelayed(silence, ANSWER_MS);
                try { port.postMessage(new WebMessage("next")); } catch (RuntimeException closed) { end(null); }
            });
        });
    }

    private void begin(String data) throws IOException {
        Object head = Json.parse(data);
        Object title = head instanceof Map ? ((Map<?, ?>) head).get("name") : null;
        Object type = head instanceof Map ? ((Map<?, ?>) head).get("mimeType") : null;
        Object size = head instanceof Map ? ((Map<?, ?>) head).get("size") : null;
        if (!(title instanceof String) || !(size instanceof Double) || (Double) size < 0) throw new IOException("Not a file");
        name = ShareFile.cleanName((String) title);
        expected = ((Double) size).longValue();
        out = Downloads.create(activity, run, name, type instanceof String ? (String) type : null);
    }

    private void end(String saved) {
        if (ended) return;
        ended = true;
        activity.main.removeCallbacks(silence);
        try { port.close(); } catch (RuntimeException ignored) { }
        // Its own thread: the app's pool may already be closing.
        new Thread(() -> { synchronized (this) { if (out != null) out.discard(); } }).start();
        done.done(saved);
    }
}
