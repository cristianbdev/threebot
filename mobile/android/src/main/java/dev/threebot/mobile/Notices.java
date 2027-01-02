package dev.threebot.mobile;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Person;
import android.content.Context;
import android.content.Intent;
import android.content.LocusId;
import android.content.pm.ShortcutInfo;
import android.content.pm.ShortcutManager;
import android.content.res.Resources;
import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.graphics.BitmapShader;
import android.graphics.Canvas;
import android.graphics.Matrix;
import android.graphics.Paint;
import android.graphics.Shader;
import android.graphics.drawable.Icon;
import android.net.Uri;
import android.os.Build;
import android.service.notification.StatusBarNotification;
import android.util.Base64;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

/**
 * Shows and takes back the phone's notices. A notice keeps the gateway's tag, so a newer one about the
 * same thing replaces it, and from Android 11 it is a conversation with the Bot's own face.
 */
final class Notices {
    /** One id for every notice: the tag tells them apart. Also keeps them apart from any other notification of the app. */
    private static final int ID = 7;
    static final String ACTION = "dev.threebot.mobile.NOTICE", EXTRA_PATH = "path", EXTRA_ORIGIN = "origin";
    private static final String EXTRA_SENT = "threebot.sentAt", EXTRA_ABOUT = "threebot.about";
    private static final int FACE = 192;

    private Notices() { }

    /** Created with the app's language, and again on each start so a language change renames them. */
    static void channels(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        manager.createNotificationChannel(channel(context, Notice.Channel.NEEDS_YOU, R.string.channel_needs_you, R.string.channel_needs_you_note, NotificationManager.IMPORTANCE_HIGH));
        manager.createNotificationChannel(channel(context, Notice.Channel.FINISHED, R.string.channel_finished, R.string.channel_finished_note, NotificationManager.IMPORTANCE_DEFAULT));
    }

    private static NotificationChannel channel(Context context, Notice.Channel which, int name, int note, int importance) {
        NotificationChannel channel = new NotificationChannel(id(which), words(context).getString(name), importance);
        channel.setDescription(words(context).getString(note));
        channel.setShowBadge(true);
        return channel;
    }

    /** The language the person chose in the web app, as on the app's own screens; a push can arrive without one open. */
    static Resources words(Context context) {
        Resources chosen = Language.resources(context, context.getSharedPreferences(MainActivity.PREFS, Context.MODE_PRIVATE).getString(MainActivity.KEY_LANGUAGE, null));
        return chosen != null ? chosen : context.getResources();
    }

    private static String id(Notice.Channel channel) { return channel == Notice.Channel.NEEDS_YOU ? "needs_you" : "finished"; }

