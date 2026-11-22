These voice-chat and CallKit runs are invalid: the app's audio engine had stopped (turning on
voice processing reconfigures the I/O and stops AVAudioEngine), so nothing was playing. They
are kept only as a record; see ../ and ADR-0017 for the valid runs, which log engine state.
