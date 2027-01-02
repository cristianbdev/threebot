package dev.threebot.mobile;

import java.io.IOException;
import java.security.GeneralSecurityException;
import java.security.cert.CertificateException;
import java.security.cert.X509Certificate;
import javax.net.ssl.SSLContext;
import javax.net.ssl.SSLSocketFactory;
import javax.net.ssl.TrustManager;
import javax.net.ssl.X509TrustManager;

/**
 * Trust for a computer reached over its own Wi-Fi address: exactly the certificate whose digest was in the
 * QR code on its screen, and nothing else. Every other address uses Android's ordinary trust.
 */
// Stricter than the default trust, not looser: one known certificate.
//noinspection CustomX509TrustManager
final class PinnedTrust implements X509TrustManager {
    private final Gateway gateway;

    PinnedTrust(Gateway gateway) { this.gateway = gateway; }

    SSLSocketFactory sockets() throws IOException {
        try {
            SSLContext context = SSLContext.getInstance("TLS");
            context.init(null, new TrustManager[]{this}, null);
            return context.getSocketFactory();
        } catch (GeneralSecurityException unavailable) { throw new IOException(unavailable); }
    }

    @Override public void checkServerTrusted(X509Certificate[] chain, String type) throws CertificateException {
        if (chain == null || chain.length == 0 || !gateway.trusts(chain[0].getEncoded())) throw new CertificateException("Not the paired computer");
    }

    @Override public void checkClientTrusted(X509Certificate[] chain, String type) throws CertificateException {
        throw new CertificateException("Not a server");
    }

    @Override public X509Certificate[] getAcceptedIssuers() { return new X509Certificate[0]; }
}
