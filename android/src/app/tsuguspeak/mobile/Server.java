package app.tsuguspeak.mobile;

import android.net.Uri;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.Locale;
import org.json.JSONObject;

final class Server {
    // TsuguSpeak web APIs are rooted at the origin; never store a path or query.
    static String address(String text) {
        String raw = text.trim();
        if (!raw.contains("://")) raw = "https://" + raw;
        URI url = URI.create(raw);
        String host = url.getHost();
        if (!"https".equalsIgnoreCase(url.getScheme()) || host == null || url.getUserInfo() != null ||
                url.getQuery() != null || url.getFragment() != null || url.getPort() > 65535 ||
                url.getPort() == 0 || url.getAuthority().endsWith(":") ||
                !(url.getPath().isEmpty() || url.getPath().equals("/"))) {
            throw new IllegalArgumentException("Invalid server");
        }
        int port = url.getPort();
        return "https://" + host.toLowerCase(Locale.ROOT) + (port == -1 || port == 443 ? "" : ":" + port);
    }

    static boolean matches(String origin, Uri uri) {
        if (origin == null || uri == null || !"https".equals(uri.getScheme())) return false;
        try {
            return origin.equals(address("https://" + uri.getEncodedAuthority()));
        } catch (IllegalArgumentException badAddress) {
            return false;
        }
    }

    static boolean online(String origin) throws IOException {
        HttpURLConnection conn = (HttpURLConnection) new URL(origin + "/_ir/health").openConnection();
        conn.setInstanceFollowRedirects(false);
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(6000);
        conn.setUseCaches(false);
        try {
            if (conn.getResponseCode() != 200) return false;
            try (InputStream input = conn.getInputStream()) {
                ByteArrayOutputStream bytes = new ByteArrayOutputStream();
                byte[] buf = new byte[1024];
                for (int n; (n = input.read(buf)) > 0; ) {
                    if (bytes.size() + n > 4096) return false;
                    bytes.write(buf, 0, n);
                }
                return new JSONObject(bytes.toString("UTF-8")).optBoolean("ok");
            } catch (org.json.JSONException badResponse) {
                return false;
            }
        } finally {
            conn.disconnect();
        }
    }
}
