# Cloudflare Tunnel für Signal K

Dieses Signal-K-Plugin betreibt einen [Cloudflare Tunnel](https://developers.cloudflare.com/tunnel/) als Container und schaltet ihn abhängig vom Internetstatus des Boots ein und aus. So läuft der Tunnel zum Beispiel nur bei „online“ und verbraucht über eine getaktete Verbindung kein Datenvolumen.

Dies ist ein privates Projekt ohne Verbindung zu Cloudflare.

## Voraussetzungen

- Signal K Server mit Docker oder Podman auf demselben Rechner
- [signalk-container](https://github.com/dirkwa/signalk-container) ab 1.6.0, installiert und aktiviert. Aktuelle Versionen benötigen Node.js 22 oder neuer.
- Ein Plugin, das `network.internet.state` veröffentlicht, zum Beispiel [signalk-internet](https://github.com/meri-imperiumi/signalk-internet)
- Ein in Cloudflare angelegter Tunnel und dessen Token

## Installation

Im Konfigurationsverzeichnis von Signal K (meist `~/.signalk`):

```sh
npm install github:Noetskal/signalk-cloudflare-tunnel
```

Danach den Signal K Server neu starten und das Plugin „Cloudflare Tunnel“ in der Plugin-Konfiguration aktivieren.

## Konfiguration

| Einstellung | Bedeutung |
| --- | --- |
| Tunnel Token | Token des Tunnels aus Cloudflare |
| Tunnel aktivieren bei Internetstatus | Statuswerte, bei denen der Tunnel laufen soll. Voreinstellung: nur „Online“ |

„Alle anderen Statuswerte“ umfasst alles außer `online`, `metered` und `offline`, also auch `captive` und einen noch unbekannten Status.

### Ziel in Cloudflare eintragen

Der Tunnel läuft in einem eigenen Container. `localhost` meint dort den Container selbst und nicht Signal K. Läuft Signal K direkt auf dem Host, trage in Cloudflare als Ziel ein:

```text
http://host.containers.internal:3000
```

Passe den Port an, falls dein Server einen anderen verwendet. Läuft Signal K selbst in einem Container, hängt die Adresse von dessen Netzwerk- und Port-Einstellungen ab.

## Verhalten

- Wechselt der Internetstatus, wird der Tunnel passend zur Auswahl gestartet oder gestoppt.
- Ist beim Start noch kein Status bekannt, bleibt der Tunnel aus oder wird gestoppt, außer „Alle anderen Statuswerte“ ist gewählt.
- Schlägt das Starten oder Stoppen fehl, folgt nach 30 Sekunden ein neuer Versuch. Der Abstand wächst bis auf höchstens 5 Minuten.
- Wird das Plugin deaktiviert, stoppt es den Container.

### Automatische Updates

Das Plugin verwendet `cloudflare/cloudflared:latest` und meldet den Container bei der Update-Prüfung von signalk-container an. Meldet sie ein neues Image, erstellt das Plugin den Container innerhalb von etwa 10 Minuten damit neu. Der Tunnel ist dabei kurz unterbrochen.

- Wie oft geprüft wird, legst du in signalk-container unter „Update check interval“ fest (Voreinstellung: 24 Stunden).
- Schaltest du dort „Background update checks“ aus, wird nur beim Start des Tunnels oder nach einer manuellen Prüfung aktualisiert.
- Bei `metered`, `offline` und `captive` aktualisiert das Plugin einen laufenden Tunnel nicht. signalk-container setzt seine automatische Prüfung bei diesen Statuswerten ab Version 1.38.0 aus.

## Sicherheit

- Der Tunnel kann deinen Signal K Server aus dem Internet erreichbar machen. Aktiviere die Anmeldung in Signal K und schütze den Zugang möglichst zusätzlich mit [Cloudflare Access](https://developers.cloudflare.com/cloudflare-one/).
- Der Token liegt im Klartext in der Plugin-Konfiguration und in den Umgebungsvariablen des Containers. Gib Backups und Ausgaben von `docker inspect` nicht ungeprüft weiter.
- Ist der Token in falsche Hände geraten, erneuere ihn in Cloudflare.

## Entwicklung

```sh
npm test
```

Die Tests simulieren den Container-Manager und brauchen weder Docker noch einen echten Tunnel.

## Lizenz

[MIT](LICENSE)
