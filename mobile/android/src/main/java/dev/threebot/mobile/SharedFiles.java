package dev.threebot.mobile;

import android.content.ClipData;
import android.content.ContentResolver;
import android.content.Context;
import android.content.Intent;
import android.content.pm.ProviderInfo;
import android.database.Cursor;
import android.net.Uri;
import android.os.SystemClock;
import android.provider.OpenableColumns;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.ByteArrayInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.security.SecureRandom;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Files another app shared, until they are handed to the page. The app keeps no copy: when the page asks for a
 * file (ShareFile.PATH, answered here and never sent to the gateway) its bytes stream straight from the sharing
 * app's content URI. Every URI is hostile input: only content:// from other apps is opened, never a path or one
 * of this app's own providers.
 */
final class SharedFiles implements ShareState.Files {
    private final List<Uri> uris;
    final List<ShareFile> files;
    private final String token;
    private final AtomicBoolean ended = new AtomicBoolean();
    private volatile long lastRead, opening;
    /** How long a sharing app may take to open a file, such as one it fetches from the cloud first. */
    private static final long OPEN_MS = 5 * 60_000;

    private SharedFiles(List<Uri> uris, List<ShareFile> files) {
        this.uris = uris;
        this.files = files;
        byte[] random = new byte[16];
        new SecureRandom().nextBytes(random);
        StringBuilder hex = new StringBuilder();
        for (byte b : random) hex.append(Character.forDigit((b >> 4) & 15, 16)).append(Character.forDigit(b & 15, 16));
        token = hex.toString();
    }

    /** The shared URIs of a SEND or SEND_MULTIPLE intent, which may also hold {@code text}. Another app built the extras, so reading them may throw. */
    @SuppressWarnings("deprecation") // typed getters need Android 13
    static List<Uri> uris(Intent intent, boolean text) {
        List<Uri> out = new ArrayList<>();
        try {
            if (Intent.ACTION_SEND_MULTIPLE.equals(intent.getAction())) {
                List<?> many = intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
                if (many != null) for (Object item : many) if (item instanceof Uri && out.size() < ShareFile.MAX_LISTED) out.add((Uri) item);
            } else {
                Object one = intent.getParcelableExtra(Intent.EXTRA_STREAM);
                if (one instanceof Uri) out.add((Uri) one);
            }
            ClipData clip = intent.getClipData();
            if (clip != null && ShareFile.clipHoldsFiles(out.size(), text)) {
                for (int i = 0; i < clip.getItemCount() && out.size() < ShareFile.MAX_LISTED; i++) {
                    if (clip.getItemAt(i).getUri() != null) out.add(clip.getItemAt(i).getUri());
                }
            }
        } catch (RuntimeException malformed) { return Collections.emptyList(); }
        return out;
    }

    /** Asks each sharing app what its files are. Call it off the main thread: the answer may take as long as it likes. */
    static SharedFiles describe(Context context, List<Uri> uris) {
        List<ShareFile> files = new ArrayList<>();
        for (int i = 0; i < uris.size(); i++) files.add(describe(context, i, uris.get(i)));
        return new SharedFiles(new ArrayList<>(uris), files);
    }

    private static ShareFile describe(Context context, int index, Uri uri) {
        if (!allowed(context, uri)) return ShareFile.of(index, null, null, -1, false);
        ContentResolver resolver = context.getContentResolver();
        String name = null, type = null;
        long size = -1;
        try { type = resolver.getType(uri); } catch (RuntimeException ignored) { }
        try (Cursor cursor = resolver.query(uri, new String[]{OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE}, null, null, null)) {
            if (cursor != null && cursor.moveToFirst()) {
                int nameColumn = cursor.getColumnIndex(OpenableColumns.DISPLAY_NAME), sizeColumn = cursor.getColumnIndex(OpenableColumns.SIZE);
                if (nameColumn >= 0) name = cursor.getString(nameColumn);
                if (sizeColumn >= 0 && !cursor.isNull(sizeColumn)) size = cursor.getLong(sizeColumn);
            }
        } catch (RuntimeException ignored) { /* the name and size are only hints */ }
        if (name == null) name = uri.getLastPathSegment();
        return ShareFile.of(index, name, type, size, true);
    }

