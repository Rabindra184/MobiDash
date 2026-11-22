// Stand-in for a native VoIP app's call screen, under its own package and uid, so its capture
// opt-outs apply to scrcpy (shell uid 2000). Launched without taps:
//
//   adb shell am start -W -n <pkg>/dev.xenon.spike.optout.CallActivity \
//       --es policy all|system|none|default --ez mic true \
//       [--es usage voice|media] [--ez call true] [--es app_policy none|system]
//   adb shell am broadcast -a dev.xenon.spike.optout.PLAY -p <pkg>     # play stimulus once
//   adb shell am force-stop <pkg>                                      # hang up
//
// On create it sets MODE_IN_COMMUNICATION and (mic=true) records with VOICE_COMMUNICATION the
// whole time, like a call. PLAY writes assets/stimulus.pcm (48 kHz mono s16) to an AudioTrack
// with USAGE_VOICE_COMMUNICATION and the chosen capture policy ("default" leaves it unset, so
// only the manifest's allowAudioPlaybackCapture applies). Everything is logged under tag
// XenonOptout. Controls: usage=media and call=false play like a media app outside a call;
// app_policy sets AudioManager.setAllowedCapturePolicy (app-wide) instead of the track's.
package dev.xenon.spike.optout;

import android.app.Activity;
import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioManager;
import android.media.AudioRecord;
import android.media.AudioTrack;
import android.media.MediaRecorder;
import android.os.Bundle;
import android.os.Process;
import android.util.Log;
import android.view.WindowManager;
import java.io.ByteArrayOutputStream;
import java.io.InputStream;

public class CallActivity extends Activity {
    static final String TAG = "XenonOptout";
    static final String ACTION_PLAY = "dev.xenon.spike.optout.PLAY";
    AudioManager am;
    AudioTrack track;
    AudioRecord rec;
    volatile boolean running = true;
    byte[] pcm;
    String policy;

    @Override
    protected void onCreate(Bundle b) {
        super.onCreate(b);
        getWindow().addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
        policy = getIntent().getStringExtra("policy");
        if (policy == null) policy = "all";
        boolean mic = getIntent().getBooleanExtra("mic", true);
        try (InputStream in = getAssets().open("stimulus.pcm")) {
            ByteArrayOutputStream o = new ByteArrayOutputStream();
            byte[] buf = new byte[65536];
            int n;
            while ((n = in.read(buf)) > 0) o.write(buf, 0, n);
            pcm = o.toByteArray();
        } catch (Exception e) {
            throw new RuntimeException(e);
        }
        am = getSystemService(AudioManager.class);
        boolean call = getIntent().getBooleanExtra("call", true);
        boolean voice = !"media".equals(getIntent().getStringExtra("usage"));
        String appPolicy = getIntent().getStringExtra("app_policy");
        if ("none".equals(appPolicy)) am.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_NONE);
        if ("system".equals(appPolicy)) am.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_SYSTEM);
        if (call) am.setMode(AudioManager.MODE_IN_COMMUNICATION);

        AudioAttributes.Builder ab = new AudioAttributes.Builder()
                .setUsage(voice ? AudioAttributes.USAGE_VOICE_COMMUNICATION : AudioAttributes.USAGE_MEDIA)
                .setContentType(voice ? AudioAttributes.CONTENT_TYPE_SPEECH : AudioAttributes.CONTENT_TYPE_MUSIC);
        switch (policy) {
            case "all": ab.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_ALL); break;
            case "system": ab.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_SYSTEM); break;
            case "none": ab.setAllowedCapturePolicy(AudioAttributes.ALLOW_CAPTURE_BY_NONE); break;
            default: break; // "default": manifest only
        }
        AudioAttributes attrs = ab.build();
        AudioFormat fmt = new AudioFormat.Builder().setSampleRate(48000)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build();
        int min = AudioTrack.getMinBufferSize(48000, AudioFormat.CHANNEL_OUT_MONO,
                AudioFormat.ENCODING_PCM_16BIT);
        track = new AudioTrack.Builder().setAudioAttributes(attrs).setAudioFormat(fmt)
                .setBufferSizeInBytes(min * 4).setTransferMode(AudioTrack.MODE_STREAM).build();
        // Started at once and fed silence between stimuli, as a call's downlink player is.
        track.play();
        new Thread(this::playLoop, "downlink").start();

        if (mic) {
            int rmin = AudioRecord.getMinBufferSize(48000, AudioFormat.CHANNEL_IN_MONO,
                    AudioFormat.ENCODING_PCM_16BIT);
            rec = new AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, 48000,
                    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, rmin * 4);
            rec.startRecording();
            new Thread(() -> {
                byte[] buf = new byte[rmin];
                while (running) rec.read(buf, 0, buf.length);
            }, "uplink").start();
        }
        IntentFilter f = new IntentFilter(ACTION_PLAY);
        registerReceiver(playReceiver, f, Context.RECEIVER_EXPORTED);
        Log.i(TAG, "call_started pkg=" + getPackageName() + " uid=" + Process.myUid()
                + " policy=" + policy + " app_policy=" + appPolicy + " app_wide=" + am.getAllowedCapturePolicy()
                + " usage=" + (voice ? "voice" : "media") + " call=" + call + " attrs_capture_policy=" + attrs.getAllowedCapturePolicy()
                + " mic=" + (rec != null ? rec.getRecordingState() : -1)
                + " mode=" + am.getMode() + " t=" + System.currentTimeMillis());
    }

    volatile boolean playRequested;

    final BroadcastReceiver playReceiver = new BroadcastReceiver() {
        @Override
        public void onReceive(Context c, Intent i) {
            playRequested = true;
        }
    };

    void playLoop() {
        byte[] silence = new byte[1920]; // 20 ms
        while (running) {
            if (playRequested) {
                playRequested = false;
                Log.i(TAG, "play_start mode=" + am.getMode() + " t=" + System.currentTimeMillis());
                for (int off = 0; off < pcm.length && running; off += 4096)
                    track.write(pcm, off, Math.min(4096, pcm.length - off));
                Log.i(TAG, "play_end t=" + System.currentTimeMillis());
            } else {
                track.write(silence, 0, silence.length);
            }
        }
    }

    @Override
    protected void onDestroy() {
        running = false;
        try { unregisterReceiver(playReceiver); } catch (Exception ignored) { }
        if (rec != null) { rec.stop(); rec.release(); }
        track.stop();
        track.release();
        am.setMode(AudioManager.MODE_NORMAL);
        super.onDestroy();
    }
}
