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

// Keep audio policy local to the call. A headset change returns to automatic routing.
@SuppressWarnings("deprecation")
final class CallAudio {
    static final int AUTO = 0, SPEAKER = 1, EARPIECE = 2, HEADSET = 3;
    private final AudioManager audio;
    private final Consumer<String> label;
    private final Handler main = new Handler(Looper.getMainLooper());
    private final Runnable refresh = this::apply;
    private int previousMode, selected, lastHeadset = -1;
    private boolean running, previousSpeaker, previousSco, startedSco;
    private final AudioDeviceCallback devices = new AudioDeviceCallback() {
        @Override public void onAudioDevicesAdded(AudioDeviceInfo[] added) { schedule(); }
        @Override public void onAudioDevicesRemoved(AudioDeviceInfo[] removed) { schedule(); }
    };

    CallAudio(AudioManager audio, Consumer<String> label) {
        this.audio = audio;
        this.label = label;
    }

    void start() {
        if (running) return;
        previousMode = audio.getMode();
        if (Build.VERSION.SDK_INT < 31) {
            previousSpeaker = audio.isSpeakerphoneOn();
            previousSco = audio.isBluetoothScoOn();
        }
        selected = AUTO;
        lastHeadset = -1;
        running = true;
        audio.registerAudioDeviceCallback(devices, main);
        apply();
    }

    void stop() {
        if (!running) return;
        running = false;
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
        if (kind == AUTO) return true;
        List<AudioDeviceInfo> devices = outputs();
        // Before Android 12 the wired route takes precedence over the receiver.
        if (Build.VERSION.SDK_INT < 31 && kind == EARPIECE && find(devices, HEADSET) != null) return false;
        return find(devices, kind) != null;
    }

    int choice() { return selected; }

    void choose(int kind) {
        if (!running) return;
        selected = kind;
        apply();
    }

    static String name(int kind) {
        switch (kind) {
            case HEADSET: return "耳机";
            case SPEAKER: return "扬声器";
            case EARPIECE: return "听筒";
            default: return "自动";
        }
    }

    private void apply() {
        if (!running) return;
        if (audio.getMode() == AudioManager.MODE_IN_CALL) return;
        if (audio.getMode() != AudioManager.MODE_IN_COMMUNICATION) {
            audio.setMode(AudioManager.MODE_IN_COMMUNICATION);
        }
        List<AudioDeviceInfo> all = outputs();
        AudioDeviceInfo headset = find(all, HEADSET);
        int id = headset == null ? -1 : headset.getId();
        if (id != lastHeadset) selected = AUTO;
        lastHeadset = id;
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
            label.accept(name(audio.isSpeakerphoneOn() ? SPEAKER : target));
        }
    }

    @TargetApi(31)
    private void reportDevice() {
        if (!running) return;
        AudioDeviceInfo device = audio.getCommunicationDevice();
        label.accept(name(device == null ? AUTO : kind(device.getType())));
    }
}
