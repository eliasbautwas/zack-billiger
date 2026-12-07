// Vier kleine Funktionen auf allen AliExpress-Seiten, je für sich am Rahmen (feature.js):
// - kombiHide (Einstellung enabled): Kombi-Knaller-Kacheln auf Startseite, Suche und in
//   Produktempfehlungen bekommen ein Attribut und verschwinden; stop nimmt das Attribut zurück.
// - readAlong (Einstellung recording): gesehene Angebote (Suche, Startseite, Empfehlungen,
//   SuperDeals- und Kombi-Knaller-Seite, der angesehene Artikel) lesen, mit ihrer Art. Nur
//   lesen, nie ändern, nichts selbst abrufen. Die Karten der offenen Kombi-Seite gehen an
//   die Kombi-Leiste (NOCHBILLIGER_PAGE_OFFERS); nur mit „Teilen“ gehen die Angebote an den
//   Dienst, der sie an die gemeinsame Datenbank weitergibt, mit dem Lieferland der Seite. Auf
//   dem Gerät bleibt nichts. Auf Warenkorb-, Kassen-, Zahlungs-, Bestell-, Konto- und
//   Anmeldeseiten läuft es nicht (dieselbe Liste wie beim Pop-up-Blocker, isQuietPage).
// - bundleShortcuts: Links zu Kombi-Knaller-Seiten (/ssr/<zahl>/BundleDeals…) als Abkürzungen
//   für Popup und Kombi-Leiste merken (bundle-deals.js mergeShortcuts).
// - userPage: dem Abrufplaner melden, dass eine selbst geladene Seite da ist (fetch-client.js).
// AliExpress lädt beim Blättern nach und wechselt Seiten ohne Neuladen — deshalb prüft jede
// Funktion bei Änderungen der Seite erneut (gebündelt, page-watch.js über ctx.watch).

