#!/bin/bash
# snap.sh <serial> <out file>: state the spike could change, for a before/after diff.
S=$1; OUT=$2
{
  echo "## settings"; adb -s $S shell 'for k in always_on_vpn_app always_on_vpn_lockdown; do echo "$k=$(settings get secure $k)"; done; for k in airplane_mode_on wifi_on mobile_data; do echo "$k=$(settings get global $k)"; done'
  echo "## ip link"; adb -s $S shell ip link | grep -E '^[0-9]+:' | sed 's/^[0-9]*: //' | cut -d' ' -f1-2 | sort
  echo "## ip rule"; adb -s $S shell ip rule
  echo "## vpn in connectivity"; adb -s $S shell dumpsys connectivity | grep -E 'Transports: VPN|type: VPN|VPN\[' | sed 's/nethandle.*//'
  echo "## reverse"; adb -s $S reverse --list
  echo "## spike packages"; adb -s $S shell pm list packages | grep spike
  echo "## appops"; adb -s $S shell 'appops get dev.xenon.spike.vpnshaping ACTIVATE_VPN 2>&1; appops get dev.xenon.spike.vpnshaping.other ACTIVATE_VPN 2>&1'
} > "$OUT" 2>&1
