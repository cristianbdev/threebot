package dev.threebot.mobile;

import com.sun.net.httpserver.HttpServer;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;

import static dev.threebot.mobile.Notice.Channel.*;

// Uses only the JDK: what a push may say and open, what the page shows, and the registration.
public class PushTest {
    private static final String KEY = "B" + "a".repeat(86);

    public static void main(String[] args) throws Exception {
        notices();
        routes();
        views();
        records();
        lost();
        media();
        posts();
        System.out.println("Push notice, link, presence and registration checks passed.");
    }

    static void notices() {
        Notice done = Notice.parse("{\"title\":\"Alpha · Daily brief\",\"name\":\"Alpha\",\"body\":\"Done\",\"tag\":\"bot:alpha:finished\",\"url\":\"/?bot=alpha\",\"bot\":\"alpha\",\"thread\":\"t1\","
            + "\"icon\":\"/api/bots/alpha/avatar.png?v=abc\",\"badge\":\"/api/bots/alpha/badge.png\",\"iconData\":\"data:image/webp;base64,UklG\",\"badgeData\":\"data:image/png;base64,iVBO\",\"timestamp\":1700000000000,\"sentAt\":1700000000500,\"kind\":\"finished\"}");
        assert done.channel() == FINISHED && !done.resolved() && !done.renotify;
        assert done.title.equals("Alpha · Daily brief") && done.conversationName().equals("Alpha") && done.conversation().equals("bot:alpha");
        assert done.about().equals("thread:t1") && done.sentAt == 1700000000500L && done.timestamp == 1700000000000L;
        assert done.icon.equals("/api/bots/alpha/avatar.png?v=abc") && done.iconData.equals("UklG") && done.badgeData.equals("iVBO");
        assert done.message().equals("Daily brief · Done");
        Notice waiting = Notice.parse("{\"title\":\"Alpha\",\"body\":\"May I?\",\"tag\":\"w\",\"bot\":\"alpha\",\"kind\":\"waiting\",\"renotify\":true,\"timestamp\":100}");
        assert waiting.channel() == NEEDS_YOU && waiting.renotify && waiting.sentAt == 100 && waiting.about().equals("bot:alpha");
        assert waiting.conversationName().equals("Alpha") : "an older gateway sends no name";
        assert waiting.message().equals("May I?");
        Notice room = Notice.parse("{\"title\":\"Launch\",\"name\":\"Alpha\",\"body\":\"x\",\"tag\":\"r\",\"room\":\"launch\",\"bot\":\"alpha\",\"thread\":\"t\"}");
        assert room.conversation().equals("room:launch") && room.about().equals("room:launch") && room.conversationName().equals("Launch");
        // A resolution takes back what it answers, never a newer request with the same tag.
        Notice resolved = Notice.parse("{\"kind\":\"resolved\",\"tag\":\"w\",\"sentAt\":200}");
        assert resolved.resolved() && resolved.takesBack(100) && resolved.takesBack(200) && !resolved.takesBack(201) && resolved.takesBack(0);
        assert !waiting.takesBack(100);
        // Outside input: nothing but the gateway's own pictures, and no crash on nonsense.
        Notice odd = Notice.parse("{\"title\":5,\"icon\":\"https://evil.example/x.png\",\"badge\":\"//evil.example/x\",\"iconData\":\"https://evil.example\",\"bot\":\"../a\",\"room\":\"a b\",\"timestamp\":\"now\",\"tag\":\"" + "t".repeat(600) + "\"}");
        assert odd.title.equals("Threebot") && odd.body.isEmpty() && odd.tag.equals("threebot") && odd.path.equals("/");
        assert odd.icon == null && odd.badge == null && odd.iconData == null && odd.bot == null && odd.room == null && odd.timestamp == 0;
        assert Notice.parse("{\"icon\":\"/../../x\"}").icon == null;
        assert Notice.parse("not json") == null && Notice.parse("[]") == null && Notice.parse("") == null;
    }

    static void routes() {
        assert Notice.route("/?bot=alpha&thread=thread-1&environment=env-1&request=req:1", null, null).equals("/?bot=alpha&thread=thread-1&environment=env-1&request=req%3A1");
        assert Notice.route("/?room=launch", null, null).equals("/?room=launch");
        assert Notice.route("/?bot=env%3Aalpha", null, null).equals("/?bot=env%3Aalpha");
        assert Notice.route("/?bot=alpha&next=https://evil.example", null, null).equals("/?bot=alpha") : "only known parts survive";
        for (String bad : new String[]{"https://evil.example/?bot=a", "//evil.example/?bot=a", "/\\evil.example?bot=a", "javascript:alert(1)", "/?bot=%2F..%2Fx", "/?bot=%zz", "", null}) {
            assert Notice.route(bad, null, null).equals("/") : bad;
            assert Notice.route(bad, null, "alpha").equals("/?bot=alpha") : bad;
            assert Notice.route(bad, "launch", "alpha").equals("/?room=launch") : bad;
        }
    }

