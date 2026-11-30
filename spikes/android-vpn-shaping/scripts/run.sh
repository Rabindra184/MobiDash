#!/bin/bash
# run.sh <serial> <package suffix, or -> <seconds to wait> <am extras...>
# Starts one experiment through ControlService and prints its `R` lines.
S=$1; P=dev.xenon.spike.vpnshaping; [ "$2" != "-" ] && P=$P$2; W=$3; shift 3
adb -s "$S" logcat -c
adb -s "$S" shell am start-foreground-service -n "$P/dev.xenon.spike.vpnshaping.ControlService" "$@" >/dev/null
sleep "$W"
adb -s "$S" logcat -d -s XSPIKE AndroidRuntime:E | grep -E " R |FATAL|Exception" | sed 's/^.*XSPIKE *: //'
