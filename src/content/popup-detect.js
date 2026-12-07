// Erkennt Pop-ups (Werbe-Overlays, Gutschein-Fenster, Abfragen) an Merkmalen,
// nicht an Namen oder Texten — so trifft es auch Pop-ups, die AliExpress neu
// einführt. Keine Seitenänderung: die Funktion bekommt gemessene Eigenschaften
// eines Elements und antwortet, ob es ein Pop-up ist. Dadurch ohne echte Seite
// prüfbar.
//
// Im Zweifel ist es KEIN Pop-up: Leisten am Rand (Kopfzeile, Bottom-Bar),
// schwebende Knöpfe, unsichtbare Toast-Ebenen, alles mit Eingabe oder
// eingebettetem Fenster, echte Pflichtdialoge, Einwilligung, die
// Sicherheitsabfrage ("Schieberegler ziehen") und Container, die die Seite
// selbst enthalten, bleiben unberührt.

(function (root) {
  const NEVER = new Set(['BODY', 'HTML', 'MAIN', 'HEADER', 'FOOTER', 'NAV']);
  const MIN_OVERLAY_Z = 10; // Abdunkelung liegt immer über dem Seiteninhalt
  const MIN_CENTERED_Z = 100; // ein frei zentrierter Kasten muss deutlich darüber liegen
  const MIN_LOOSE_Z = 1000; // lose Ebene (absolute direkt an der Seite) oder freie Karte: nur weit oben
  const COMPANION_GAP = 48; // so weit neben dem Kasten darf ein Schließen-Knopf hängen

  // Nie ausblenden, weder als Element noch als Hülle darum oder darin: Eingaben
  // (Anmeldung, Formulare), eingebettete Fenster, Pflichtdialoge, Einwilligung und
  // die Sicherheitsabfrage — bleibt eine davon verborgen, hängt der Vorgang.
  const KEEP = [
    'input:not([type="hidden"])', 'select', 'textarea', '[contenteditable="true"]', 'iframe', 'dialog', '[role="alertdialog"]',
    '[id*="consent" i]', '[class*="consent" i]', '[id*="cookie" i]', '[class*="cookie" i]', '[id*="gdpr" i]', '[class*="gdpr" i]',
    '[id*="baxia" i]', '[class*="baxia" i]', '[id*="J_MIDDLEWARE" i]', '[class*="J_MIDDLEWARE" i]',
    '[id*="captcha" i]', '[class*="captcha" i]', '[id*="punish" i]', '[class*="punish" i]',
  ].join(', ');

  // Seiten, auf denen der Blocker nichts tut und Mitlesen nicht läuft: Warenkorb, Kasse,
  // Zahlung, Bestellung, Konto (auch Wunschliste, Nachrichten, Adressen) und Anmeldung. Dort
  // ist jeder Dialog potenziell nötig, und dort liest die Erweiterung nichts. Geprüft wird
  // „Host + Pfad“; der Dienst ergänzt die Liste um Pfadanfänge (rules.quietPaths).
  const QUIET_PAGES = Object.freeze([
    /^(?:login|passport|accounts?|pay|payment|cashier|trade|shoppingcart|order|my|member|msg|ilogisticsaddress)\./i,
    /\/(?:shoppingcart|cart|trade|checkout|cashier|pay|payment|order|orders|account|accounts|accountsettings|login|signin|sign-in|register|passport|member|my-account|wish|wishlist|message|messages|address|addresses)(?:[/._-]|$)/i,
    /\/ssr\/\d+\/BundleDeals3(?:\/|$)/i, // Kombi-Warenkorb
  ]);

  /** Liegt die Adresse ({ hostname, pathname }) auf einer Seite, wo der Blocker ruht? quietPaths: Pfadanfänge vom Dienst. */
  function isQuietPage(loc, quietPaths = []) {
    const path = loc?.pathname || '';
    const value = `${loc?.hostname || ''}${path}`;
    return QUIET_PAGES.some((re) => re.test(value)) || quietPaths.some((prefix) => path.startsWith(prefix));
  }

  function excluded(f) {
    return !f || !(f.fixed || f.docAbsolute || (f.inOverlay && f.modalAttr)) || !f.visible || f.ownUi || f.keep || f.hasLandmark
      || NEVER.has(String(f.tag).toUpperCase())
      || f.pointerEvents === 'none'; // Toast-Ebene o. ä., fängt keine Klicks
  }

  const zOf = (f) => (Number.isFinite(f.z) ? f.z : 0);

  /**
   * @param {object} f Gemessene Eigenschaften eines Elements:
   *   tag, fixed (position: fixed), docAbsolute (position: absolute ohne
   *   positionierten Vorfahren, liegt also frei über der Seite), visible,
   *   pointerEvents, z (Zahl, auto = 0), x, y, w, h (Rechteck im Fenster),
   *   vw, vh (Fenstergröße), scrollX, scrollY (wie weit die Seite gescrollt ist),
   *   modalAttr (role=dialog oder aria-modal=true), keep (trifft KEEP, siehe oben),
   *   hasLandmark (enthält main/header/nav/footer), ownUi (gehört zu dieser Erweiterung).
   * @returns {'overlay'|'dialog'|'card'|null} card = frei schwebende Karte
   *   (z. B. "Website-Benachrichtigungen erlauben" oben links) — kann auch ein
   *   Menü unter der Maus sein, deshalb prüft der Aufrufer, ob es der Nutzer geöffnet hat.
   */
  function classifyPopup(f) {
    if (excluded(f)) return null;
    const { w, h, vw, vh } = f;
    if (!(w > 0 && h > 0 && vw > 0 && vh > 0)) return null;
    const z = zOf(f);
    // Eine lose Ebene gehört nur ganz oben zu den Pop-ups, und nur in Fenstergröße —
    // eine Hülle, die die ganze (lange) Seite trägt, ist Inhalt.
    if (f.docAbsolute && !f.fixed && ((z < MIN_LOOSE_Z && !f.modalAttr) || h > vh * 1.5)) return null;
    const area = (w * h) / (vw * vh);

    if (w >= vw * 0.9 && h >= vh * 0.9 && (z >= MIN_OVERLAY_Z || f.modalAttr)) return 'overlay';
    if (f.modalAttr && area >= 0.03) return 'dialog';

    const cx = f.x + w / 2;
    const cy = f.y + h / 2;
    const centered = Math.abs(cx - vw / 2) <= vw * 0.15 && Math.abs(cy - vh / 2) <= vh * 0.3;
    if (z >= MIN_CENTERED_Z && w >= 200 && h >= 150 && area <= 0.9 && centered) return 'dialog';

    // Freie Karte: weit oben, mittelgroß, keine Leiste über die ganze Breite oder Höhe.
    // Auf der Seite, nicht weggeparkt (x: -9999). Eine lose Ebene scrollt mit: dafür zählt
    // ihre Lage auf der Seite, nicht im Fenster.
    const px = f.docAbsolute && !f.fixed ? f.x + (f.scrollX || 0) : f.x;
    const py = f.docAbsolute && !f.fixed ? f.y + (f.scrollY || 0) : f.y;
    const onPage = px < vw && px + w > 0 && py + h > 0 && (f.docAbsolute && !f.fixed ? true : py < vh);
    if (z >= MIN_LOOSE_Z && onPage && w >= 200 && w <= Math.min(720, vw * 0.8) && h >= 60 && h <= Math.min(600, vh * 0.8) && area <= 0.35) return 'card';
    return null;
  }

  /**
   * Kleines festes Geschwister eines ausgeblendeten Kastens (typisch: der
   * Schließen-Knopf, der neben statt im Pop-up hängt). Nur am Kasten selbst,
   * nie neben einer Abdunkelung (die liegt überall), und mindestens so hoch
   * wie das Pop-up — Chat-Knöpfe liegen darunter.
   * popup: { kind, z, x, y, w, h } des ausgeblendeten Elements.
   */
  function isCompanion(f, popup) {
    if (excluded(f) || !popup || popup.kind === 'overlay') return false;
    const z = zOf(f);
    if (!(z >= zOf(popup) && z >= MIN_OVERLAY_Z && f.w > 0 && f.h > 0 && f.w <= 160 && f.h <= 160)) return false;
    return f.x + f.w >= popup.x - COMPANION_GAP && f.x <= popup.x + popup.w + COMPANION_GAP
      && f.y + f.h >= popup.y - COMPANION_GAP && f.y <= popup.y + popup.h + COMPANION_GAP;
  }

  const api = { classifyPopup, isCompanion, isQuietPage, KEEP, QUIET_PAGES };
  root.NOCHBILLIGER_POPUP = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
