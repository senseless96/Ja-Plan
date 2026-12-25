# Ja-Plan

Unser Wedding Planner: Aufgaben, Gäste, Budget, Dienstleister, Sitzplan, Ablauf, Grüße, Dankeskarten und Paar-Modus.

## Installation auf Unraid

**Variante A: fertiges Image (Unraid-Vorlage)**

1. Code auf den Branch `main` pushen. GitHub Actions baut das Image (Reiter "Actions").
2. Unter GitHub → Packages → ja-plan die Sichtbarkeit auf "Public" stellen, falls sie privat ist.
3. `unraid/ja-plan.xml` nach `/boot/config/plugins/dockerMan/templates-user/my-ja-plan.xml` kopieren.
4. Docker → Add Container → Vorlage `ja-plan`, Benutzername und Passwort eintragen, Apply.

**Variante B: selbst bauen (Terminal, benötigt Docker Compose)**

    git clone https://github.com/senseless96/Ja-Plan.git
    cd Ja-Plan
    cp .env.example .env   # Benutzername und Passwort eintragen
    docker compose up -d --build

Danach: `http://<server-ip>:3000`

## Zugriff von unterwegs

Die Anmeldung allein verschlüsselt nichts. Nicht per Portfreigabe direkt ins Internet stellen,
sondern Tailscale/WireGuard oder einen Reverse-Proxy mit HTTPS verwenden.

## Konten

`APP_USER` und `APP_PASSWORD` legen beim ersten Start das Admin-Konto an. Weitere Personen legt der Admin
in der App unter "Personen verwalten" an (Admin, Bearbeiten, Nur ansehen). Jedes Konto sieht alle Daten.
Admin-Passwort vergessen: Variable `APP_RESET=1` setzen, neu starten, danach wieder entfernen.
Nach 10 Fehlversuchen ist ein Name pro IP-Adresse 15 Minuten gesperrt.

## Android-App

1. Einmalig im Unraid-Terminal `unraid/android-schluessel.sh` ausführen.
2. GitHub → Settings → Secrets and variables → Actions: `ANDROID_KEYSTORE_BASE64` und `ANDROID_KEYSTORE_PASSWORD` anlegen.
3. Actions → "Android-App bauen" → Run workflow. Die APK liegt danach unter Releases.

## Daten

Alles liegt in `/mnt/user/appdata/ja-plan/ja-plan.db`. Diesen Ordner ins Backup aufnehmen.
Das Repository ist öffentlich: keine Gästedaten oder Passwörter einchecken.