    /** Only another app's provider: one of ours would hand over this app's own files on a stranger's behalf. */
    static boolean allowed(Context context, Uri uri) {
        if (!ContentResolver.SCHEME_CONTENT.equals(uri.getScheme()) || uri.getAuthority() == null) return false;
        // The user id before @ picks another profile's provider of the same name.
        String authority = uri.getAuthority().substring(uri.getAuthority().lastIndexOf('@') + 1);
        if (authority.startsWith(context.getPackageName())) return false;
        ProviderInfo provider = context.getPackageManager().resolveContentProvider(authority, 0);
        return provider == null || !context.getPackageName().equals(provider.packageName);
    }

    boolean sendable() {
        for (ShareFile file : files) if (file.reason == null) return true;
        return false;
    }

    /** The names and sizes, one per line, for the question the app asks first. */
    @Override public String summary() {
        StringBuilder out = new StringBuilder();
        for (ShareFile file : files) {
            if (file.reason != null) continue;
            if (out.length() > 0) out.append('\n');
            out.append(file.name);
            if (file.size >= 0) out.append(" (").append(ShareFile.size(file.size)).append(')');
        }
        return out.toString();
    }

    String message(String text) { return ShareFile.message(text, files, token); }

    /** Whether the page read any bytes in the last {@code ms}, or the sharing app is still opening a file. */
    boolean active(long ms) {
        long now = SystemClock.elapsedRealtime(), since = opening;
        return (lastRead != 0 && now - lastRead < ms) || (since != 0 && now - since < OPEN_MS);
    }

    /** Stops any read still running. The URIs are not opened again. */
    @Override public void end() { ended.set(true); }

    static boolean isRoute(Uri url) { return url.getPath() != null && url.getPath().startsWith(ShareFile.PATH); }

    /** Answers the page's request for one file, on a web view thread. 410 says the whole share is over; HEAD only asks that. */
    static WebResourceResponse respond(Context context, Gateway gateway, SharedFiles share, WebResourceRequest request) {
        if (gateway == null || !gateway.owns(request.getUrl().toString())) return refuse(404);
        int index = share == null || share.ended.get() ? -1 : ShareFile.route(request.getUrl().getPath(), share.token);
        if (index < 0) return refuse(410);
        if (!"GET".equals(request.getMethod()) || index >= share.files.size() || share.files.get(index).reason != null) return refuse(404);
        try {
            InputStream in = share.open(context, share.uris.get(index));
            return new WebResourceResponse("application/octet-stream", null, 200, "OK", Map.of(
                "Cache-Control", "no-store", "X-Content-Type-Options", "nosniff", "Cross-Origin-Resource-Policy", "same-origin",
                "X-Threebot-Native-Share", "1"), in);
        } catch (IOException | RuntimeException unreadable) { return refuse(404); }
    }

    private InputStream open(Context context, Uri uri) throws IOException {
        if (!allowed(context, uri)) throw new FileNotFoundException();
        InputStream in;
        opening = SystemClock.elapsedRealtime();
        try { in = context.getContentResolver().openInputStream(uri); } finally { opening = 0; }
        if (in == null) throw new FileNotFoundException();
        lastRead = SystemClock.elapsedRealtime();
        return new ShareFile.Limited(in, ended, () -> lastRead = SystemClock.elapsedRealtime());
    }

    private static WebResourceResponse refuse(int status) {
        return new WebResourceResponse("text/plain", "utf-8", status, status == 410 ? "Gone" : "Not Found", Map.of("Cache-Control", "no-store"), new ByteArrayInputStream(new byte[0]));
    }
}
