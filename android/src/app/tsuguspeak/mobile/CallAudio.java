package app.tsuguspeak.mobile;

import android.annotation.TargetApi;
import android.media.AudioDeviceCallback;
import android.media.AudioDeviceInfo;
import android.media.AudioManager;
import android.os.Build;
import android.os.Handler;
import android.os.Looper;
import java.util.Arrays;
import java.util.List;
import java.util.function.Consumer;

// Keep audio policy local to the call. Media mode stays on normal stereo output;
// telephony modes opt into MODE_IN_COMMUNICATION and return to automatic routing on headset changes.
@SuppressWarnings("deprecation")
final class CallAudio {
    static final int AUTO = 0, SPEAKER = 1, EARPIECE = 2, HEADSET = 3, MEDIA = 4;
    private final AudioManager audio;
    private final Consumer<String> label;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable refresh = this::apply;
    private final Runnable recheck = this::apply;
    private int previousMode, selected = MEDIA, lastHeadset = -1;
    private String currentLabel = name(MEDIA);
    private boolean running, headsetTracked, previousSpeaker, previousSco, startedSco;
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { schedule(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { schedule(); }
    };

    CallAudio(AudioManager audio, Consumer<String> label) {
        this.audio = audio;
        this.label = label;
    }

    private void emit(String text) {
        currentLabel = text;
        label.accept(text);
    }

    String activeLabel() {
        return currentLabel;
    }

    boolean isMedia() {
        return selected == MEDIA;
    }

    void start() {
        if (running) return;
        previousMode = audio.getMode();
        if (Build.VERSION.SDK_INT < 31) {
            previousSpeaker = audio.isSpeakerphoneOn();
            previousSco = audio.isBluetoothScoOn();
        }
        headsetTracked = false;
        lastHeadset = -1;
        running = true;
        audio.registerAudioDeviceCallback(devices, main);
        apply();
    }

    void stop() {
        if (!running) return;
        running = false;
        headsetTracked = false;
        main.removeCallbacksAndMessages(null);
        audio.unregisterAudioDeviceCallback(devices);
        try {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice();
            else {
                if (startedSco) audio.stopBluetoothSco();
                startedSco = false;
                audio.setBluetoothScoOn(previousSco);
                audio.setSpeakerphoneOn(previousSpeaker);
            }
        } finally {
            if (audio.getMode() == AudioManager.MODE_IN_COMMUNICATION) {
                audio.setMode(previousMode == AudioManager.MODE_IN_COMMUNICATION
                        ? AudioManager.MODE_NORMAL : previousMode);
            }
        }
    }

    void schedule() {
        if (!running) return;
        main.removeCallbacks(refresh);
        main.postDelayed(refresh, 250);
    }

    void scheduleEnforce() {
        if (!running) return;
        main.removeCallbacks(refresh);
        main.removeCallbacks(recheck);
        main.postDelayed(refresh, 250);
        main.postDelayed(recheck, 700);
    }

    private List<AudioDeviceInfo> outputs() {
        if (Build.VERSION.SDK_INT >= 31) return audio.getAvailableCommunicationDevices();
        return Arrays.asList(audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS));
    }

    static int kind(int type) {
        switch (type) {
            case AudioDeviceInfo.TYPE_BUILTIN_EARPIECE: return EARPIECE;
            case AudioDeviceInfo.TYPE_BUILTIN_SPEAKER: return SPEAKER;
            case AudioDeviceInfo.TYPE_WIRED_HEADPHONES:
            case AudioDeviceInfo.TYPE_WIRED_HEADSET:
            case AudioDeviceInfo.TYPE_USB_HEADSET:
            case AudioDeviceInfo.TYPE_USB_DEVICE:
            case AudioDeviceInfo.TYPE_BLUETOOTH_SCO:
            case AudioDeviceInfo.TYPE_HEARING_AID:
            case AudioDeviceInfo.TYPE_BLE_HEADSET:
                return HEADSET;
            default: return AUTO;
        }
    }

    private static AudioDeviceInfo find(List<AudioDeviceInfo> devices, int kind) {
        for (AudioDeviceInfo device : devices) {
            if (kind(device.getType()) == kind) return device;
        }
        return null;
    }

    boolean available(int kind) {
        if (kind == MEDIA || kind == AUTO) return true;
        List<AudioDeviceInfo> devices = outputs();
        // Before Android 12 the wired route takes precedence over the receiver.
        if (Build.VERSION.SDK_INT < 31 && kind == EARPIECE && find(devices, HEADSET) != null) return false;
        return find(devices, kind) != null;
    }

