package app.tsuguspeak.mobile;

import android.Manifest;
import android.annotation.SuppressLint;
import android.app.Activity;
import android.app.AlertDialog;
import android.content.ActivityNotFoundException;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Insets;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Looper;
import android.view.Gravity;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.webkit.CookieManager;
import android.webkit.JavascriptInterface;
import android.webkit.PermissionRequest;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.WebChromeClient;
import android.webkit.WebMessage;
import android.webkit.WebMessagePort;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.PopupMenu;
import android.widget.TextView;
import android.widget.Toast;
import java.io.IOException;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

public final class MainActivity extends Activity {
    private static final int RECORD = 1, NOTIFY = 2, BLUETOOTH = 3;
    private static final String PREF_AUDIO_ROUTE = "audio_route_mode";
    private final ExecutorService probes = Executors.newSingleThreadExecutor();
    private final ArrayList<String> recent = new ArrayList<>();
    private SharedPreferences prefs;
    private View picker, room;
    private EditText address;
    private Button connect, output;
    private TextView error;
    private WebView browser;
    private PermissionRequest audioRequest;
    private Pictures pictures;
    private WebMessagePort port;
    private CallAudio route;
    private String origin;
    private int attempt, navigation;
    private boolean loading, navigating, resumed, joined, keeping, usingMic, askingMic, askingNotification, askingBluetooth;

