package dev.threebot.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.content.Intent;
import android.content.pm.PackageManager;
import android.content.res.Resources;
import android.graphics.Color;
import android.graphics.ImageFormat;
import android.graphics.Insets;
import android.graphics.drawable.GradientDrawable;
import android.hardware.camera2.CameraAccessException;
import android.hardware.camera2.CameraCaptureSession;
import android.hardware.camera2.CameraCharacteristics;
import android.hardware.camera2.CameraDevice;
import android.hardware.camera2.CameraManager;
import android.hardware.camera2.CaptureRequest;
import android.hardware.camera2.params.StreamConfigurationMap;
import android.media.Image;
import android.media.ImageReader;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.HandlerThread;
import android.util.Size;
import android.view.Gravity;
import android.view.Surface;
import android.view.SurfaceHolder;
import android.view.SurfaceView;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.FrameLayout;
import android.widget.TextView;
import java.nio.ByteBuffer;
import java.util.Arrays;

/**
 * The QR scanner for "Scan QR code". It asks for the camera when it opens and uses it only while it is on screen.
 * Pictures are read in memory on the phone and dropped. It returns a pairing address and nothing else:
 * connecting, and asking first, is the caller's job.
 */
public final class ScanActivity extends Activity implements SurfaceHolder.Callback {
    static final String ADDRESS = "address", PROBLEM = "problem", LANGUAGE = "language";
    private static final int REQUEST_CAMERA = 1;

    private final QrReader qr = new QrReader();
    private FrameLayout root;
    private SurfaceView preview;
    private TextView hint;
    private HandlerThread thread;
    private Handler worker;
    private CameraDevice camera;
    private ImageReader frames;
    private Size size;
    private int sensorRotation;
    private boolean resumed, surfaceReady, opening, asked, finished;
    private byte[] grey;

    private Resources words;

    @Override public Resources getResources() { return words != null ? words : super.getResources(); }

    @Override protected void onCreate(Bundle saved) {
        super.onCreate(saved);
        words = Language.resources(this, getIntent().getStringExtra(LANGUAGE));
        asked = saved != null && saved.getBoolean("asked");
        root = new FrameLayout(this);
        root.setBackgroundColor(Color.BLACK);
        preview = new SurfaceView(this);
        root.addView(preview, new FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT, Gravity.CENTER));

        View frame = new View(this);
        GradientDrawable outline = Ui.round(0, Ui.dp(this, 24));
        outline.setStroke(Ui.dp(this, 3), Color.WHITE);
        frame.setBackground(outline);
        root.addView(frame, new FrameLayout.LayoutParams(Ui.dp(this, 248), Ui.dp(this, 248), Gravity.CENTER));

