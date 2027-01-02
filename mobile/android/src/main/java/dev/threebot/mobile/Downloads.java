package dev.threebot.mobile;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import java.io.File;
import java.io.FileNotFoundException;
import java.io.FileOutputStream;
import java.io.FilterOutputStream;
import java.io.IOException;
import java.io.OutputStream;
import java.util.concurrent.atomic.AtomicInteger;

/**
 * One file written into Android's Downloads by the app itself, for what Android's own download service can't
 * fetch. It appears there only when complete; an unfinished one is removed.
 */
final class Downloads extends FilterOutputStream {
    /** Moves on when the gateway is forgotten: what started before that is dropped. */
    private static final AtomicInteger RUN = new AtomicInteger();

    private final int run;
    private final ContentResolver resolver;
    private final Uri row;
    private final File file;
    private boolean done;

    private Downloads(int run, OutputStream out, ContentResolver resolver, Uri row, File file) {
        super(out);
        this.run = run;
        this.resolver = resolver;
        this.row = row;
        this.file = file;
    }

    /** Ask for it before starting, on the main thread, and pass it to {@link #create}. */
    static int run() { return RUN.get(); }

    static boolean stopped(int run) { return run != RUN.get(); }

    /** Drops every download still running. */
    static void stopAll() { RUN.incrementAndGet(); }

    static Downloads create(Context context, int run, String rawName, String rawType) throws IOException {
        String name = ShareFile.cleanName(rawName), type = ShareFile.cleanType(rawType);
        if (Build.VERSION.SDK_INT >= 29) {
            ContentResolver resolver = context.getContentResolver();
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
            values.put(MediaStore.MediaColumns.MIME_TYPE, type);
            values.put(MediaStore.MediaColumns.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS);
            values.put(MediaStore.MediaColumns.IS_PENDING, 1);
            try {
                Uri row = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                OutputStream out = row == null ? null : resolver.openOutputStream(row);
                if (out == null) throw new FileNotFoundException();
                return new Downloads(run, out, resolver, row, null);
            } catch (RuntimeException refused) { throw new IOException(refused); }
        }
        // Older Android would need the storage permission for the shared folder: the app's own folder, as for other downloads.
        File folder = context.getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS);
        if (folder == null) throw new FileNotFoundException();
        File file = new File(folder, name);
        for (int copy = 1; !file.createNewFile(); copy++) {
            int dot = name.lastIndexOf('.');
            file = new File(folder, dot > 0 ? name.substring(0, dot) + " (" + copy + ")" + name.substring(dot) : name + " (" + copy + ")");
        }
        return new Downloads(run, new FileOutputStream(file), null, null, file);
    }

    @Override public void write(byte[] bytes, int offset, int length) throws IOException {
        if (stopped(run)) throw new IOException("Stopped");
        out.write(bytes, offset, length);
    }

    /** Finishes the file and shows it in Downloads. */
    void finish() throws IOException {
        if (stopped(run)) throw new IOException("Stopped");
        close();
        if (row != null && Build.VERSION.SDK_INT >= 29) {
            ContentValues values = new ContentValues();
            values.put(MediaStore.MediaColumns.IS_PENDING, 0);
            try { if (resolver.update(row, values, null, null) != 1) throw new FileNotFoundException(); }
            catch (RuntimeException refused) { throw new IOException(refused); }
        }
        done = true;
    }

    /** Removes an unfinished file; a finished one stays. */
    void discard() {
        if (done) return;
        done = true;
        try { close(); } catch (IOException ignored) { }
        try {
            if (row != null) resolver.delete(row, null, null);
            else if (file != null && !file.delete()) file.deleteOnExit();
        } catch (RuntimeException ignored) { }
    }
}
