// Erkennt Kombi-Knaller-Angebote auf AliExpress und grenzt eine Produktkarte ab
// (gemeinsam für Kombi-Ausblenden und Werbung). Keine Seitenänderung, kein
// Netzwerk: die Funktionen bekommen Adressen oder Knoten und geben Antworten
// zurück — dadurch ohne echte Seite prüfbar.
//
// Eine Kombi-Knaller-Karte verlinkt nicht auf /item/…, sondern auf die
// Kombi-Knaller-Seite, z. B. /ssr/300000512/BundleDealsDutyCovered?productIds=….
// SuperDeals haben eine eigene Seite /ssr/300002660/Deals-HomePage?…&source=superdeals.

(function (root) {
  // Eingebaute Erkennungslisten; der Dienst ergänzt sie über useRules, ersetzt sie nie.
  // Texte vergleichen ganz, ohne Groß-/Kleinschreibung, Bindestriche als Leerzeichen.
  const LISTS = {
    // Pfadanfang des Kombi-Kanals, auch bei umbenanntem Seitennamen.
    bundlePaths: ['/ssr/300000512'],
    // Seitennamen unter /ssr/<zahl>/.
    bundlePageNames: ['BundleDeals'],
    bundleLabels: ['combo blast', 'bundle deal', 'bundle deals', 'kombi knaller', 'kombiknaller'],
    // Werbekennzeichnung; unbekannte Sprachen bleiben sichtbar.
    adLabels: ['ad', 'ads', 'advertisement', 'sponsored', 'promoted', 'anzeige', 'werbung', 'werbeanzeige', 'gesponsert',
      'annonce', 'publicité', 'sponsorisé', 'anuncio', 'publicidad', 'patrocinado', 'pubblicità', 'sponsorizzato',
      'advertentie', 'gesponsord', 'reklama', 'sponsorowane', 'реклама'],
  };
  const SUPERDEALS_LINK = /\/ssr\/\d+\/[^/?#]*Deals-HomePage|[?&]source=superdeals(?:[&#]|$)/i;
  const MAX_CLIMB = 12;
  const MAX_VISIT = 1500; // Elemente je Kartensuche über alle Stufen; eine Karte hat etwa 60
  const MAX_TILE_HEIGHT = 700;
  const MAX_TILE_AREA = 320 * 1000; // auch Listenansicht (breit, flach) passt darunter
  const PRODUCT_IMAGE_PX = 100; // kleiner sind Aufkleber, Sterne, Shop-Logos
  const NEVER_HIDE = new Set(['BODY', 'HTML', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE']);
  const DIALOG = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';
  const BUY_BUTTON = /warenkorb|in den korb|jetzt kaufen|kaufen|bestellen|add to cart|buy now|checkout/i;
  const FILLER_BLOCK = 'a[href], button, input, select, textarea, img, picture, video, canvas, iframe, [role="button"]';
  const PRICE = /[€$£]|\b(?:EUR|USD|GBP)\b/i;

  const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
  const labelText = (value) => norm(String(value ?? '').replace(/[-‐–]+/g, ' ')).toLowerCase();
  let AD_LABELS = new Set(LISTS.adLabels);
  let BUNDLE_LABELS = new Set(LISTS.bundleLabels);
  let bundlePaths = LISTS.bundlePaths;

  /**
   * Erkennungslisten des Dienstes (fetch-contracts.js readRules: adLabels, bundleLabels,
   * bundlePaths) zu den eingebauten nehmen; fehlende oder leere Listen lassen die eingebauten.
   */
  function useRules(rules = {}) {
    const more = (name) => (Array.isArray(rules?.[name]) ? rules[name] : []);
    AD_LABELS = new Set([...LISTS.adLabels, ...more('adLabels').map(labelText)]);
    BUNDLE_LABELS = new Set([...LISTS.bundleLabels, ...more('bundleLabels').map(labelText)]);
    bundlePaths = [...LISTS.bundlePaths, ...more('bundlePaths')];
  }

  /** Ist der ganze Text eine bekannte Werbekennzeichnung („Werbeanzeige“, „Sponsored“)? */
  const isAdLabel = (value) => AD_LABELS.has(labelText(value));

  // Nur Adressen von AliExpress zählen, keine fremden Hosts oder eingebetteten Tracking-URLs.
  function aliUrl(href) {
    if (!href) return null;
    try {
      const url = new URL(String(href), 'https://www.aliexpress.com');
      return /^https?:$/.test(url.protocol) && /(^|\.)aliexpress\.com$/i.test(url.hostname) ? url : null;
    } catch { return null; }
  }

  /** Artikelnummer eines Produktziels (Artikel oder Kombi-Angebot); der Kanal allein ist keins. */
  function productKey(href) {
    const url = aliUrl(href);
    if (!url) return null;
    const item = url.pathname.match(/^\/item\/(\d+)\.html$/i);
    if (item) return item[1];
    if (!isBundleLink(href)) return null;
    return url.searchParams.get('productIds')?.match(/^\d+/)?.[0] || null;
  }

  /** Zeigt die Adresse auf ein Kombi-Knaller-Angebot? */
  function isBundleLink(href) {
    const url = aliUrl(href);
    if (!url) return false;
    const path = url.pathname.toLowerCase();
    if (bundlePaths.some((p) => path === p.toLowerCase() || path.startsWith(p.toLowerCase() + '/'))) return true;
    const page = path.match(/^\/ssr\/\d+\/([^/]+)/)?.[1];
    return !!page && LISTS.bundlePageNames.some((name) => page.startsWith(name.toLowerCase()));
  }

  /** Zeigt die Adresse auf die SuperDeals-Seite (nie auf einen Kombi-Knaller)? */
  function isSuperDealsLink(href) {
    const url = String(href ?? '');
    return !!aliUrl(url) && !isBundleLink(url) && SUPERDEALS_LINK.test(url);
  }

  /**
   * Startseite, Suche und Empfehlungen auf Artikelseiten werden gefiltert.
   * Der bewusst geoeffnete Kombi-Kanal und Transaktionsseiten bleiben unveraendert.
   */
  function isFilteredPage(url) {
    let parsed;
    try { parsed = new URL(String(url)); } catch { return false; }
    if (!/(^|\.)aliexpress\.com$/.test(parsed.hostname)) return false;
    const path = parsed.pathname;
    if (/^\/item\/\d+\.html$/i.test(path)) return true;
    if (path === '/' || path === '' || path === '/index.html') return true;
    return /^\/(w|wholesale|category|af|premium)(\/|$|-)/.test(path);
  }

  /** Ganze Produktkarte, nie Raster, Hauptprodukt, Navigation, Formular oder Dialog.
   * Vom Startknoten aufwärts bis zur kleinsten Hülle mit genau einem Produktziel, Bild und
   * Preis; von dort weiter, solange daneben nur Werbekennzeichnung oder Leeres liegt (die
   * Hülle mit dem Etikett „Werbeanzeige“ und der Rastereintrag gehen mit). Ein zweites
   * Produktziel, ein unbekannter Bildlink, mehrere getrennte Produktbilder, Kaufknöpfe,
   * Eingaben und Übergröße begrenzen. Jede Suche besucht höchstens MAX_VISIT Elemente;
   * wird es mehr, gibt es keine Karte.
   */
  function findOfferTile(seed) {
    if (!seed?.closest || seed.closest(`header, nav, footer, form, ${DIALOG}`)) return null;
    // Eigene Oberfläche (page-watch.js; ohne sie, etwa in Werkzeugen, gibt es keine).
    if (root.NOCHBILLIGER_PAGE_WATCH?.isOwnUi(seed)) return null;
    const visit = { left: MAX_VISIT };
    let tile = null;
    for (let node = seed, below = null, step = 0; node && step < MAX_CLIMB; below = node, node = node.parentElement, step++) {
      if (NEVER_HIDE.has(node.tagName) || node.matches(`form, ${DIALOG}`)) break;
      // Über der Karte zuerst das Billige: liegt daneben mehr als Füllung, ist hier Schluss,
      // bevor der (womöglich riesige) Teilbaum durchsucht wird.
      if (tile && (!onlyFiller(node, below) || !fits(node))) break;
      const found = inspect(node, visit);
      if (found === TOO_BIG) return null;
      if (found === BOUNDARY) break;
      if (tile) {
        tile = node;
        continue;
      }
      if (found.known === 1 && found.image && PRICE.test(node.textContent)) {
        if (!fits(node)) return null;
        tile = node;
      }
    }
    return tile;
  }

  const BOUNDARY = 'boundary';
  const TOO_BIG = 'too-big';
  const INNER_BLOCK = `h1, h2, input, select, textarea, form, ${DIALOG}`;

  // Ein Durchgang durch den Teilbaum, mit frühem Abbruch: BOUNDARY bei Überschrift,
  // Eingabe, Dialog, Kaufknopf, zweitem Produkt oder Bildlink ohne erkennbares Produkt;
  // TOO_BIG, wenn das Besuchsbudget der Suche aufgebraucht ist.
  function inspect(node, visit) {
    const keys = new Set();
    let image = false;
    const walker = node.ownerDocument.createTreeWalker(node, 1 /* NodeFilter.SHOW_ELEMENT */);
    for (let el = node; el; el = walker.nextNode()) {
      if (--visit.left < 0) return TOO_BIG;
      if (el !== node) {
        if (el.matches(INNER_BLOCK)) return BOUNDARY;
        if (el.matches('button, [role="button"]') && BUY_BUTTON.test(el.textContent)) return BOUNDARY;
      }
      if (el.matches('img, picture')) image = true;
      if (!el.matches('a[href]')) continue;
      const key = productKey(el.getAttribute('href'));
      if (key) keys.add(key);
      else if (el.querySelector('img, picture')) return BOUNDARY;
      if (keys.size > 1) return BOUNDARY;
    }
    return { known: keys.size, image };
  }

  /** Enthält der Knoten einen Kauf- oder Warenkorbknopf? */
  function hasBuyButton(node) {
    return [...node.querySelectorAll('button, [role="button"]')].some((b) => BUY_BUTTON.test(b.textContent));
  }

  // Neben der Karte nur Leeres oder die Werbekennzeichnung: kein Link, kein Bild, keine Bedienung.
  function onlyFiller(node, below) {
    for (const child of node.childNodes) {
      if (child === below || child.nodeType === 8) continue;
      const text = norm(child.textContent);
      if (text && !isAdLabel(text)) return false;
      if (child.nodeType === 1 && (child.matches(FILLER_BLOCK) || child.querySelector(FILLER_BLOCK))) return false;
    }
    return true;
  }

  // Nie größer als eine Karte. Kartenmaße wachsen mit dem Fenster kaum (etwa 260 × 350–400 px
  // bei 1440 px), Listenansicht ist breit und flach. Deshalb Höhe und Fläche begrenzen, mit
  // Mindestwerten für kleine Fenster: zwei Reihen oder eine ganze Rasterzeile sind immer zu groß.
  // Feste Obergrenzen, damit ein großes Fenster keine ganzen Bereiche zur „Karte“ macht.
  function fits(el) {
    const doc = el.ownerDocument;
    const view = doc.defaultView;
    const vw = doc.documentElement.clientWidth || view?.innerWidth || 1440;
    const vh = doc.documentElement.clientHeight || view?.innerHeight || 1000;
    const { width, height } = el.getBoundingClientRect();
    const maxHeight = Math.min(Math.max(450, vh * 0.5), MAX_TILE_HEIGHT);
    const maxArea = Math.min(Math.max(300 * 450, vw * vh * 0.2), MAX_TILE_AREA);
    return height <= maxHeight && width * height <= maxArea && oneProductImage(el);
  }

  // Eine Karte zeigt ein Produktbild. Karussellfolien liegen übereinander oder außerhalb
  // der Karte, Aufkleber und Sterne sind klein; zwei große, nebeneinander liegende Bilder
  // innerhalb der Hülle sind zwei Produkte (auch ohne Link, per Skript bedient).
  function oneProductImage(el) {
    const box = el.getBoundingClientRect();
    const inside = (r) => {
      const x = r.left + r.width / 2;
      const y = r.top + r.height / 2;
      return x >= box.left && x <= box.right && y >= box.top && y <= box.bottom;
    };
    const big = [];
    for (const img of el.querySelectorAll('img')) {
      const r = img.getBoundingClientRect();
      if (r.width < PRODUCT_IMAGE_PX || r.height < PRODUCT_IMAGE_PX || !inside(r)) continue;
      for (const other of big) {
        const w = Math.min(r.right, other.right) - Math.max(r.left, other.left);
        const h = Math.min(r.bottom, other.bottom) - Math.max(r.top, other.top);
        const overlap = w > 0 && h > 0 ? w * h : 0;
        if (overlap < 0.5 * Math.min(r.width * r.height, other.width * other.height)) return false;
      }
      big.push(r);
    }
    return true;
  }

  /** Ganzer kurzer Badge-Text „Kombi-Knaller“, „Combo Blast ›“ (Pfeil am Ende erlaubt). */
  function isBundleLabel(value) {
    return BUNDLE_LABELS.has(labelText(value).replace(/\s*[>›»→]$/, ''));
  }

  const BADGE_SELECTOR = 'span, div, em, b, strong, img[alt]';

  function isBundleBadgeElement(el) {
    if (!el || el.childElementCount > 2) return false;
    const text = el.getAttribute('alt') || el.textContent;
    // Erst die Länge: dieser Weg läuft bei jeder Änderung über alle kleinen Elemente der Seite.
    if (text.length > 40 || el.closest('h1, h2, h3, [itemprop="name"]')) return false;
    return isBundleLabel(text);
  }

  /**
   * Kombi-Bereich der Startseite: ein Link in den Kombi-Kanal mit der Überschrift
   * „Kombi-Knaller“ über mehreren Angeboten (data-product-ids). Geht samt Hüllen, die nur
   * ihn enthalten. Menü- und Textlinks haben keine Überschrift und bleiben; andere Seiten
   * und die eigene Oberfläche bleiben unberührt.
   */
  function bundleSection(link) {
    const path = link.ownerDocument.defaultView?.location?.pathname ?? '/';
    if (!/^\/(?:index\.html)?$/.test(path)) return null;
    if (!isBundleLink(link.getAttribute('href')) || link.closest(`header, nav, footer, form, ${DIALOG}`)) return null;
    if (root.NOCHBILLIGER_PAGE_WATCH?.isOwnUi(link)) return null;
    const heading = link.querySelector('h2, h3');
    if (!heading || !isBundleLabel(heading.textContent) || link.querySelectorAll('[data-product-ids]').length < 2) return null;
    let box = link;
    for (let i = 0; i < 2; i++) {
      const parent = box.parentElement;
      if (!parent || NEVER_HIDE.has(parent.tagName) || parent.childElementCount !== 1 || norm(parent.textContent) !== norm(box.textContent)
        || root.NOCHBILLIGER_PAGE_WATCH?.isOwnUi(parent)) break;
      box = parent;
    }
    return box;
  }

  function hasBundleBadge(tile) {
    if (!tile) return false;
    if (tile.matches?.(BADGE_SELECTOR) && isBundleBadgeElement(tile)) return true;
    for (const el of tile.querySelectorAll?.(BADGE_SELECTOR) || []) {
      if (isBundleBadgeElement(el)) return true;
    }
    return false;
  }

  function bundleTiles(doc) {
    const tiles = new Set();
    for (const a of doc.querySelectorAll('a[href]')) {
      if (!isBundleLink(a.getAttribute('href'))) continue;
      const tile = findOfferTile(a) || bundleSection(a);
      if (tile) tiles.add(tile);
    }
    // Rueckfall fuer Empfehlungen mit normalem Artikellink und separatem Badge.
    // Vollstaendiger kurzer Badge-Text, niemals Titel oder freie Teilwortsuche.
    for (const el of doc.querySelectorAll(BADGE_SELECTOR)) {
      if (!isBundleBadgeElement(el)) continue;
      const tile = findOfferTile(el);
      if (tile) tiles.add(tile);
    }
    return tiles;
  }

  const api = { LISTS, useRules, isAdLabel, hasBuyButton, isBundleLink, isSuperDealsLink, isFilteredPage, findOfferTile, bundleSection, productKey, isBundleLabel, hasBundleBadge, bundleTiles };
  root.NOCHBILLIGER_FILTER = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
