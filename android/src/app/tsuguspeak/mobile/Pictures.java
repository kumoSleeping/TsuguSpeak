package app.tsuguspeak.mobile;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.Intent;
import android.net.Uri;
import android.webkit.CookieManager;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient.FileChooserParams;
import android.widget.Toast;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.util.ArrayList;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

// Only the system picker can grant access to a document outside this app.
final class Pictures {
    private static final int PICK = 10, SAVE = 11;
    private final Activity activity;
    private final ExecutorService worker = Executors.newSingleThreadExecutor();
    private ValueCallback<Uri[]> picker;
    private int limit, generation;
    private boolean downloading;
    private byte[] pending;

    Pictures(Activity activity) { this.activity = activity; }

    boolean pick(ValueCallback<Uri[]> callback, FileChooserParams params) {
        if (picker != null) return false;
        boolean many = params.getMode() == FileChooserParams.MODE_OPEN_MULTIPLE;
        limit = many ? 9 : 1;
        String[] types = many ? new String[]{"image/jpeg", "image/png", "image/webp", "image/gif"}
                : new String[]{"image/jpeg", "image/png", "image/webp"};
        Intent select = new Intent(Intent.ACTION_OPEN_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("image/*").putExtra(Intent.EXTRA_MIME_TYPES, types)
                .putExtra(Intent.EXTRA_ALLOW_MULTIPLE, many);
        try {
            activity.startActivityForResult(select, PICK);
            picker = callback;
            return true;
        } catch (ActivityNotFoundException unavailable) {
            toast("未找到图片选择器");
            return false;
        }
    }

    // The caller has checked the WebView and the download's origin. A chat
    // image is authenticated on the same host, with redirects disabled.
    void save(String url) {
        if (downloading || pending != null || !Uri.parse(url).getPath().startsWith("/v1/internal/voice.images/")) return;
        final int page = generation;
        final String cookies = CookieManager.getInstance().getCookie(url);
        downloading = true;
        worker.execute(() -> {
            try {
                HttpURLConnection conn = (HttpURLConnection) new URL(url).openConnection();
                try {
                    conn.setInstanceFollowRedirects(false);
                    conn.setConnectTimeout(6000);
                    conn.setReadTimeout(12000);
                    if (cookies != null) conn.setRequestProperty("Cookie", cookies);
                    if (conn.getResponseCode() != 200) throw new IOException();
                    String type = conn.getContentType();
                    if (type == null) throw new IOException();
                    String mime = type.split(";", 2)[0];
                    String ext;
                    switch (mime) {
                        case "image/webp": ext = "webp"; break;
                        case "image/jpeg": ext = "jpg"; break;
                        case "image/png": ext = "png"; break;
                        case "image/gif": ext = "gif"; break;
                        default: throw new IOException();
                    }
                    ByteArrayOutputStream file = new ByteArrayOutputStream();
                    try (InputStream in = conn.getInputStream()) {
                        byte[] buf = new byte[16384];
                        for (int n; (n = in.read(buf)) > 0; ) {
                            if (file.size() + n > 5 * 1024 * 1024) throw new IOException();
                            file.write(buf, 0, n);
                        }
                    }
                    activity.runOnUiThread(() -> {
                        if (page != generation) return;
                        downloading = false;
                        Intent intent = new Intent(Intent.ACTION_CREATE_DOCUMENT)
                                .addCategory(Intent.CATEGORY_OPENABLE).setType(mime)
                                .putExtra(Intent.EXTRA_TITLE, "TsuguSpeak-" + System.currentTimeMillis() + "." + ext);
                        try {
                            activity.startActivityForResult(intent, SAVE);
                            pending = file.toByteArray();
                        } catch (ActivityNotFoundException unavailable) { toast("未找到文件管理器"); }
                    });
                } finally { conn.disconnect(); }
            } catch (IOException failure) {
                activity.runOnUiThread(() -> {
                    if (page != generation) return;
                    downloading = false;
                    toast("图片下载失败");
                });
            }
        });
    }

    void result(int code, int result, Intent data) {
        if (result != Activity.RESULT_OK) data = null;
        if (code == PICK && picker != null) {
            ArrayList<Uri> files = new ArrayList<>();
            if (data != null) {
                ClipData clip = data.getClipData();
                int count = clip == null ? 1 : Math.min(clip.getItemCount(), limit);
                for (int i = 0; i < count; i++) {
                    Uri uri = clip == null ? data.getData() : clip.getItemAt(i).getUri();
                    if (uri != null && "content".equals(uri.getScheme())) files.add(uri);
                }
            }
            ValueCallback<Uri[]> callback = picker;
            picker = null;
            callback.onReceiveValue(files.isEmpty() ? null : files.toArray(new Uri[0]));
        } else if (code == SAVE && pending != null) {
            byte[] file = pending;
            pending = null;
            Uri uri = data == null ? null : data.getData();
            if (uri == null || !"content".equals(uri.getScheme())) return;
            worker.execute(() -> {
                try (OutputStream out = activity.getContentResolver().openOutputStream(uri)) {
                    if (out == null) throw new IOException();
                    out.write(file);
                } catch (IOException | SecurityException failure) {
                    activity.runOnUiThread(() -> toast("保存失败"));
                    return;
                }
                activity.runOnUiThread(() -> toast("已保存"));
            });
        }
    }

    void reset() {
        generation++;
        if (picker != null) picker.onReceiveValue(null);
        picker = null;
        downloading = false;
        pending = null;
    }

    void close() { worker.shutdown(); }

    private void toast(String text) {
        if (!activity.isDestroyed()) Toast.makeText(activity, text, Toast.LENGTH_SHORT).show();
    }
}