    @Override protected void onCreate(Bundle state) {
        super.onCreate(state);
        setContentView(R.layout.main);
        setupInsets();
        if (Build.VERSION.SDK_INT >= 33) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(0, this::back);
        }
        prefs = getSharedPreferences("client", MODE_PRIVATE);
        picker = findViewById(R.id.picker);
        room = findViewById(R.id.room);
        address = findViewById(R.id.address);
        connect = findViewById(R.id.connect);
        error = findViewById(R.id.error);
        output = findViewById(R.id.output);
        browser = findViewById(R.id.browser);
        route = new CallAudio(getSystemService(AudioManager.class), this::onRouteLabel);
        route.choose(CallAudio.fromModeKey(prefs.getString(PREF_AUDIO_ROUTE, "media")));
        pictures = new Pictures(this);
        setupBrowser();
        connect.setOnClickListener(view -> {
            if (loading) cancelLoad(); else connect(address.getText().toString());
        });
        address.setOnEditorActionListener((v, action, e) -> {
            if (action != EditorInfo.IME_ACTION_GO) return false;
            if (!loading) connect(address.getText().toString());
            return true;
        });
        findViewById(R.id.servers).setOnClickListener(v -> showPicker(""));
        output.setOnClickListener(view -> {
            if (joined) showRoutes(); else browser.reload();
        });
        try {
            JSONArray list = new JSONArray(prefs.getString("servers", "[]"));
            for (int i = 0; i < list.length(); i++) recent.add(Server.address(list.getString(i)));
        } catch (Exception invalidList) {
            recent.clear();
        }
        showPicker("");
        if (!recent.isEmpty()) connect(recent.get(0));
    }

    private void onRouteLabel(String text) {
        if (joined) {
            output.setText(text);
            applyVolumeStream();
        }
        notifyWebAudioRoute();
    }

    private void applyVolumeStream() {
        setVolumeControlStream(joined && !route.isMedia()
                ? AudioManager.STREAM_VOICE_CALL
                : AudioManager.USE_DEFAULT_STREAM_TYPE);
    }

    private void selectAudioRoute(int kind) {
        prefs.edit().putString(PREF_AUDIO_ROUTE, CallAudio.modeKey(kind)).apply();
        route.choose(kind);
        applyVolumeStream();
        if (joined) {
            output.setText(route.activeLabel());
            if (!route.isMedia() && !prefs.getBoolean("bluetoothAsked", false) && needsBluetooth()) {
                requestBluetooth();
            }
        }
        notifyWebAudioRoute();
    }

    private String audioRouteJson() {
        JSONObject json = new JSONObject();
        try {
            json.put("mode", CallAudio.modeKey(route.choice()));
            json.put("label", route.activeLabel());
            json.put("earpiece", route.available(CallAudio.EARPIECE));
            json.put("headset", route.available(CallAudio.HEADSET));
        } catch (JSONException ignored) {}
        return json.toString();
    }

    private void notifyWebAudioRoute() {
        if (!atServer()) return;
        browser.evaluateJavascript("window.dispatchEvent(new CustomEvent('tsugu:android-route',{detail:" +
                audioRouteJson() + "}))", null);
    }

    private final class Bridge {
        @JavascriptInterface
        public String getAudioRouteJson() {
            if (Looper.myLooper() == Looper.getMainLooper()) {
                return atServer() ? audioRouteJson() : "{}";
            }
            AtomicReference<String> out = new AtomicReference<>("{}");
            CountDownLatch latch = new CountDownLatch(1);
            runOnUiThread(() -> {
                try {
                    if (atServer() && !isFinishing() && !isDestroyed()) out.set(audioRouteJson());
                } finally {
                    latch.countDown();
                }
            });
            try {
                latch.await(400, TimeUnit.MILLISECONDS);
            } catch (InterruptedException ignored) {
                Thread.currentThread().interrupt();
            }
            return out.get();
        }

        @JavascriptInterface
        public void setAudioRoute(String mode) {
            runOnUiThread(() -> {
                if (!atServer() || isFinishing() || isDestroyed()) return;
                selectAudioRoute(CallAudio.fromModeKey(mode));
            });
        }
    }

    private int dp(int size) {
        return Math.round(size * getResources().getDisplayMetrics().density);
    }

    private void setupInsets() {
        View root = findViewById(R.id.root);
        if (Build.VERSION.SDK_INT >= 30) {
            getWindow().setDecorFitsSystemWindows(false);
            root.setOnApplyWindowInsetsListener((v, insets) -> {
                Insets safe = insets.getInsets(WindowInsets.Type.systemBars() |
                        WindowInsets.Type.displayCutout() | WindowInsets.Type.ime());
                v.setPadding(safe.left, safe.top, safe.right, safe.bottom);
                return WindowInsets.CONSUMED;
            });
        }
        root.addOnLayoutChangeListener((v, l, t, r, b, oldL, oldT, oldR, oldB) -> {
            int pad = Math.max(dp(24), (r - l - dp(400)) / 2);
            View form = findViewById(R.id.form);
            form.setPadding(pad, dp(24), pad, dp(24));
        });
    }

    private void cancelLoad() {
        if (navigating) {
            origin = null;
            resetPage();
            browser.stopLoading();
        }
        showPicker("");
    }

    private void showPicker(String problem) {
        attempt++;
        loading = navigating = false;
        address.setEnabled(true);
        connect.setText("连接");
        picker.setVisibility(View.VISIBLE);
        room.setVisibility(View.GONE);
        error.setText(problem);
        refreshList();
    }

    private void refreshList() {
        LinearLayout list = findViewById(R.id.history);
        list.removeAllViews();
        for (String url : recent) {
            Button b = new Button(this, null, 0, R.style.Action);
            b.setGravity(Gravity.CENTER_VERTICAL | Gravity.START);
            b.setText(url.substring(8) + (url.equals(origin) ? "　当前" : ""));
            b.setOnClickListener(v -> { if (!loading) connect(url); });
            b.setOnLongClickListener(v -> {
                new AlertDialog.Builder(this).setMessage("从最近连接移除 " + url.substring(8) + "？")
                        .setNegativeButton("取消", null).setPositiveButton("移除", (d, which) -> {
                            recent.remove(url);
                            saveList();
                            refreshList();
                        }).show();
                return true;
            });
            list.addView(b, ViewGroup.LayoutParams.MATCH_PARENT, dp(48));
        }
    }

    private void saveList() {
        prefs.edit().putString("servers", new JSONArray(recent).toString()).apply();
    }

    private void connect(String raw) {
        final String target;
        try {
            target = Server.address(raw);
        } catch (IllegalArgumentException badAddress) {
            error.setText("请输入有效的 HTTPS 地址");
            return;
        }
        if (target.equals(origin)) {
            showRoom();
            return;
        }
        if (joined) {
            new AlertDialog.Builder(this).setMessage("离开当前通话并切换服务器？")
                    .setNegativeButton("取消", null)
                    .setPositiveButton("切换", (dialog, which) -> probe(target)).show();
        } else probe(target);
    }

    private void openTarget(int id, String target) {
        if (id != attempt || isFinishing() || isDestroyed()) return;
        resetPage();
        origin = target;
        navigating = true;
        if (browser == null) {
            browser = new WebView(this);
            ((LinearLayout) room).addView(browser, new LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT, 0, 1f));
            setupBrowser();
        }
        room.setVisibility(View.VISIBLE);
        browser.loadUrl(target + "/");
        browser.postDelayed(() -> {
            if (loading && id == attempt) loadFailed();
        }, 30000);
    }

    private void probe(String target) {
        int id = ++attempt;
        loading = true;
        getSystemService(InputMethodManager.class).hideSoftInputFromWindow(address.getWindowToken(), 0);
        address.setText(target);
        address.setEnabled(false);
        connect.setText("取消");
        error.setText("");
        if (recent.contains(target)) {
            openTarget(id, target);
            return;
        }
        probes.execute(() -> {
            String message;
            try {
                message = Server.online(target) ? "" : "服务器未就绪";
            } catch (IOException failure) {
                message = "无法连接服务器";
            }
            final String problem = message;
            runOnUiThread(() -> {
                if (id != attempt || isFinishing() || isDestroyed()) return;
                if (!problem.isEmpty()) {
                    showPicker(problem);
                    return;
                }
                openTarget(id, target);
            });
        });
    }

    private void showRoom() {
        attempt++;
        loading = navigating = false;
        picker.setVisibility(View.GONE);
        room.setVisibility(View.VISIBLE);
        ((TextView) findViewById(R.id.host)).setText(origin.substring(8));
        browser.requestFocus();
    }

    private void loadFailed() {
        resetPage();
        browser.stopLoading();
        origin = null;
        showPicker("网页加载失败，请重试");
    }

    private boolean atServer() {
        return browser != null && origin != null && browser.getUrl() != null && Server.matches(origin, Uri.parse(browser.getUrl()));
    }

    @SuppressLint({"SetJavaScriptEnabled", "JavascriptInterface"})
    private void setupBrowser() {
        WebSettings settings = browser.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setMediaPlaybackRequiresUserGesture(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        CookieManager.getInstance().setAcceptThirdPartyCookies(browser, false);
        browser.setBackgroundColor(getColor(R.color.paper));
        browser.addJavascriptInterface(new Bridge(), "TsuguAndroid");
        browser.setDownloadListener((url, agent, disposition, mime, length) -> {
            if (atServer() && Server.matches(origin, Uri.parse(url))) pictures.save(url);
        });
        browser.setWebChromeClient(new Chrome());
        browser.setWebViewClient(new Pages());
    }

    private final class Pages extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            if (!request.isForMainFrame() || Server.matches(origin, request.getUrl())) return false;
            Uri uri = request.getUrl();
            if (request.hasGesture() && ("https".equals(uri.getScheme()) || "http".equals(uri.getScheme()))) {
                try { startActivity(new Intent(Intent.ACTION_VIEW, uri)); }
                catch (ActivityNotFoundException ignored) { toast("未找到浏览器"); }
            }
            return true;
        }

        @Override public void onPageStarted(WebView view, String url, android.graphics.Bitmap icon) {
            if (view != browser || origin == null) return;
            resetPage();
            if (!Server.matches(origin, Uri.parse(url))) loadFailed();
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest req, WebResourceError problem) {
            if (req.isForMainFrame() && Server.matches(origin, req.getUrl())) loadFailed();
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest req, WebResourceResponse response) {
            if (req.isForMainFrame() && Server.matches(origin, req.getUrl())) loadFailed();
        }

        @Override public void onPageFinished(WebView view, String url) {
            if (view != browser || !atServer() || !Server.matches(origin, Uri.parse(url))) return;
            observeCall();
            notifyWebAudioRoute();
            if (!loading) return;
            recent.remove(origin);
            recent.add(0, origin);
            if (recent.size() > 8) recent.remove(recent.size() - 1);
            saveList();
            showRoom();
        }

        @Override public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            if (view != browser) return true;
            // A crashed renderer cannot be reused, even for a subsequent load.
            origin = null;
            resetPage();
            view.removeCallbacks(offerNotifications);
            ((ViewGroup) view.getParent()).removeView(view);
            view.destroy();
            browser = null;
            showPicker("网页已关闭，请重新连接");
            return true;
        }
    }

    private final class Chrome extends WebChromeClient {
        @Override public void onPermissionRequest(PermissionRequest request) {
            if (!atServer() || !Server.matches(origin, request.getOrigin()) ||
                    !Arrays.asList(request.getResources()).contains(PermissionRequest.RESOURCE_AUDIO_CAPTURE) ||
                    (!resumed && !(keeping && usingMic && joined)) || askingMic || askingNotification || askingBluetooth) {
                request.deny();
                return;
            }
            if (hasMic()) {
                request.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
                route.scheduleEnforce();
                return;
            }
            audioRequest = request;
            askingMic = true;
            requestPermissions(new String[] {Manifest.permission.RECORD_AUDIO}, RECORD);
        }

        @Override public void onPermissionRequestCanceled(PermissionRequest request) {
            if (audioRequest == request) audioRequest = null;
        }

        @Override public boolean onShowFileChooser(WebView view, android.webkit.ValueCallback<Uri[]> callback,
                                                   FileChooserParams params) {
            return atServer() && pictures.pick(callback, params);
        }
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        pictures.result(code, result, data);
    }

    @Override public void onRequestPermissionsResult(int code, String[] permissions, int[] results) {
        super.onRequestPermissionsResult(code, permissions, results);
        if (code == NOTIFY) askingNotification = false;
        if (code == BLUETOOTH) {
            askingBluetooth = false;
            route.schedule();
        }
        if (code != RECORD) return;
        askingMic = false;
        PermissionRequest req = audioRequest;
        audioRequest = null;
        if (req == null) return;
        if (hasMic() && atServer() && Server.matches(origin, req.getOrigin())) {
            req.grant(new String[] {PermissionRequest.RESOURCE_AUDIO_CAPTURE});
            if (joined && resumed) keepCall();
            route.scheduleEnforce();
        } else {
            req.deny();
            toast("麦克风未授权，仍可收听");
        }
    }

    private boolean hasMic() {
        return checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED;
    }

    // A port sent only to the selected top-level origin reports room membership.
    // The user can be muted or looking at settings while still in a call.
    private void observeCall() {
        final int page = navigation;
        String observer =
            "(() => {" +
            "const me=document.querySelector('#me'); if(!me)return false;" +
            "const receive=e=>{" +
            "if(e.data!=='tsugu:voice' || !e.ports.length)return;" +
            "window.removeEventListener('message',receive);" +
            "const port=e.ports[0];let active;" +
            "const sync=()=>{const on=!!me.querySelector('[data-do=leave]:enabled');" +
            "if(active!==on){active=on;port.postMessage(on?'joined':'left')}};" +
            "const changes=new MutationObserver(sync);" +
            "changes.observe(me,{childList:true,subtree:true,attributes:true,attributeFilter:['disabled']});" +
            "window.addEventListener('pagehide',()=>{changes.disconnect();port.postMessage('left')},{once:true});sync()};" +
            "window.addEventListener('message',receive);return true})()";
        browser.evaluateJavascript(observer, result -> {
            if (page != navigation || !"true".equals(result) || !atServer() || port != null) return;
            WebMessagePort[] pair = browser.createWebMessageChannel();
            port = pair[0];
            port.setWebMessageCallback(new WebMessagePort.WebMessageCallback() {
                @Override public void onMessage(WebMessagePort from, WebMessage event) {
                    if (port != pair[0] || page != navigation || !atServer()) return;
                    if ("joined".equals(event.getData())) setJoined(true);
                    if ("left".equals(event.getData())) setJoined(false);
                }
            });
            browser.postWebMessage(new WebMessage("tsugu:voice", new WebMessagePort[] {pair[1]}), Uri.parse(origin));
        });
    }

    private void resetPage() {
        navigation++;
        if (port != null) {
            port.close();
            port = null;
        }
        if (audioRequest != null) {
            audioRequest.deny();
            audioRequest = null;
        }
        pictures.reset();
        setJoined(false);
    }

    private void setJoined(boolean on) {
        if (joined == on) return;
        joined = on;
        browser.setRendererPriorityPolicy(on ? WebView.RENDERER_PRIORITY_IMPORTANT :
                WebView.RENDERER_PRIORITY_BOUND, !on);
        if (on) {
            applyVolumeStream();
            output.setText(route.activeLabel());
            if (resumed) keepCall();
        } else {
            browser.removeCallbacks(offerNotifications);
            if (keeping) stopService(new Intent(this, VoiceService.class));
            keeping = usingMic = false;
            route.stop();
            setVolumeControlStream(AudioManager.USE_DEFAULT_STREAM_TYPE);
            output.setText("刷新");
        }
        notifyWebAudioRoute();
    }

    private void keepCall() {
        boolean mic = hasMic();
        if (!keeping || usingMic != mic) {
            try {
                startForegroundService(new Intent(this, VoiceService.class).putExtra(VoiceService.MIC, mic));
                keeping = true;
                usingMic = mic;
            } catch (IllegalStateException | SecurityException unavailable) {
                toast("系统未允许后台通话");
            }
        }
        route.start();
        route.schedule();
        applyVolumeStream();
        if (!route.isMedia() && !prefs.getBoolean("bluetoothAsked", false) && needsBluetooth()) requestBluetooth();
        browser.removeCallbacks(offerNotifications);
        browser.postDelayed(offerNotifications, 1800);
    }

    private final Runnable offerNotifications = () -> {
        if (Build.VERSION.SDK_INT < 33 || !resumed || !joined || askingMic || askingNotification || askingBluetooth ||
                prefs.getBoolean("notificationAsked", false)) return;
        if (checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
            prefs.edit().putBoolean("notificationAsked", true).apply();
            askingNotification = true;
            requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, NOTIFY);
        }
    };

    private boolean needsBluetooth() {
        if (Build.VERSION.SDK_INT < 31 ||
                checkSelfPermission(Manifest.permission.BLUETOOTH_CONNECT) == PackageManager.PERMISSION_GRANTED) return false;
        for (AudioDeviceInfo d : getSystemService(AudioManager.class).getDevices(AudioManager.GET_DEVICES_OUTPUTS)) {
            switch (d.getType()) {
                case AudioDeviceInfo.TYPE_BLUETOOTH_A2DP:
                case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
                case AudioDeviceInfo.TYPE_BLE_HEADSET:
                case AudioDeviceInfo.TYPE_HEARING_AID:
                    return true;
            }
        }
        return false;
    }

    private void requestBluetooth() {
        if (!resumed || askingMic || askingNotification || askingBluetooth) return;
        askingBluetooth = true;
        prefs.edit().putBoolean("bluetoothAsked", true).apply();
        requestPermissions(new String[]{Manifest.permission.BLUETOOTH_CONNECT}, BLUETOOTH);
    }

    private void showRoutes() {
        PopupMenu menu = new PopupMenu(this, output);
        int order = 0;
        for (int kind : new int[] {CallAudio.MEDIA, CallAudio.SPEAKER, CallAudio.EARPIECE, CallAudio.HEADSET, CallAudio.AUTO}) {
            if (route.available(kind)) {
                String prefix = route.choice() == kind ? "✓  " : "";
                menu.getMenu().add(0, 100 + kind, order++, prefix + CallAudio.name(kind));
            }
        }
        if (needsBluetooth()) menu.getMenu().add(0, 200, order, "允许蓝牙耳机");
        menu.setOnMenuItemClickListener(item -> {
            if (item.getItemId() == 200) requestBluetooth();
            else selectAudioRoute(item.getItemId() - 100);
            return true;
        });
        menu.show();
    }

    @Override protected void onResume() {
        super.onResume();
        resumed = true;
        if (joined) keepCall();
    }

    @Override protected void onPause() {
        resumed = false;
        CookieManager.getInstance().flush();
        // Do not pause WebView timers: signaling and the active call stay live.
        super.onPause();
    }

    @Override protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        if (joined && origin != null) showRoom();
    }

    @Override protected void onDestroy() {
        attempt++;
        probes.shutdownNow();
        pictures.close();
        if (browser != null) {
            browser.removeCallbacks(offerNotifications);
            resetPage();
            ((ViewGroup) browser.getParent()).removeView(browser);
            browser.destroy();
            browser = null;
        }
        super.onDestroy();
    }

    @Override public void onBackPressed() { back(); }

    private void back() {
        if (picker.getVisibility() == View.VISIBLE) {
            if (loading) cancelLoad();
            else if (origin != null) showRoom();
            else moveTaskToBack(true);
            return;
        }
        browser.evaluateJavascript("(() => {" +
                "if(document.querySelector('#pop')){document.dispatchEvent(new KeyboardEvent('keydown'," +
                "{key:'Escape',bubbles:true}));return true}" +
                "const b=document.querySelector('#app.in [data-do=back], #me #self[data-do=set]');" +
                "if(b){b.click();return true}return false})()", handled -> {
            if (!"true".equals(handled)) moveTaskToBack(true);
        });
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_SHORT).show();
    }
}
