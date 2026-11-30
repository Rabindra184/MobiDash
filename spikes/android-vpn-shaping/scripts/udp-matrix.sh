#!/bin/bash
# udp-matrix.sh <serial> <echo server address>: the relay table in ADR-0049.
R="$(dirname "$0")/run.sh"
S=$1; T=$2
C="--es target $T --ei pings 100 --ei seconds 10 --ei settleMs 300"
echo "## direct"; $R $S - 20 --es exp udp --ez direct true $C | grep "udp path"
echo "## relay unshaped"; $R $S - 22 --es exp udp $C | grep -E "udp path|relay tun"
echo "## relay delay 50ms each way"; $R $S - 30 --es exp udp --ei delayMs 50 $C | grep -E "udp path|relay tun"
echo "## relay 3G: 50ms each way, 1000 kbps"; $R $S - 30 --es exp udp --ei delayMs 50 --ei rateKbps 1000 $C | grep -E "udp path|relay tun"
echo "## relay loss 5% each way"; $R $S - 30 --es exp udp --es lossPct 5 $C | grep -E "udp path|relay tun"