(function () {
  const { register } = globalThis.NOCHBILLIGER_FEATURE;
  const { submittedSearchTerm, MESSAGES } = globalThis.NOCHBILLIGER_SHARED;
  const MARK = 'data-nochbilliger-hidden';
  // Text, der nur aus Ziffern und Trennzeichen besteht (Uhr eines Angebots,
  // Restmenge): tickt jede Sekunde und macht keine Karte zum Kombi-Knaller.
  const TICK_TEXT = /^[\d\s:.,]*$/;
  // Ein unverändertes Angebot wird nach dieser Zeit erneut gemeldet, damit die
  // 7-Tage-Frist des Dienstes beim erneuten Sehen neu beginnt — nicht bei jedem Scan.
  const RESEND_MS = 6 * 60 * 60 * 1000;
  const LINK_SCAN_MS = 60 * 1000; // Kombi-Links höchstens einmal je Minute ansehen
  const LATER_MS = 1500;

  // Textänderungen zählen, weil recycelte Karten nur ihren Text tauschen; reine Zähler nicht.
  const PAGE_CHANGES = { attributes: ['href', 'alt'], characterData: true, delay: 150 };
  const relevant = ({ added, parents, changed, texts }) =>
    added.size || parents.size || changed.size || [...texts].some((el) => !TICK_TEXT.test(el.textContent));

  // Die Erkennungslisten (kombi-filter.js) gelten für alle Funktionen des Tabs.
  const useFilterRules = (rules) => globalThis.NOCHBILLIGER_FILTER.useRules(rules);

  // ------------------------------------------------------------ Ausblenden

  let hidden = null; // { style, report } solange kombiHide läuft
  // Ausgeblendete Kombi-Kacheln dieses Tabs für die Brücke in der normalen Suche
  // (kombi-bridge.js): dieselbe Zählung wie das Symbol-Abzeichen, ohne zweiten Scan.
  const hiddenListeners = new Set();
  let hiddenSnapshot = { count: 0, tiles: [] };

  function publishHidden(tiles) {
    const list = [...tiles];
    if (list.length === hiddenSnapshot.count && list.every((el, i) => el === hiddenSnapshot.tiles[i])) return;
    hiddenSnapshot = { count: list.length, tiles: list };
    for (const listener of hiddenListeners) {
      try { listener(hiddenSnapshot); } catch (err) { console.error('[Zack billiger]', err); }
    }
  }

  globalThis.NOCHBILLIGER_KOMBI_HIDDEN = Object.freeze({
    subscribe(listener) {
      hiddenListeners.add(listener);
      listener(hiddenSnapshot);
      return () => hiddenListeners.delete(listener);
    },
  });

  function sendCount(count) {
    try {
      chrome.runtime.sendMessage({ type: MESSAGES.REPORT_HIDDEN_COUNT, count })
        .catch(() => { /* Dienst gerade nicht erreichbar — nur das Zählsymbol fehlt. */ });
    } catch { /* Erweiterung neu geladen */ }
  }

  register('kombiHide', {
    setting: 'enabled',
    needs: ['NOCHBILLIGER_FILTER'],
    routes(loc, rules) {
      useFilterRules(rules);
      return globalThis.NOCHBILLIGER_FILTER.isFilteredPage(loc.href);
    },
    start(ctx) {
      const { bundleTiles } = globalThis.NOCHBILLIGER_FILTER;
      const style = document.createElement('style');
      style.textContent = `[${MARK}] { display: none !important; }`;
      (document.head || document.documentElement).appendChild(style);
      let lastCount = -1;
      const report = (count) => {
        if (count === lastCount) return;
        lastCount = count;
        sendCount(count);
      };
      hidden = { style, report };
      const scan = () => {
        const tiles = bundleTiles(document);
        // React recycelt Karten: verschwundene Kombi-Merkmale müssen die Karte freigeben.
        for (const el of document.querySelectorAll(`[${MARK}]`)) {
          if (!tiles.has(el)) el.removeAttribute(MARK);
        }
        for (const tile of tiles) if (!tile.hasAttribute(MARK)) tile.setAttribute(MARK, '');
        const marked = document.querySelectorAll(`[${MARK}]`);
        report(marked.length);
        publishHidden(marked);
      };
      ctx.watch({ ...PAGE_CHANGES, onChange(batch) { if (relevant(batch)) scan(); } });
      scan();
    },
    stop() {
      if (!hidden) return;
      for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
      hidden.style.remove();
      hidden.report(0);
      publishHidden([]);
      hidden = null;
    },
  });

  // ------------------------------------------------------------ Kombi-Karten der Seite

  // Die Kombi-Leiste (bundle-bar.js) sucht in denselben Karten, die readAlong ohnehin liest —
  // ein Leser, kein zweiter. Gesammelt je Kombi-Seite: AliExpress tauscht beim Blättern den
  // Inhalt vorhandener Karten aus, gelesene Karten sollen trotzdem auffindbar bleiben.
  // Nur im Speicher dieses Tabs; mit neuer Seite beginnt die Sammlung neu.
  const pageCards = { path: null, cards: new Map() };
  const cardListeners = new Set();
  const cardSnapshot = () => ({ path: pageCards.path, cards: [...pageCards.cards.values()] });

  function collectBundleCards(offers) {
    const path = globalThis.NOCHBILLIGER_BUNDLE?.bundlePath(location.href) || null;
    let changed = path !== pageCards.path;
    if (changed) pageCards.path = path;
    if (changed) pageCards.cards = new Map();
    if (path) {
      for (const offer of offers) {
        if (offer.bundle !== true || globalThis.NOCHBILLIGER_BUNDLE.bundlePath(offer.url) !== path) continue;
        const known = pageCards.cards.get(String(offer.id));
        if (known && known.price === offer.price && known.title === offer.title && known.thumb === offer.thumb) continue;
        pageCards.cards.set(String(offer.id), offer);
        changed = true;
      }
    }
    if (!changed) return;
    const snapshot = cardSnapshot();
    for (const listener of cardListeners) {
      try { listener(snapshot); } catch (err) { console.error('[Zack billiger]', err); }
    }
  }

  // subscribe(fn): fn({ path, cards }) sofort mit dem bisher Gelesenen und bei jeder
  // Änderung; Rückgabe meldet ab.
  globalThis.NOCHBILLIGER_PAGE_OFFERS = Object.freeze({
    subscribe(listener) {
      cardListeners.add(listener);
      if (pageCards.path) listener(cardSnapshot());
      return () => cardListeners.delete(listener);
    },
  });

  // ------------------------------------------------------------ Mitlesen

  // Schlüssel -> { stand, sentAt }: erst nach bestätigter Annahme eingetragen,
  // damit nichts doppelt gesendet und nichts Abgelehntes vergessen wird.
  const recorded = new Map();
  // Artikelnummer -> 'superdeal' | 'normal', sobald die Art in diesem Tab sicher
  // erkannt ist (Suchdaten, SuperDeals-Seite). Gilt dann auch für dieselbe Karte
  // dort, wo die Art nicht erkennbar ist — sonst überschriebe sie den SuperDeal.
  const knownKinds = new Map();

  /** Lieferland der Seite: nur region aus dem Cookie aep_usuc_f („…&region=DE&…“), sonst null. */
  function shipToOfPage() {
    const raw = String(document.cookie || '').match(/(?:^|;\s*)aep_usuc_f=([^;]*)/)?.[1] || '';
    let text = raw;
    try { text = decodeURIComponent(raw); } catch { /* roh lesen */ }
    const region = new URLSearchParams(text).get('region');
    return /^[A-Z]{2}$/.test(region || '') ? region : null;
  }

  register('readAlong', {
    setting: 'recording',
    needs: ['NOCHBILLIGER_READ', 'NOCHBILLIGER_FILTER', 'NOCHBILLIGER_POPUP'],
    // Nie Warenkorb, Kasse, Bestellungen, Konto oder Anmeldung mitlesen.
    routes: (loc, rules) => !globalThis.NOCHBILLIGER_POPUP.isQuietPage(loc, rules.quietPaths),
    start(ctx) {
      useFilterRules(ctx.rules);
      const { readOfferCards, readEmbeddedSearch, readProductPage, productOffer } = globalThis.NOCHBILLIGER_READ;
      const { imageId } = globalThis.NOCHBILLIGER_CONTRACTS || {};
      let timer = null;
      let running = false;
      // Adresse und Lieferland, für die die eingebettete Suche schon gelesen ist; neue Adresse,
      // Länderwechsel oder fehlendes Land geben sie wieder frei.
      let embeddedFor = null;
      let lastHref = location.href;
      const navigation = globalThis.performance?.getEntriesByType('navigation')[0];
      const resultPage = navigation?.name?.split('#')[0];
      const navigationStartedAt = globalThis.performance?.timeOrigin;

      /** Alles, was der Dienst von einem Angebot weitergibt; ändert sich etwas davon, wird neu gemeldet. */
      const offerStand = (offer) => {
        const thumb = offer.thumb || '';
        const thumbKey = (imageId && imageId(thumb)) || thumb;
        return JSON.stringify([
          offer.price, offer.currency || '', offer.variant || '', offer.shipping ?? null,
          thumbKey, offer.unitChip?.text || '', offer.title || '', offer.kind || '',
        ]);
      };

      // Die Route prüft der Rahmen erst nach dem Seitenwechsel; ein schon geplanter Durchlauf
      // fragt deshalb selbst unmittelbar vor dem Lesen und vor dem Senden.
      const quiet = () => globalThis.NOCHBILLIGER_POPUP.isQuietPage(location, ctx.rules.quietPaths);

      async function recordOnce() {
        if (quiet()) return;
        // Adresse und Lieferland vor dem Lesen festhalten: Was danach zu einer anderen Seite oder
        // einem anderen Land gehört, wird verworfen. Ohne Land gehen normale Angebote nicht
        // hinaus und gelten nicht als gemeldet; ein Länderwechsel meldet neu.
        const href = location.href;
        const shipTo = shipToOfPage();
        const unchanged = () => ctx.alive() && location.href === href && shipToOfPage() === shipTo && !quiet();
        const offers = readOfferCards(document, href);
        collectBundleCards(offers);
        // Ohne „Teilen“ geht nichts an den Dienst; er hielte es ohnehin nicht fest.
        if (ctx.setting('saveOffers') !== true) return;
        const consentAt = ctx.setting('saveOffersSince');
        const term = consentAt > 0 && navigationStartedAt >= consentAt && resultPage === href.split('#')[0]
          && !globalThis.NOCHBILLIGER_READ.hasVisibleChallenge(document) ? submittedSearchTerm(href) : null;
        // Auf der Produktseite auch den Artikel selbst (Preis der gewählten Variante).
        const own = /\/item\/\d+/.test(location.pathname) && productOffer(readProductPage(document, location.href), location.origin);
        if (own) offers.push(own);
        const embeddedKey = JSON.stringify([href, shipTo, consentAt]);
        const readEmbedded = (shipTo || term) && embeddedFor !== embeddedKey;
        if (readEmbedded && document.readyState !== 'loading') {
          const embedded = await readEmbeddedSearch(document, location.origin, { resultsOnly: Boolean(term) }).catch(() => []);
          if (!unchanged()) return;
          offers.push(...embedded.map((offer) => term ? { ...offer, searchResult: true } : offer));
        }
        for (const offer of offers) {
          if (!offer.bundle && offer.kind) knownKinds.set(String(offer.id), offer.kind);
        }
        for (const offer of offers) {
          if (!offer.bundle && !offer.kind && knownKinds.has(String(offer.id))) offer.kind = knownKinds.get(String(offer.id));
        }
        const now = Date.now();
        const fresh = [];
        const sent = []; // [Schlüssel, Stand] in Sendereihenfolge
        const inBatch = new Set();
        for (const offer of offers) {
          if (!offer.bundle && !shipTo) continue;
          const offerKey = offer.bundle ? `${offer.id}:b` : `${offer.id}:n:${shipTo}`;
          const key = offer.searchResult ? JSON.stringify([offerKey, term]) : offerKey;
          const stand = offerStand(offer);
          const known = recorded.get(key);
          if (known && known.stand === stand && now - known.sentAt < RESEND_MS) continue;
          const batchKey = `${key}\n${stand}`;
          if (inBatch.has(batchKey)) continue; // in diesem Durchlauf schon dabei
          inBatch.add(batchKey);
          fresh.push(offer);
          sent.push([key, stand]);
        }
        if (!fresh.length || !unchanged()) return;
        if (term && (ctx.setting('saveOffersSince') !== consentAt || globalThis.NOCHBILLIGER_READ.hasVisibleChallenge(document))) return;
        // Erst nach bestätigter Annahme als gemeldet vermerken; bei Fehler oder
        // Ablehnung bleibt der alte Stand, der nächste Durchlauf versucht es erneut.
        const search = fresh.some((offer) => offer.searchResult) ? { term, navigationStartedAt } : null;
        const answer = await chrome.runtime.sendMessage({ type: MESSAGES.STORE_OFFERS, offers: fresh, shipTo,
          ...(search ? { search } : {}) }).catch(() => null);
        if (!answer?.ok || !unchanged()) return;
        if (readEmbedded && document.readyState !== 'loading') embeddedFor = embeddedKey;
        for (const [key, stand] of sent) recorded.set(key, { stand, sentAt: now });
      }

      const schedule = () => { if (!timer) timer = setTimeout(tick, LATER_MS); };
      const tick = ctx.guard(async () => {
        timer = null;
        if (running) { schedule(); return; } // ein Durchlauf wartet noch auf den Dienst
        running = true;
        try { await recordOnce(); } finally { running = false; }
      });
      // Teilen eingeschaltet (Popup, Panel, Willkommensseite): die offene Seite gleich lesen,
      // nicht erst beim nächsten Umbau.
      const onShare = (changes, area) => { if (area === 'local' && changes.saveOffers?.newValue === true) schedule(); };
      chrome.storage.onChanged.addListener(onShare);
      ctx.signal.addEventListener('abort', () => { clearTimeout(timer); chrome.storage.onChanged.removeListener?.(onShare); });
      ctx.watch({
        ...PAGE_CHANGES,
        onChange(batch) {
          // Neue Adresse ohne Neuladen: die eingebettete Suche der neuen Seite lesen.
          if (location.href !== lastHref) {
            lastHref = location.href;
            schedule();
          } else if (relevant(batch)) schedule();
        },
      });
      if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', schedule, { once: true, signal: ctx.signal });
      schedule();
    },
    stop() { /* Timer endet mit dem Abbruchsignal; gemeldete Stände gelten weiter. */ },
  });

  // ------------------------------------------------------------ Kombi-Abkürzungen

  let lastLinkScan = 0;

  // Neue Kombi-Seiten tauchen als Links im Seitenkopf und in Aktionen auf; ohne
  // eigenen Abruf, nur aus dem, was ohnehin auf der Seite steht.
  register('bundleShortcuts', {
    needs: ['NOCHBILLIGER_BUNDLE'],
    start(ctx) {
      const bundle = globalThis.NOCHBILLIGER_BUNDLE;
      const scan = ctx.guard(async () => {
        const now = Date.now();
        if (now - lastLinkScan < LINK_SCAN_MS) return;
        lastLinkScan = now;
        const paths = new Set();
        for (const a of [...document.querySelectorAll('a[href*="BundleDeals"]')].slice(0, 200)) {
          const path = bundle.bundlePath(a.href);
          if (path) paths.add(path);
        }
        const own = bundle.bundlePath(location.href);
        if (own) paths.add(own);
        if (!paths.size) return;
        const stored = (await chrome.storage.local.get(bundle.SHORTCUTS_KEY))[bundle.SHORTCUTS_KEY];
        if (!ctx.alive()) return;
        const next = bundle.mergeShortcuts(stored, [...paths], now);
        if (next) await chrome.storage.local.set({ [bundle.SHORTCUTS_KEY]: next });
      });
      ctx.watch({ attributes: ['href'], delay: 150, onChange: scan });
      scan();
    },
    stop() {},
  });

  // ------------------------------------------------------------ Selbst geladene Seite

  // Selbst geladene Seite mit Daten und ohne sichtbare Abfrage: der Abrufplaner darf
  // nach einer Sperre wieder einen Probeabruf wagen (fetch-client.js prüft selbst, was
  // die Seite hergibt, und meldet jede Adresse höchstens einmal). Die Suchtreffer der
  // Seite gibt er ihm nur mit „Mitlesen“ (Kandidaten im Speicher des Dienstes, nicht auf Platte).
  register('userPage', {
    needs: ['NOCHBILLIGER_FETCH'],
    start(ctx) {
      let timer = null;
      const report = ctx.guard(() => {
        timer = null;
        globalThis.NOCHBILLIGER_FETCH.reportUserPage({ withSearch: ctx.setting('recording') === true });
      });
      const schedule = () => { if (!timer) timer = setTimeout(report, LATER_MS); };
      ctx.signal.addEventListener('abort', () => clearTimeout(timer));
      ctx.watch({ ...PAGE_CHANGES, onChange(batch) { if (relevant(batch)) schedule(); } });
      schedule();
    },
    stop() {},
  });
})();
