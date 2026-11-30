#!/bin/bash
# S9: probe.sh <serial> [port]: TLS to srv.py (the leaf the spike CA signed) through adb reverse,
# from app_process (the shell's mount namespace) and from Chrome (an app zygote started). Chrome's
# first-run screens are skipped with /data/local/tmp/chrome-command-line and
# `am set-debug-app --persistent com.android.chrome`; headless API 33 needs `-gpu swiftshader_indirect`.
S=$1; D=$(dirname "$0"); PORT=${2:-18443}
cd "$D"
pkill -f "srv.py . $PORT" 2>/dev/null
python3 -I srv.py . $PORT > "srv-$S.log" 2>&1 &
SRV=$!
sleep 1
adb -s $S reverse tcp:$PORT tcp:$PORT >/dev/null
adb -s $S push classes.dex /data/local/tmp/probe.dex >/dev/null
echo "app_process: $(adb -s $S shell CLASSPATH=/data/local/tmp/probe.dex app_process / TlsProbe https://localhost:$PORT/ 2>&1 | tail -1)"
adb -s $S shell am force-stop com.android.chrome
adb -s $S shell am start -a android.intent.action.VIEW -d "https://localhost:$PORT/chrome-probe" com.android.chrome >/dev/null 2>&1
sleep ${CHROME_WAIT:-12}
if grep -q "GET /chrome-probe" "srv-$S.log"; then echo "chrome: GET reached the server (trusted)"; else echo "chrome: no request (refused or not run)"; grep -i -E "alert|error|unknown" "srv-$S.log" | head -3; fi
kill $SRV 2>/dev/null
adb -s $S reverse --remove tcp:$PORT >/dev/null