        FrameLayout controls = new FrameLayout(this);
        hint = Ui.text(this, getString(R.string.scan_hint), 16, R.color.text, true);
        hint.setTextColor(Color.WHITE);
        hint.setGravity(Gravity.CENTER);
        hint.setBackground(Ui.round(0x99000000, Ui.dp(this, 14)));
        hint.setAccessibilityLiveRegion(View.ACCESSIBILITY_LIVE_REGION_POLITE);
        Ui.pad(hint, this, 16, 12);
        FrameLayout.LayoutParams top = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP | Gravity.CENTER_HORIZONTAL);
        top.setMargins(Ui.dp(this, 24), Ui.dp(this, 24), Ui.dp(this, 24), 0);
        controls.addView(hint, top);
        Button cancel = Ui.button(this, android.R.string.cancel, false);
        cancel.setTextColor(Color.WHITE);
        cancel.setBackground(Ui.round(0x99000000, Ui.dp(this, 24)));
        Ui.pad(cancel, this, 28, 0);
        cancel.setOnClickListener(v -> finish());
        FrameLayout.LayoutParams bottom = new FrameLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM | Gravity.CENTER_HORIZONTAL);
        bottom.bottomMargin = Ui.dp(this, 32);
        controls.addView(cancel, bottom);
        root.addView(controls);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            controls.setOnApplyWindowInsetsListener((view, insets) -> {
                Insets bars = insets.getInsets(WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
                return insets;
            });
        }
        setContentView(root);
        root.addOnLayoutChangeListener((v, l, t, r, b, ol, ot, or, ob) -> { if (r - l != or - ol || b - t != ob - ot) root.post(this::fit); });
        if (checkSelfPermission(Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) watchSurface();
        else if (!asked) { asked = true; requestPermissions(new String[]{Manifest.permission.CAMERA}, REQUEST_CAMERA); }
    }

    @Override protected void onSaveInstanceState(Bundle out) {
        super.onSaveInstanceState(out);
        out.putBoolean("asked", asked);
    }

    @Override public void onRequestPermissionsResult(int request, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(request, permissions, results);
        // An empty answer is an interrupted question, not a no.
        if (results.length == 0) { finish(); return; }
        if (results[0] == PackageManager.PERMISSION_GRANTED) { watchSurface(); open(); }
        else fail(R.string.scan_denied);
    }

    private void watchSurface() { preview.getHolder().addCallback(this); }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        thread = new HandlerThread("scan");
        thread.start();
        worker = new Handler(thread.getLooper());
        open();
    }

    @Override protected void onPause() {
        resumed = false;
        close();
        thread.quitSafely();
        super.onPause();
    }

    private void fail(int problem) {
        if (finished) return;
        finished = true;
        setResult(RESULT_CANCELED, new Intent().putExtra(PROBLEM, problem));
        finish();
    }

    /** Fills the screen with the picture, cropping rather than stretching it. */
    private void fit() {
        if (size == null || root.getWidth() == 0) return;
        int display = displayRotation();
        boolean swapped = (sensorRotation - display + 360) % 180 == 90;
        float wide = swapped ? size.getHeight() : size.getWidth(), high = swapped ? size.getWidth() : size.getHeight();
        float scale = Math.max(root.getWidth() / wide, root.getHeight() / high);
        FrameLayout.LayoutParams params = new FrameLayout.LayoutParams(Math.round(wide * scale), Math.round(high * scale), Gravity.CENTER);
        preview.setLayoutParams(params);
    }

    @SuppressWarnings("deprecation") // getDefaultDisplay, only below Android 11
    private int displayRotation() {
        android.view.Display display = Build.VERSION.SDK_INT >= 30 ? getDisplay() : getWindowManager().getDefaultDisplay();
        switch (display == null ? Surface.ROTATION_0 : display.getRotation()) {
            case Surface.ROTATION_90: return 90;
            case Surface.ROTATION_180: return 180;
            case Surface.ROTATION_270: return 270;
            default: return 0;
        }
    }

    @Override public void surfaceCreated(SurfaceHolder holder) { }
    @Override public void surfaceChanged(SurfaceHolder holder, int format, int width, int height) {
        // The first surface has the window's size; the camera needs one of its own sizes.
        surfaceReady = size != null && width == size.getWidth() && height == size.getHeight();
        open();
    }
    @Override public void surfaceDestroyed(SurfaceHolder holder) { surfaceReady = false; close(); }

    @SuppressLint("MissingPermission") // checked first
    private void open() {
        if (!resumed || opening || camera != null || finished || checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return;
        CameraManager manager = getSystemService(CameraManager.class);
        try {
            String id = null;
            for (String candidate : manager.getCameraIdList()) {
                Integer facing = manager.getCameraCharacteristics(candidate).get(CameraCharacteristics.LENS_FACING);
                if (id == null || (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK)) id = candidate;
                if (facing != null && facing == CameraCharacteristics.LENS_FACING_BACK) break;
            }
            if (id == null) { fail(R.string.scan_unavailable); return; }
            if (size == null) {
                CameraCharacteristics facts = manager.getCameraCharacteristics(id);
                StreamConfigurationMap map = facts.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP);
                Integer orientation = facts.get(CameraCharacteristics.SENSOR_ORIENTATION);
                if (map == null) { fail(R.string.scan_unavailable); return; }
                sensorRotation = orientation == null ? 90 : orientation;
                size = choose(map.getOutputSizes(ImageFormat.YUV_420_888));
                preview.getHolder().setFixedSize(size.getWidth(), size.getHeight());
                fit();
            }
            if (!surfaceReady) return;
            opening = true;
            manager.openCamera(id, new CameraDevice.StateCallback() {
                @Override public void onOpened(CameraDevice device) {
                    opening = false;
                    if (!resumed || !surfaceReady) { device.close(); return; }
                    camera = device;
                    start();
                }
                @Override public void onDisconnected(CameraDevice device) { opening = false; device.close(); if (camera == device) camera = null; fail(R.string.scan_unavailable); }
                @Override public void onError(CameraDevice device, int error) { opening = false; device.close(); if (camera == device) camera = null; fail(R.string.scan_unavailable); }
            }, new Handler(getMainLooper()));
        } catch (CameraAccessException | RuntimeException unavailable) { opening = false; fail(R.string.scan_unavailable); }
    }

    /** Large enough to read a code across a desk, small enough to read several pictures a second. */
    private static Size choose(Size[] sizes) {
        Size best = null;
        for (Size size : sizes) {
            long pixels = (long) size.getWidth() * size.getHeight();
            if (pixels > 1920 * 1080) continue;
            if (best == null || Math.abs(pixels - 1280 * 720) < Math.abs((long) best.getWidth() * best.getHeight() - 1280 * 720)) best = size;
        }
        return best != null ? best : sizes[sizes.length - 1];
    }

    @SuppressWarnings("deprecation") // the SessionConfiguration form needs Android 9
    private void start() {
        try {
            frames = ImageReader.newInstance(size.getWidth(), size.getHeight(), ImageFormat.YUV_420_888, 2);
            frames.setOnImageAvailableListener(this::look, worker);
            Surface shown = preview.getHolder().getSurface();
            CaptureRequest.Builder request = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW);
            request.addTarget(shown);
            request.addTarget(frames.getSurface());
            request.set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE);
            CameraDevice device = camera;
            camera.createCaptureSession(Arrays.asList(shown, frames.getSurface()), new CameraCaptureSession.StateCallback() {
                @Override public void onConfigured(CameraCaptureSession session) {
                    if (camera != device) return;
                    try { session.setRepeatingRequest(request.build(), null, null); }
                    catch (CameraAccessException | RuntimeException unavailable) { fail(R.string.scan_unavailable); }
                }
                @Override public void onConfigureFailed(CameraCaptureSession session) { fail(R.string.scan_unavailable); }
            }, new Handler(getMainLooper()));
        } catch (CameraAccessException | RuntimeException unavailable) { fail(R.string.scan_unavailable); }
    }

    /** On the worker thread: reads the newest picture's brightness plane. */
    private void look(ImageReader source) {
        String text;
        try (Image image = source.acquireLatestImage()) {
            if (image == null) return;
            int width = image.getWidth(), height = image.getHeight();
            Image.Plane plane = image.getPlanes()[0];
            ByteBuffer bytes = plane.getBuffer();
            if (grey == null || grey.length != width * height) grey = new byte[width * height];
            for (int row = 0; row < height; row++) {
                bytes.position(row * plane.getRowStride());
                bytes.get(grey, row * width, width);
            }
            text = qr.read(grey, width, height);
        } catch (RuntimeException closing) { return; }
        if (text == null) return;
        Gateway found = Gateway.pairing(text);
        runOnUiThread(() -> {
            if (finished || !resumed) return;
            if (found == null) { hint.setText(R.string.scan_other_code); return; }
            finished = true;
            setResult(RESULT_OK, new Intent().putExtra(ADDRESS, found.address()));
            finish();
        });
    }

    private void close() {
        if (camera != null) { camera.close(); camera = null; }
        if (frames != null) { frames.close(); frames = null; }
    }
}
