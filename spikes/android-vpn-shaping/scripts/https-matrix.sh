#!/bin/bash
# https-matrix.sh <serial> <mac lan ip> <cert.der base64 file> [reps]: the smoltcp table in ADR-0049.
# Needs scripts/serve.py running on the Mac (files f1m, f4m, f8m, f64m). Cases are interleaved
# per repetition, so Wi-Fi drift hits direct and VPN alike. Prints the summary `R` lines.
S=$1; T=$2; C=$(cat "$3"); N=${4:-3}; P=dev.xenon.spike.vpnshaping
one() { # <label> <am extras...>
  local label=$1; shift
  adb -s "$S" logcat -c
  adb -s "$S" shell am start-foreground-service -n "$P/$P.ControlService" --es exp https \
    --es target "$T" --ei settleMs 300 --es certB64 "$C" "$@" >/dev/null
  for _ in $(seq 1 120); do
    adb -s "$S" logcat -d -s XSPIKE | grep -q "exp=https done" && break
    sleep 1
  done
  adb -s "$S" logcat -d -s XSPIKE | grep -E " R (https path|smolterm|https conn=0 .*error=[^n])" |
    sed "s/^.*XSPIKE *: /$label /"
  sleep 1
}
H=https://$T:8443; U=http://$T:8080
for r in $(seq 1 "$N"); do
  echo "## rep $r"
  one https-direct-64m --es path direct --es url $H/f64m
  one https-vpn-64m --es path vpn --es url $H/f64m
  one http-direct-64m --es path direct --es url $U/f64m
  one http-vpn-64m --es path vpn --es url $U/f64m
  one https-direct-1m --es path direct --es url $H/f1m
  one https-vpn-1m --es path vpn --es url $H/f1m
  one https-vpn-1m-d50 --es path vpn --ei delayMs 50 --es url $H/f1m
  one https-vpn-1m-1000k --es path vpn --ei rateKbps 1000 --es url $H/f1m
  one https-vpn-4m-5000k --es path vpn --ei rateKbps 5000 --es url $H/f4m
  one url-direct-8m --es path direct --es client url --es url $H/f8m
  one url-vpn-8m --es path vpn --es client url --es url $H/f8m
  one par8-direct-8m --es path direct --ei par 8 --es url $H/f8m
  one par8-vpn-8m --es path vpn --ei par 8 --es url $H/f8m
  one refused-vpn --es path vpn --es url https://$T:8445/f1m
done
