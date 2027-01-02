package dev.threebot.mobile;

import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

/**
 * The rules for files other apps share, without Android types so they are tested on the JDK. The limits are
 * the web app's own (web/src/lib/shareTarget.ts). Names, types and sizes come from the sharing app, so
 * they are only ever shown or used after passing through here.
 */
final class ShareFile {
    static final int MAX_FILES = 10;
    /** Files past the tenth are named as left out, up to here; the rest are not looked at. */
    static final int MAX_LISTED = 20;
    static final long MAX_BYTES = 100L * 1024 * 1024;
    private static final int MAX_NAME = 200, MAX_TYPE = 120;
    /** Served by the app inside the web view only; never asked of the gateway. */
    static final String PATH = "/__threebot-native-share__/";
    private static final Pattern ROUTE = Pattern.compile("^" + PATH + "([0-9a-f]{32})/([0-9])$");
    private static final Pattern TYPE = Pattern.compile("[a-z0-9][a-z0-9!#$&^_.+-]*/[a-z0-9][a-z0-9!#$&^_.+-]*");

    final String name, type;
    /** What the sharing app says, or -1. Only a hint: the bytes are counted as they are read. */
    final long size;
    /** Why it can't be sent ("too-large", "too-many", "unreadable"), or null. */
    final String reason;

    ShareFile(String name, String type, long size, String reason) {
        this.name = name;
        this.type = type;
        this.size = size;
        this.reason = reason;
    }

    static ShareFile of(int index, String name, String type, long size, boolean readable) {
        String reason = index >= MAX_FILES ? "too-many" : !readable ? "unreadable" : size > MAX_BYTES ? "too-large" : null;
        return new ShareFile(cleanName(name), cleanType(type), Math.max(-1, size), reason);
    }

    /** Text shared with a picture in the clip is the text: Chrome puts a page's icon there, only for the share sheet to show. */
    static boolean clipHoldsFiles(int streams, boolean text) { return streams == 0 && !text; }

    /** A name, never a path, with nothing that could hide or reorder what the person reads. */
    static String cleanName(String raw) {
        if (raw == null) return "file";
        StringBuilder out = new StringBuilder();
        String last = raw.substring(Math.max(raw.lastIndexOf('/'), raw.lastIndexOf('\\')) + 1);
        for (int i = 0; i < last.length(); ) {
            int c = last.codePointAt(i);
            i += Character.charCount(c);
            int kind = Character.getType(c);
            if (kind == Character.CONTROL || kind == Character.FORMAT || kind == Character.SURROGATE || kind == Character.UNASSIGNED
                || kind == Character.LINE_SEPARATOR || kind == Character.PARAGRAPH_SEPARATOR || kind == Character.PRIVATE_USE) continue;
            if (":*?\"<>|".indexOf(c) >= 0) c = '_';
            out.appendCodePoint(c);
        }
        String name = out.toString().trim();
        while (name.startsWith(".")) name = name.substring(1).trim();
        if (name.length() > MAX_NAME) {
            // Keep the ending: it says what the file is.
            int dot = name.lastIndexOf('.');
            String end = dot > 0 && name.length() - dot <= 16 ? name.substring(dot) : "";
            int cut = MAX_NAME - end.length();
            if (Character.isHighSurrogate(name.charAt(cut - 1))) cut--;
            name = name.substring(0, cut) + end;
        }
        return name.isEmpty() ? "file" : name;
    }

    static String cleanType(String raw) {
        String type = raw == null ? "" : raw.split(";", 2)[0].trim().toLowerCase(Locale.ROOT);
        return type.length() <= MAX_TYPE && TYPE.matcher(type).matches() ? type : "application/octet-stream";
    }

    static String size(long bytes) {
        if (bytes < 0) return "";
        if (bytes < 1024) return bytes + " B";
        if (bytes < 1024 * 1024) return Math.round(bytes / 1024.0) + " KB";
        if (bytes < 1024L * 1024 * 1024) return Math.round(bytes / (1024.0 * 1024)) + " MB";
        return String.format(Locale.ROOT, "%.1f GB", bytes / (1024.0 * 1024 * 1024));
    }

    /** Which file a request asks for, or -1. The token is new for every share, so no page can guess a route. */
    static int route(String path, String token) {
        Matcher match = ROUTE.matcher(path == null ? "" : path);
        return match.matches() && match.group(1).equals(token) ? match.group(2).charAt(0) - '0' : -1;
    }

    /** What the page receives: {@code {"type":"threebot.share.files","text":…,"files":[…]}}. The bytes follow when it asks. */
    static String message(String text, List<ShareFile> files, String token) {
        StringBuilder out = new StringBuilder("{\"type\":\"threebot.share.files\",\"text\":").append(Json.quote(text == null ? "" : text)).append(",\"files\":[");
        for (int i = 0; i < files.size(); i++) {
            ShareFile file = files.get(i);
            if (i > 0) out.append(',');
            out.append("{\"name\":").append(Json.quote(file.name)).append(",\"mimeType\":").append(Json.quote(file.type))
                .append(",\"size\":").append(Math.max(0, file.size));
            if (file.reason != null) out.append(",\"reason\":").append(Json.quote(file.reason));
            else out.append(",\"path\":").append(Json.quote(PATH + token + "/" + i));
            out.append('}');
        }
        return out.append("]}").toString();
    }

    /**
     * Ends one byte past the limit, whatever size the sharing app claimed, so the page sees the file is too large.
     * Fails once the share ends.
     */
    static final class Limited extends FilterInputStream {
        private final AtomicBoolean ended;
        private final Runnable progress;
        private long left = MAX_BYTES + 1;

        Limited(InputStream in, AtomicBoolean ended, Runnable progress) {
            super(in);
            this.ended = ended;
            this.progress = progress;
        }

        private int count(int n) throws IOException {
            if (ended.get()) throw new IOException("Share ended");
            progress.run();
            if (n > 0) left -= n;
            return n;
        }

        @Override public int read() throws IOException {
            if (left == 0) return -1;
            int value = super.read();
            count(value < 0 ? 0 : 1);
            return value;
        }

        @Override public int read(byte[] buffer, int offset, int length) throws IOException {
            return left == 0 && length > 0 ? -1 : count(super.read(buffer, offset, (int) Math.min(length, left)));
        }
        @Override public long skip(long n) { return 0; }
        @Override public boolean markSupported() { return false; }
    }
}
