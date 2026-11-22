// Plays a 48 kHz mono 16-bit PCM file through AudioTrack with a chosen AudioAttributes usage,
// run as the shell user through app_process (the way scrcpy runs its server). It stands in for
// a native VoIP app's downlink, which Chrome cannot: Chrome's WebRTC players report USAGE_MEDIA.
//
//   adb push voip-player.jar /data/local/tmp/ && adb push stimulus.pcm /data/local/tmp/
//   adb shell CLASSPATH=/data/local/tmp/voip-player.jar app_process / VoipPlayer \
//       /data/local/tmp/stimulus.pcm voice_communication
// usage: voice_communication | media | voice_communication_nocapture
//   (_nocapture = setAllowedCapturePolicy(ALLOW_CAPTURE_BY_NONE), the opt-out apps like
//    WhatsApp or banking apps can set)
import android.media.AudioAttributes;
import android.media.AudioFormat;
import android.media.AudioTrack;
import java.io.FileInputStream;

public class VoipPlayer {
    public static void main(String[] args) throws Exception {
        String path = args[0];
        String mode = args.length < 2 ? "voice_communication" : args[1];
        boolean voice = mode.startsWith("voice_communication");
        boolean noCapture = mode.endsWith("_nocapture");
        AudioAttributes attrs = new AudioAttributes.Builder()
                .setUsage(voice ? AudioAttributes.USAGE_VOICE_COMMUNICATION : AudioAttributes.USAGE_MEDIA)
                .setContentType(voice ? AudioAttributes.CONTENT_TYPE_SPEECH : AudioAttributes.CONTENT_TYPE_MUSIC)
                .setAllowedCapturePolicy(noCapture ? AudioAttributes.ALLOW_CAPTURE_BY_NONE : AudioAttributes.ALLOW_CAPTURE_BY_ALL)
                .build();
        AudioFormat fmt = new AudioFormat.Builder().setSampleRate(48000)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).build();
        int min = AudioTrack.getMinBufferSize(48000, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT);
        AudioTrack t = new AudioTrack.Builder().setAudioAttributes(attrs).setAudioFormat(fmt)
                .setBufferSizeInBytes(min * 4).setTransferMode(AudioTrack.MODE_STREAM).build();
        t.play();
        System.out.println("playing mode=" + mode + " t=" + System.currentTimeMillis());
        byte[] buf = new byte[4096];
        try (FileInputStream in = new FileInputStream(path)) {
            int n;
            while ((n = in.read(buf)) > 0) t.write(buf, 0, n);
        }
        Thread.sleep(500);
        t.stop();
        t.release();
        System.out.println("done");
        // AudioTrack leaves non-daemon threads behind; without this app_process never exits
        System.exit(0);
    }
}
