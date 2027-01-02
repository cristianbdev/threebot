package dev.threebot.mobile;

import com.google.zxing.BinaryBitmap;
import com.google.zxing.DecodeHintType;
import com.google.zxing.LuminanceSource;
import com.google.zxing.PlanarYUVLuminanceSource;
import com.google.zxing.ReaderException;
import com.google.zxing.common.HybridBinarizer;
import com.google.zxing.qrcode.QRCodeReader;
import java.util.Map;

/** Reads a QR code from a grey picture, on the phone, without Google services. */
final class QrReader {
    private final QRCodeReader reader = new QRCodeReader();

    /** The text of a QR code in the picture, or null. Also reads light-on-dark codes. */
    String read(byte[] grey, int width, int height) {
        LuminanceSource picture = new PlanarYUVLuminanceSource(grey, width, height, 0, 0, width, height, false);
        String text = decode(picture);
        return text != null ? text : decode(picture.invert());
    }

    private String decode(LuminanceSource picture) {
        try { return reader.decode(new BinaryBitmap(new HybridBinarizer(picture)), Map.of(DecodeHintType.TRY_HARDER, true)).getText(); }
        catch (ReaderException | RuntimeException none) { return null; }
        finally { reader.reset(); }
    }
}
