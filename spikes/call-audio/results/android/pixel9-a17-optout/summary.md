| source | `all` | `system` | `none` | `manifest` |
| --- | --- | --- | --- | --- |
| `voice-call-downlink` | **3/3** heard, -5…-3 dBFS | **2/2** heard, -3…-3 dBFS (1 start failed) | **3/3** heard, -5…-3 dBFS | **1/1** heard, -3…-3 dBFS (2 start failed) |
| `voice-call` | **2/2** heard, -3…-2 dBFS (1 start failed) | **3/3** heard, -5…-3 dBFS | **3/3** heard, -3…-3 dBFS | **2/2** heard, -4…-3 dBFS (1 start failed) |
| `playback` | **3/3** heard, -2…-2 dBFS | **3/3** heard, -2…-2 dBFS | **3/3** heard, -2…-2 dBFS | **3/3** heard, -2…-2 dBFS |
| `output` | **0/3** heard (3 silent) | **0/3** heard (3 silent) | **0/3** heard (3 silent) | **0/3** heard (3 silent) |
| `mic` | **3/3** heard, -22…-21 dBFS | **2/2** heard, -21…-21 dBFS (1 start failed) | **2/2** heard, -21…-21 dBFS (1 start failed) | **3/3** heard, -22…-21 dBFS |
| `voice-performance` | **3/3** heard, -21…-8 dBFS | **2/2** heard, -21…-21 dBFS (1 start failed) | **3/3** heard, -21…-21 dBFS | **3/3** heard, -22…-20 dBFS |

- `all`: mode MODE_IN_COMMUNICATION; player flags 0x800(FLAG_MUTE_HAPTIC)
- `system`: mode MODE_IN_COMMUNICATION; player flags 0xC00(FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC)
- `none`: mode MODE_IN_COMMUNICATION; player flags 0x1C00(FLAG_NO_MEDIA_PROJECTION+FLAG_MUTE_HAPTIC+FLAG_NO_SYSTEM_CAPTURE)
- `manifest`: mode MODE_IN_COMMUNICATION; player flags 0x800(FLAG_MUTE_HAPTIC)