    int choice() { return selected; }

    void choose(int kind) {
        if (selected != kind) headsetTracked = false;
        selected = kind;
        currentLabel = name(kind);
        if (running) apply();
    }

    static String name(int kind) {
        switch (kind) {
            case MEDIA: return "扬声器";
            case HEADSET: return "耳机";
            case SPEAKER: return "电话外放";
            case EARPIECE: return "听筒";
            default: return "通话自动";
        }
    }

    static String modeKey(int kind) {
        switch (kind) {
            case SPEAKER: return "call_speaker";
            case EARPIECE: return "call_earpiece";
            case HEADSET: return "call_headset";
            case AUTO: return "call_auto";
            default: return "media";
        }
    }

    static int fromModeKey(String key) {
        if (key == null) return MEDIA;
        switch (key) {
            case "call_speaker": return SPEAKER;
            case "call_earpiece": return EARPIECE;
            case "call_headset": return HEADSET;
            case "call_auto":
            case "call":
                return AUTO;
            default: return MEDIA;
        }
    }

    private void apply() {
        if (!running) return;
        if (audio.getMode() == AudioManager.MODE_IN_CALL) return;
        if (selected == MEDIA) {
            headsetTracked = false;
            if (audio.getMode() == AudioManager.MODE_IN_COMMUNICATION) {
                audio.setMode(previousMode == AudioManager.MODE_IN_COMMUNICATION
                        ? AudioManager.MODE_NORMAL : previousMode);
            }
            // If an active WebView mic stream with hardware AEC still holds MODE_IN_COMMUNICATION,
            // keep output on speaker/headset instead of falling back to the quiet earpiece.
            if (audio.getMode() == AudioManager.MODE_IN_COMMUNICATION) {
                List<AudioDeviceInfo> all = outputs();
                AudioDeviceInfo headset = find(all, HEADSET);
                AudioDeviceInfo target = headset != null ? headset : find(all, SPEAKER);
                if (Build.VERSION.SDK_INT >= 31) {
                    if (target != null) audio.setCommunicationDevice(target);
                } else {
                    audio.setSpeakerphoneOn(headset == null);
                }
            } else if (Build.VERSION.SDK_INT >= 31) {
                audio.clearCommunicationDevice();
            } else {
                if (startedSco) {
                    audio.stopBluetoothSco();
                    startedSco = false;
                }
                audio.setBluetoothScoOn(false);
                audio.setSpeakerphoneOn(false);
            }
            emit(name(MEDIA));
            return;
        }
        if (audio.getMode() != AudioManager.MODE_IN_COMMUNICATION) {
            audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        }
        List<AudioDeviceInfo> all = outputs();
        AudioDeviceInfo headset = find(all, HEADSET);
        int id = headset == null ? -1 : headset.getId();
        if (!headsetTracked) {
            headsetTracked = true;
            lastHeadset = id;
        } else if (id != lastHeadset) {
            selected = AUTO;
            lastHeadset = id;
        }
        int target = selected == AUTO ? (headset == null ? SPEAKER : HEADSET) : selected;
        AudioDeviceInfo device = find(all, target);
        if (Build.VERSION.SDK_INT >= 31) {
            if (device == null || !audio.setCommunicationDevice(device)) {
                audio.clearCommunicationDevice();
                selected = AUTO;
            }
            reportDevice();
            main.postDelayed(this::reportDevice, 550);
        } else {
            boolean sco = target == HEADSET && device != null &&
                    device.getType() == AudioDeviceInfo.TYPE_BLUETOOTH_SCO;
            if (sco && !startedSco && !previousSco) {
                audio.startBluetoothSco();
                startedSco = true;
            } else if (!sco && startedSco) {
                audio.stopBluetoothSco();
                startedSco = false;
            }
            audio.setBluetoothScoOn(sco);
            audio.setSpeakerphoneOn(target == SPEAKER);
            emit(name(audio.isSpeakerphoneOn() ? SPEAKER : target));
        }
    }

    @TargetApi(31)
    private void reportDevice() {
        if (!running || selected == MEDIA) return;
        AudioDeviceInfo device = audio.getCommunicationDevice();
        emit(name(device == null ? AUTO : kind(device.getType())));
    }
}
