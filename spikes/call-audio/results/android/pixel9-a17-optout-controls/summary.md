| source | `media-all` | `media-none` | `app-none` |
| --- | --- | --- | --- |
| `voice-call-downlink` | **0/3** heard (3 silent) | **0/3** heard (3 silent) | **3/3** heard, -3…-3 dBFS |
| `voice-call` | – | – | **1/1** heard, -3…-3 dBFS (1 start failed) |
| `playback` | **3/3** heard, -2…-2 dBFS | **3/3** heard, -2…-2 dBFS | **3/3** heard, -2…-2 dBFS |
| `output` | **3/3** heard, -41…-41 dBFS | **3/3** heard, -41…-41 dBFS | **0/3** heard (3 silent) |
| `mic` | – | – | **2/2** heard, -21…-21 dBFS |
| `voice-performance` | – | – | **2/2** heard, -22…-21 dBFS |

- `media-all`: mode MODE_NORMAL; player flags 0x1E00(FLAG_DEEP_BUFFER+FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC+FLAG_NO_SYSTEM_CAPTURE), 0xA00(FLAG_DEEP_BUFFER+FLAG_MUTE_HAPTIC)
- `media-none`: mode MODE_NORMAL; player flags 0x1E00(FLAG_DEEP_BUFFER+FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC+FLAG_NO_SYSTEM_CAPTURE)
- `app-none`: mode MODE_IN_COMMUNICATION; player flags 0x1C00(FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC+FLAG_NO_SYSTEM_CAPTURE)