    static void views() {
        Gateway g = Gateway.parse("https://work.example.com", false);
        assert Notice.View.of(g, "https://work.example.com/?bot=alpha").key().equals("bot:alpha");
        assert Notice.View.of(g, "https://work.example.com/?bot=alpha&thread=t%3A1").key().equals("thread:t:1");
        assert Notice.View.of(g, "https://work.example.com/?room=launch&bot=alpha").key().equals("room:launch");
        assert Notice.View.of(g, "https://work.example.com/").key() == null;
        assert Notice.View.of(g, "https://other.example.com/?bot=alpha").key() == null;
        assert Notice.View.of(g, null).key() == null && Notice.View.of(null, "https://work.example.com/?bot=a").key() == null;
        assert Notice.View.of(g, "https://work.example.com/?bot=alpha").report("https://push.example/1").equals("{\"endpoint\":\"https://push.example/1\",\"bot\":\"alpha\",\"room\":null,\"thread\":null}");
        assert Notice.View.NOTHING.report("e").equals("{\"endpoint\":\"e\",\"bot\":null,\"room\":null,\"thread\":null}");
    }

    static void records() {
        Gateway a = Gateway.parse("https://a.example", false), b = Gateway.parse("https://b.example", false);
        PushRecord start = PushRecord.start("i1", a, KEY, 5);
        assert !start.ready() && !PushRecord.load(start.save()).ready();
        PushRecord ready = PushRecord.load(start.at("https://fcm.googleapis.com/fcm/send/x:\"y", "pub", "auth").save());
        assert ready.ready() && ready.instance.equals("i1") && ready.endpoint.equals("https://fcm.googleapis.com/fcm/send/x:\"y") && ready.auth.equals("auth");
        assert ready.gateway.same(a) && !ready.gateway.same(b) && ready.made == 5 && ready.lost == 0 && !ready.held && !ready.gone;
        // A computer paired over Wi-Fi keeps its certificate, so its pushes are set up over the same trust as its page.
        Gateway paired = Gateway.pairing("https://mac.local:3788/#threebot-pin=" + "ab".repeat(32));
        PushRecord local = PushRecord.load(PushRecord.start("i2", paired, KEY, 5).save());
        assert local.gateway.pin.equals("ab".repeat(32)) && local.origin.equals("https://mac.local:3788") && local.gateway.same(paired);
        assert !local.gateway.same(Gateway.parse("https://mac.local:3788", false)) && !local.gateway.same(Gateway.pairing("https://mac.local:3788/#threebot-pin=" + "cd".repeat(32)));
        Map<?, ?> body = (Map<?, ?>) Json.parse(ready.subscription("https://old.example/1"));
        assert body.get("replaces").equals("https://old.example/1") && ((Map<?, ?>) ((Map<?, ?>) body.get("subscription")).get("keys")).get("p256dh").equals("pub");
        assert !((Map<?, ?>) Json.parse(ready.subscription(null))).containsKey("replaces");
        for (String damaged : new String[]{null, "", "{", "[]", "{\"instance\":\"a\"}"}) assert PushRecord.load(damaged) == null : damaged;

        assert PushRecord.Support.parse("{\"publicKey\":\"" + KEY + "\",\"registered\":true}").registered;
        assert !PushRecord.Support.parse("{\"publicKey\":\"" + KEY + "\"}").registered;
        assert PushRecord.Support.parse("{\"publicKey\":\"\"}") == null && PushRecord.Support.parse("<html>") == null && PushRecord.Support.parse("{}") == null;

        assert PushRecord.testProblem("{\"sent\":1,\"removed\":0}") == null;
        assert PushRecord.testProblem("{\"sent\":0,\"removed\":1,\"error\":\"410 gone\"}").equals("410 gone");
        assert PushRecord.testRemoved("{\"sent\":0,\"removed\":1}") && !PushRecord.testRemoved("{\"sent\":1,\"removed\":0}") && !PushRecord.testRemoved("{}") && !PushRecord.testRemoved("oops");
        assert PushRecord.testProblem("{\"sent\":0}").isEmpty() && PushRecord.testProblem("oops").isEmpty();
    }