    /** Shows the notice, or takes back the one it answers. {@code face} may be null: the copy in the push is used then. */
    static synchronized void show(Context context, Notice notice, String origin, Bitmap face, boolean quiet) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        if (notice.resolved()) {
            for (StatusBarNotification shown : manager.getActiveNotifications()) {
                if (ours(shown) && notice.tag.equals(shown.getTag()) && notice.takesBack(shown.getNotification().extras.getLong(EXTRA_SENT))) manager.cancel(shown.getTag(), ID);
            }
            return;
        }
        channels(context);
        Intent open = new Intent(context, MainActivity.class).setAction(ACTION)
            // The data only keeps one notice's tap apart from another's.
            .setData(Uri.fromParts("threebot-notice", notice.tag, null))
            .putExtra(EXTRA_PATH, notice.path).putExtra(EXTRA_ORIGIN, origin)
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
        Bitmap picture = face != null ? face : decode(bytes(notice.iconData));
        Bitmap badge = decode(bytes(notice.badgeData));
        Notification.Builder builder = new Notification.Builder(context, id(notice.channel()))
            .setContentTitle(notice.title)
            .setContentText(notice.body)
            .setSmallIcon(badge != null ? Icon.createWithBitmap(badge) : Icon.createWithResource(context, R.drawable.ic_launcher_monochrome))
            .setColor(Ui.color(context, R.color.accent))
            .setContentIntent(PendingIntent.getActivity(context, 0, open, PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE))
            .setAutoCancel(true)
            // As in Chrome: a newer notice about the same thing replaces it quietly, unless the gateway asks to alert again.
            .setOnlyAlertOnce(quiet || !notice.renotify)
            .setShowWhen(true)
            .setWhen(notice.timestamp > 0 ? notice.timestamp : System.currentTimeMillis());
        builder.getExtras().putLong(EXTRA_SENT, notice.sentAt);
        if (notice.about() != null) builder.getExtras().putString(EXTRA_ABOUT, notice.about());
        if (Build.VERSION.SDK_INT < 30 || notice.conversation() == null || !conversation(context, builder, notice, open, picture)) {
            builder.setStyle(new Notification.BigTextStyle().bigText(notice.body));
            if (picture != null) builder.setLargeIcon(round(picture));
        }
        manager.notify(notice.tag, ID, builder.build());
    }

    /** Android 11+: the Bot (or room) as a conversation, which puts its face first and lets people prioritise or silence one Bot. */
    private static boolean conversation(Context context, Notification.Builder builder, Notice notice, Intent open, Bitmap picture) {
        if (Build.VERSION.SDK_INT < 30) return false;
        String key = notice.conversation(), name = notice.conversationName();
        boolean room = notice.room != null;
        // Without a picture (an older gateway's push, offline) Android would leave the circle empty: the app's icon then.
        Icon face = picture == null ? Icon.createWithResource(context, context.getApplicationInfo().icon) : Icon.createWithAdaptiveBitmap(adaptive(picture, Ui.color(context, R.color.surface)));
        // Not marked as a bot: Android doesn't treat a chat with only bots as a conversation, and hides its face.
        Person speaker = new Person.Builder()
            .setName(room && notice.speakerName != null ? notice.speakerName : name)
            .setKey(room && notice.speaker != null ? "bot:" + notice.speaker : key).setIcon(face).build();
        try {
            ShortcutInfo.Builder shortcut = new ShortcutInfo.Builder(context, key)
                .setShortLabel(name).setLongLived(true).setLocusId(new LocusId(key)).setPerson(speaker)
                .setIcon(face).setIntent(new Intent(open).setData(Uri.fromParts("threebot-notice", key, null))
                    .putExtra(EXTRA_PATH, Notice.route(null, notice.room, notice.bot)));
            context.getSystemService(ShortcutManager.class).pushDynamicShortcut(shortcut.build());
        } catch (RuntimeException refused) { return false; /* too many or too often: an ordinary notice then */ }
        Notification.MessagingStyle style = new Notification.MessagingStyle(new Person.Builder().setName(words(context).getString(R.string.notice_you)).build())
            .addMessage(notice.message(), notice.timestamp > 0 ? notice.timestamp : System.currentTimeMillis(), speaker);
        if (room) style.setConversationTitle(name).setGroupConversation(true);
        builder.setStyle(style).setShortcutId(key).setLocusId(new LocusId(key)).setCategory(Notification.CATEGORY_MESSAGE);
        return true;
    }

    /** Whether a notice with this tag and time is still showing, so a better picture may replace it. */
    static boolean showing(Context context, Notice notice) {
        for (StatusBarNotification shown : context.getSystemService(NotificationManager.class).getActiveNotifications()) {
            if (ours(shown) && notice.tag.equals(shown.getTag())) return shown.getNotification().extras.getLong(EXTRA_SENT) == notice.sentAt;
        }
        return false;
    }

    /** The person is looking at it: a finished-work notice about it has done its job. A request stays until it is answered. */
    static void seen(Context context, String about) {
        if (about == null) return;
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (StatusBarNotification shown : manager.getActiveNotifications()) {
            if (ours(shown) && id(Notice.Channel.FINISHED).equals(shown.getNotification().getChannelId())
                && about.equals(shown.getNotification().extras.getString(EXTRA_ABOUT))) manager.cancel(shown.getTag(), ID);
        }
    }

    /** Leaving a gateway: its notices, its Bots' shortcuts and their faces go. */
    static synchronized void clear(Context context) {
        NotificationManager manager = context.getSystemService(NotificationManager.class);
        for (StatusBarNotification shown : manager.getActiveNotifications()) if (ours(shown)) manager.cancel(shown.getTag(), ID);
        if (Build.VERSION.SDK_INT >= 30) {
            ShortcutManager shortcuts = context.getSystemService(ShortcutManager.class);
            try {
                java.util.List<String> ids = new java.util.ArrayList<>();
                for (ShortcutInfo shortcut : shortcuts.getShortcuts(ShortcutManager.FLAG_MATCH_DYNAMIC | ShortcutManager.FLAG_MATCH_CACHED)) ids.add(shortcut.getId());
                shortcuts.removeDynamicShortcuts(ids);
                shortcuts.removeLongLivedShortcuts(ids);
            } catch (RuntimeException ignored) { /* the phone is locked after a restart */ }
        }
        File[] faces = faces(context).listFiles();
        if (faces != null) for (File face : faces) if (!face.delete()) face.deleteOnExit();
    }

    private static boolean ours(StatusBarNotification shown) { return shown.getId() == ID && shown.getTag() != null; }

    // ---- Faces ---------------------------------------------------------------------------------------

    private static File faces(Context context) { return new File(context.getCacheDir(), "faces"); }

    /** A Bot's picture kept from before. Its address names its look, so a new look is a new file. */
    static Bitmap face(Context context, String origin, String path) {
        return path == null ? null : decodeFile(new File(faces(context), name(origin, path)));
    }

    /** Keeps a picture the gateway answered with, and drops the same Bot's earlier look. Null when it isn't a picture. */
    static Bitmap keep(Context context, String origin, String path, byte[] data) {
        Bitmap bitmap = decode(data);
        if (bitmap == null) return null;
        File directory = faces(context), file = new File(directory, name(origin, path));
        if (!directory.isDirectory() && !directory.mkdirs()) return bitmap;
        File part = new File(directory, file.getName() + ".part");
        try {
            try (FileOutputStream out = new FileOutputStream(part)) { out.write(data); }
            if (!part.renameTo(file)) return bitmap;
            String prefix = file.getName().substring(0, 17);
            File[] others = directory.listFiles((dir, other) -> other.startsWith(prefix) && !other.equals(file.getName()));
            if (others != null) for (File old : others) if (!old.delete()) old.deleteOnExit();
        } catch (IOException full) { /* shown now, fetched again next time */ }
        return bitmap;
    }

    private static String name(String origin, String path) {
        int query = path.indexOf('?');
        return hash(origin + (query < 0 ? path : path.substring(0, query))) + "-" + hash(path);
    }

    private static String hash(String text) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256").digest(text.getBytes(StandardCharsets.UTF_8));
            StringBuilder out = new StringBuilder();
            for (int i = 0; i < 8; i++) out.append(String.format(java.util.Locale.ROOT, "%02x", digest[i]));
            return out.toString();
        } catch (NoSuchAlgorithmException impossible) { throw new IllegalStateException(impossible); }
    }

    private static byte[] bytes(String base64) {
        if (base64 == null) return null;
        try { return Base64.decode(base64, Base64.DEFAULT); } catch (IllegalArgumentException damaged) { return null; }
    }

    private static Bitmap decodeFile(File file) {
        if (!file.isFile()) return null;
        try { return decode(java.nio.file.Files.readAllBytes(file.toPath())); } catch (IOException gone) { return null; }
    }

    private static Bitmap decode(byte[] data) {
        if (data == null || data.length == 0) return null;
        BitmapFactory.Options bounds = new BitmapFactory.Options();
        bounds.inJustDecodeBounds = true;
        BitmapFactory.decodeByteArray(data, 0, data.length, bounds);
        if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null;
        BitmapFactory.Options options = new BitmapFactory.Options();
        options.inSampleSize = 1;
        while (bounds.outWidth / (options.inSampleSize * 2) >= FACE && bounds.outHeight / (options.inSampleSize * 2) >= FACE) options.inSampleSize *= 2;
        return BitmapFactory.decodeByteArray(data, 0, data.length, options);
    }

    /** The square picture as a circle, for the large icon of an ordinary notice. */
    private static Bitmap round(Bitmap picture) {
        Bitmap out = Bitmap.createBitmap(FACE, FACE, Bitmap.Config.ARGB_8888);
        new Canvas(out).drawCircle(FACE / 2f, FACE / 2f, FACE / 2f, fill(picture, FACE, 0));
        return out;
    }

    /** An adaptive icon shows the middle two thirds of its picture, so the face gets that much and its edge colours run on outside. Android paints what is transparent black, so it gets a background. */
    private static Bitmap adaptive(Bitmap picture, int background) {
        int size = FACE * 3 / 2;
        Bitmap out = Bitmap.createBitmap(size, size, Bitmap.Config.ARGB_8888);
        Canvas canvas = new Canvas(out);
        canvas.drawColor(background);
        canvas.drawPaint(fill(picture, FACE, FACE / 4f));
        return out;
    }

    private static Paint fill(Bitmap picture, int size, float inset) {
        BitmapShader shader = new BitmapShader(picture, Shader.TileMode.CLAMP, Shader.TileMode.CLAMP);
        Matrix matrix = new Matrix();
        matrix.setScale(size / (float) picture.getWidth(), size / (float) picture.getHeight());
        matrix.postTranslate(inset, inset);
        shader.setLocalMatrix(matrix);
        Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG | Paint.FILTER_BITMAP_FLAG);
        paint.setShader(shader);
        return paint;
    }
}
