#!/bin/bash
# S9 setup: a throwaway CA shaped like the Node's ("Xenon capture CA"), a localhost leaf it signs,
# the CA as <subject_hash_old>.0, and TlsProbe.java as a dex for app_process. Needs OpenSSL 3
# (for -subject_hash_old with -addext), a JDK and the Android SDK build-tools.
set -e
cd "$(dirname "$0")"
O=${OPENSSL:-/opt/homebrew/bin/openssl}
SDK=${ANDROID_SDK_ROOT:-$HOME/Library/Android/sdk}
$O ecparam -name prime256v1 -genkey -noout -out ca.key
$O req -x509 -new -key ca.key -days 365 -subj "/CN=Xenon capture CA/O=Xenon" \
  -addext basicConstraints=critical,CA:TRUE,pathlen:0 \
  -addext keyUsage=critical,keyCertSign,cRLSign,digitalSignature -out ca.pem
$O ecparam -name prime256v1 -genkey -noout -out leaf.key
$O req -new -key leaf.key -subj "/CN=localhost" -out leaf.csr
printf "subjectAltName=DNS:localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n" > ext
$O x509 -req -in leaf.csr -CA ca.pem -CAkey ca.key -CAcreateserial -days 300 -extfile ext -out leaf.pem
H=$($O x509 -in ca.pem -noout -subject_hash_old)
cp ca.pem "$H.0"
echo "hash=$H"
javac --release 8 TlsProbe.java
"$SDK/build-tools/34.0.0/d8" --lib "$SDK/platforms/android-34/android.jar" --output . TlsProbe.class
