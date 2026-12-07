# Zack billiger

Browser-Erweiterung für AliExpress (Chrome und Edge, Manifest V3). Sie findet dasselbe
Produkt billiger, zeigt den Preis mit Versand und blendet Kombi-Knaller, Werbung, Timer und
Pop-ups aus.

- **Preisvergleich:** Auf einer Produktseite vergleicht ein Klick die Bestellkosten der
  gewählten Variante und Menge samt Versand mit anderen Angeboten für dasselbe oder ein
  gleichwertiges Produkt.
- **Endpreis:** zeigt den Preis mit Versand und gegebenenfalls Einfuhrabgaben neben dem
  Seitenpreis, sofern die nötigen Angaben vorliegen.
- **AliExpress aufräumen:** Kombi-Knaller, Anzeigen, Countdown-Timer und Pop-ups ausblenden.
  Beim Ausschalten werden die ausgeblendeten Elemente wieder sichtbar.
- **Gutscheine und Kombi-Leiste:** den AliExpress-Gutscheincode im Warenkorb anzeigen und
  mit deiner Erlaubnis Kombi-Knaller-Seiten durchsuchen.

Den aktuellen Stand zur Store-Installation findest du auf der
[Projektseite der Erweiterung](https://zack-billiger.com/de/aliexpress-erweiterung.html).
Du kannst diesen Stand auch direkt [entpackt laden](#entpackt-laden).

## Warum der Quelltext öffentlich ist

Eine Erweiterung, die auf Einkaufsseiten mitläuft, sollte man prüfen können. Hier liegt der
lesbare Quelltext des für den Chrome Web Store vorgesehenen Erweiterungspakets.

Der Quelltext ist unter der unten genannten Lizenz öffentlich einsehbar (source-available).

## Wo du was findest

| Frage | Datei |
|---|---|
| Welche Rechte braucht die Erweiterung? | [`manifest.json`](manifest.json) mit `storage`, `alarms` und Seitenzugriff auf `*.aliexpress.com` |
| Was passiert im Hintergrund, wann geht etwas an unseren Dienst? | [`src/background/service-worker.js`](src/background/service-worker.js), Prüfung der Zustimmung in `hasConsent` |
| Erlaubnis zum Speichern | [`src/welcome/`](src/welcome/) (Willkommensseite nach der Installation), Schalter im [`src/popup/`](src/popup/) |
| Welche Daten werden gespeichert? | [`src/background/share-v2.js`](src/background/share-v2.js) und der Postausgang [`src/shared/offer-store.js`](src/shared/offer-store.js) |
| Preisvergleich, Suchen im Browser und nachgelesene Angebote | [`src/content/compare-run.js`](src/content/compare-run.js), Versand in [`src/background/compare.js`](src/background/compare.js) |
| Adressen des Dienstes und Grundeinstellungen | [`src/shared/messages.js`](src/shared/messages.js) |
| Abruf von Schaltern und Erkennungslisten | [`src/background/fetch-remote.js`](src/background/fetch-remote.js) |

Das Speichern ist nach der Installation aus. Solange die Erweiterung eingeschaltet ist, fragt sie
auch ohne diese Einwilligung die Konfiguration mit ihrer Versionsnummer beim Dienst ab.

Mit deiner Erlaubnis speichert Zack billiger angesehene Angebote und ordnet abgeschickte
AliExpress-Suchbegriffe den passenden Treffern zu. Die Kombi-Leiste sendet den Suchbegriff
an den Dienst, um nach Angeboten zu suchen. Ein per Klick gestarteter Preisvergleich sendet
die Daten des gewählten Produkts. Je nach Vergleich führt die Erweiterung zusätzlich bis
zu drei AliExpress-Suchen in deinem Browser aus und liest Angebotsseiten nach. Die dabei
gelesenen Suchtreffer und Angebotsdaten fließen ebenfalls in den Vergleich ein.

Trefferlinks können Affiliate-Links sein. Wenn du darüber kaufst, kann Zack billiger eine
Provision erhalten. Der Preis für dich bleibt gleich. Weitere Einzelheiten findest du in der
[Datenschutzerklärung](https://zack-billiger.com/de/datenschutz.html).

## Suchdienst

Der Dienst von Zack billiger koordiniert die Suche, prüft die Treffer und berechnet die
Vergleichspreise. Dieses Repository enthält die Browser-Erweiterung.

## Entpackt laden

1. Dieses Repository klonen oder als ZIP herunterladen und entpacken.
2. In Chrome `chrome://extensions` öffnen (in Edge `edge://extensions`) und den
   **Entwicklermodus** einschalten.
3. **Entpackte Erweiterung laden** und den Ordner mit `manifest.json` wählen.

Die Erweiterung ist direkt ladbar. Ihre Versionsnummer steht in [`manifest.json`](manifest.json).

## Sicherheit

Bitte melde Sicherheitslücken vertraulich per E-Mail. Die Adresse und Hinweise stehen in
[SECURITY.md](SECURITY.md).

## Lizenz

Für die Erweiterung gilt [PolyForm Strict 1.0.0](LICENSE). Die erlaubten Zwecke und
Bedingungen stehen im Lizenztext.

Die Schriften unter `src/zack/fonts/` (Roboto, Roboto Mono) stehen unter der SIL Open Font
License 1.1; der Text liegt jeweils als `LICENSE.txt` daneben.

[Datenschutz](https://zack-billiger.com/de/datenschutz.html) ·
[Nutzungsbedingungen](https://zack-billiger.com/de/nutzungsbedingungen.html) ·
[Impressum](https://zack-billiger.com/de/impressum.html)
