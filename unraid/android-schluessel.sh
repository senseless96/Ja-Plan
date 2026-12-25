#!/bin/bash
# Erzeugt einmalig den Signaturschlüssel für die Android-App.
set -e
DIR=/mnt/user/appdata/ja-plan-key
if [ -e "$DIR/japlan.keystore" ]; then
  echo "Es gibt schon einen Schlüssel in $DIR. Er wird nicht überschrieben."
  exit 1
fi
read -rsp "Neues Schlüssel-Passwort (mind. 10 Zeichen): " PW; echo
read -rsp "Passwort wiederholen: " PW2; echo
[ "$PW" = "$PW2" ] && [ ${#PW} -ge 10 ] || { echo "Passwörter ungleich oder zu kurz."; exit 1; }
mkdir -p "$DIR"
export PW
docker run --rm -e PW -v "$DIR:/key" eclipse-temurin:17-jre keytool -genkeypair \
  -keystore /key/japlan.keystore -storetype PKCS12 -storepass:env PW -keypass:env PW \
  -alias japlan -keyalg RSA -keysize 3072 -validity 10000 -dname "CN=Ja-Plan"
base64 -w0 "$DIR/japlan.keystore" > "$DIR/keystore-base64.txt"
chmod 600 "$DIR"/*
echo
echo "Fertig. Inhalt für das Secret ANDROID_KEYSTORE_BASE64:"
echo "  $DIR/keystore-base64.txt"
echo "Sichert den Ordner $DIR und merkt euch das Passwort."