    /** When a registration is given up for a new one, and how often. */
    static void lost() {
        PushRecord.Support has = says(KEY, ",\"registered\":true"), hasNot = says(KEY, ",\"registered\":false"), silent = says(KEY, ""), other = says("B" + "b".repeat(86), ",\"registered\":true");
        long minute = 60_000, day = 24 * 60 * minute, t = 1_700_000_000_000L;
        PushRecord start = PushRecord.start("i1", Gateway.parse("https://a.example", false), KEY, t), fresh = start.at("https://push.example/1", "pub", "auth");
        // Not sent yet, or the gateway never answered: the same endpoint goes again.
        assert !start.spent(hasNot) && !fresh.spent(hasNot) && !fresh.spent(has);
        // The gateway had it and let go of it. Sending it again would bring a dead endpoint back.
        PushRecord held = PushRecord.load(fresh.accepted().save());
        assert held.held && held.spent(hasNot) && !held.spent(has) && !held.spent(silent) : "an older gateway that doesn't say isn't one that lost it";
        // Another key needs another registration, whatever the gateway holds. So does one the push service dropped.
        assert held.spent(other) && fresh.spent(other) && start.spent(other) && PushRecord.load(fresh.dropped().save()).spent(has) && start.dropped().spent(has);
        // Google moved the endpoint: the gateway hasn't seen the new one.
        assert !held.at("https://push.example/2", "pub", "auth").spent(hasNot);

        // The first is replaced at once, then it slows down, and stops after three that were lost too.
        assert held.rest(t) == 0;
        PushRecord second = PushRecord.load(held.next("i2", KEY, t).save());
        assert second.instance.equals("i2") && !second.ready() && !second.held && !second.gone && second.lost == 1 && second.made == t;
        assert second.rest(t) == minute && second.rest(t + minute - 1) == 1 && second.rest(t + minute) == 0;
        PushRecord third = second.next("i3", KEY, t), fourth = third.next("i4", KEY, t);
        assert third.rest(t) == 10 * minute && third.rest(t + 10 * minute) == 0;
        assert fourth.rest(t) == PushRecord.STOP && fourth.rest(t + day - 1) == PushRecord.STOP && fourth.rest(t + day) == 0;
        // After that one a day, not three in a row again.
        assert fourth.next("i5", KEY, t + day).rest(t + day) == PushRecord.STOP;
        // A push that arrived, or "Try again", starts the count over. So does a clock moved back.
        assert fourth.trusted().rest(t) == 0 && PushRecord.load(fourth.trusted().save()).lost == 0 && fourth.rest(t - 1) == 0;
        // What was dropped stays dropped when the person tries again.
        assert fourth.dropped().trusted().spent(has);
    }

    private static PushRecord.Support says(String key, String more) { return PushRecord.Support.parse("{\"publicKey\":\"" + key + "\"" + more + "}"); }

    /** A Bot's message can show a picture from any address, also the gateway's sign-out. */
    static void media() {
        assert PushRecord.media(Map.of("Accept", "image/avif,image/webp,image/apng,*/*;q=0.8")) && PushRecord.media(Map.of("accept", "*/*", "range", "bytes=0-"));
        assert !PushRecord.media(Map.of("Accept", "*/*", "User-Agent", "x")) && !PushRecord.media(Map.of());
    }

    static void posts() throws Exception {
        List<String> seen = new ArrayList<>();
        HttpServer server = HttpServer.create(new InetSocketAddress(InetAddress.getLoopbackAddress(), 0), 0);
        server.createContext("/api/push/subscribe", exchange -> {
            seen.add(exchange.getRequestMethod() + " " + exchange.getRequestHeaders().getFirst("Cookie") + " "
                + exchange.getRequestHeaders().getFirst("Content-Type") + " " + new String(exchange.getRequestBody().readAllBytes(), StandardCharsets.UTF_8));
            exchange.sendResponseHeaders(409, 2);
            exchange.getResponseBody().write("{}".getBytes(StandardCharsets.UTF_8));
            exchange.close();
        });
        server.start();
        try {
            Gateway g = Gateway.parse("http://127.0.0.1:" + server.getAddress().getPort(), true);
            GatewayHttp.Response answer = new GatewayHttp(g, "test").post("/api/push/subscribe", "s=1", "{\"a\":\"é\"}");
            assert answer.status == 409 && answer.text().equals("{}");
            assert seen.get(0).equals("POST s=1 application/json {\"a\":\"é\"}") : seen;
        } finally { server.stop(0); }
    }
}
