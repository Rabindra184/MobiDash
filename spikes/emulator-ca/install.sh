#!/system/bin/sh
# S8, on the emulator as root (`su 0 sh /data/local/tmp/install.sh <hash>`): mount a tmpfs copy
# of the system CA store with /data/local/tmp/<hash>.0 added, labelled like the directory.
# Undo: `su 0 umount /system/etc/security/cacerts`.
set -e
H=$1
D=/system/etc/security/cacerts
CTX=$(ls -Zd $D | cut -d' ' -f1)
T=/data/local/tmp/xenon-ca-stage
rm -rf $T; mkdir -p $T
cp $D/* $T/
cp /data/local/tmp/$H.0 $T/
mount -t tmpfs tmpfs $D
cp $T/* $D/
chown root:root $D $D/*
chmod 755 $D; chmod 644 $D/*
chcon $CTX $D $D/*
rm -rf $T
echo "ctx=$CTX count=$(ls $D | wc -l)"
ls -Z $D/$H.0
