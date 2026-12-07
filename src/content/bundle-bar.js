// Kombi-Leiste auf den Kombi-Knaller-Seiten (/ssr/300000512/BundleDeals…): ein Suchfeld im
// Seitenkopf, darunter bei Bedarf eine Schublade mit Treffern. Die Seite selbst hat keine
// Suche, nur endlos nachladende Kategorien. Funktion bundleBar am Rahmen (feature.js),
// Einstellung „Mitlesen“ (recording).
//
// Gesucht wird
// - in den Karten der offenen Kombi-Seite, die readAlong ohnehin liest (content-script.js,
//   NOCHBILLIGER_PAGE_OFFERS): was AliExpress beim Blättern geladen hat, auch Karten, deren
//   Inhalt die Seite inzwischen ausgetauscht hat. Das geht auch ohne „Teilen“;
// - in den Kategorien dieser Kombi-Seite, die der Kombi-Feed (kombi-feed.js,
//   NOCHBILLIGER_KOMBI_FEED) in ruhigem Tempo selbst nachlädt und auf dem Gerät behält —
//   ebenfalls ohne „Teilen“. Die Leiste selbst lädt nichts;
// - nur mit „Teilen“ zusätzlich in der gemeinsamen Datenbank des Suchdiensts: Kombi-Knaller
//   mit den Suchwörtern (V2_SHARED_BUNDLES) und bei Enter oder längerer Tipp-Pause
//   bedeutungsähnliche (V2_SIMILAR_BUNDLES). Jeder Text geht dort zum Embedding an einen
//   Anbieter, Teil-Eingaben sollen nicht ankommen. Ohne bekannte Währung fragt die Leiste die
//   Datenbank nicht: Preise verschiedener Währungen ließen sich nicht ordnen.
//
// Ein Klick auf einen Treffer dieser Kombi-Seite öffnet ihr eigenes Produkt-Pop-up (Brücke
// op "detail", src/page/bundle-bridge.js), dort legt der Nutzer selbst in
// den Warenkorb. Der Pop-up-Blocker wird vorher verständigt (expectOwnPopup). Erscheint kein
// Dialog, öffnet die Leiste die Kombi-Seite mit angeheftetem Artikel (productIds) in einem
// neuen Tab — ebenso bei Strg-/Mittelklick und Treffern anderer Kombi-Seiten. „Billiger
// finden“ (nur mit eingeschaltetem Preisvergleich) startet bei Treffern dieser Seite den
// Vergleich im Produkt-Pop-up (compare-run.js, NOCHBILLIGER_KOMBI_COMPARE), sonst öffnet der
// Dienst die Artikelseite mit startendem Vergleich in einem neuen Tab (MESSAGES.OPEN_COMPARE).
//
// Eigene Oberfläche im Shadow DOM, im Seitenkopf statt im App-Root der Seite (Hydration):
// in der leeren Lücke des Kopfs oder, hat der Kopf eine eigene Suche, direkt daneben. Kennt die
// Leiste den Kopf nicht, schwebt sie mittig darunter. Wirft die Seite sie aus dem Kopf hinaus,
// hängt sie sich höchstens dreimal wieder ein und schwebt danach, statt mit der Seite zu ringen.
// Gestaltung: Designvorgaben von Zack billiger, Abschnitt Kombi-Leiste.

(function () {
  const { MESSAGES, BUNDLE_BRIDGE, SHARE_ON } = globalThis.NOCHBILLIGER_SHARED;

  // Eigene Oberfläche (page-watch.js, OWN_UI): Aufräumen und Beobachter lassen sie in Ruhe.
  const HOST_ID = 'nochbilliger-bundle-bar';
  const DEBOUNCE_MS = 600;
  const SIMILAR_MS = 1500; // Pause vor der Vektorsuche (siehe oben)
  const SIMILAR_MIN = 3; // kürzere Texte tragen keine Bedeutung (Vertrag similarTextMin) …
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u; // … außer in dieser Schrift
  const SIMILAR_LIMIT = 20;
  const BRIDGE_WAIT_MS = 2000;
  const DIALOG_WAIT_MS = 1500; // so lange auf das Produkt-Pop-up warten, dann normaler Link
  const DIALOG_POLL_MS = 100;
  const RESULTS_MAX = 60;
  const CURRENCY_POLL_MS = 500; // wartet auf spät gesetztes Währungscookie ohne Kartenänderung
  const CURRENCY_POLL_MAX = 20;
  const PLACE_MS = 300; // Seitenänderungen gebündelt prüfen: die Liste lädt laufend nach
  const MAX_REMOUNTS = 3;
  const SETTLE_MS = 250;
  const DRAW_MS = 400;
  // Plätze im Seitenkopf, ohne Hash-Teil der Klassen; der erste vorhandene gilt.
  const HEADER_SLOTS = [
    // Leere Lücke zwischen Logo und Menü: die Pille füllt sie (pad: Abstand zu beiden Seiten).
    { find: '[class*="pc-header--blank"]', pad: 24 },
    // Eigene Suche der Seite: die Pille steht in derselben Zeile dahinter, die Suche wird schmaler.
    // Reicht die Zeile dafür nicht (schmales Fenster), schwebt die Pille.
    { find: '[class*="pc-header--search--"]', beside: true, pad: 0 },
  ];
  const HEADER = '[class*="pc-header--"]'; // Seitenkopf: schwebend steht die Pille darunter
  const BESIDE_WIDTH = 280; // wie die schwebende Pille
  const BESIDE_GAP = 16;
  const PILL_TOP = 12; // (64 px Kopf - 40 px Pille) / 2
  const FLOAT_GAP = 8; // Abstand der schwebenden Pille zum Seitenkopf
  // Geschlossen oder neben einem Produkt-Pop-up über der klebenden Kategorienleiste
  // (z-index 900), aber unter Dialogen der Seite (ab 1000); offen über allem.
  const LAYER_CLOSED = 950;
  const LAYER_OPEN = 2147482000;
  // Dialog der Seite (Produkt-Pop-up, Anmeldung): die Schublade geht darunter.
  const PAGE_DIALOG = '.comet-v2-modal-wrap, .pdp-mini-wrap';

  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const send = async (message) => { try { return await chrome.runtime.sendMessage(message); } catch { return null; } };
  const quietPage = (loc, rules) => globalThis.NOCHBILLIGER_POPUP.isQuietPage(loc, rules?.quietPaths || []);
  const pageDialog = () => [...document.querySelectorAll(PAGE_DIALOG)].some((el) => el.getClientRects().length);

  // Mit Währungscode als Betrag mit Zeichen; ohne nur die Zahl — die Seite zeigt ihre
  // Währung selbst, geraten wird keine.
  function money(item) {
    try {
      const text = item.currency
        ? new Intl.NumberFormat('de-DE', { style: 'currency', currency: item.currency }).format(item.price)
        : new Intl.NumberFormat('de-DE', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(item.price);
      return item.priceFrom ? `ab ${text}` : text;
    } catch {
      return String(item.price);
    }
  }

  function askBridge(request) {
    // Nicht erratbar: die Seite sieht die Anfrage und soll keine Antwort vorwegnehmen.
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const done = (answer) => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(answer);
      };
      const onMessage = (event) => {
        if (event.source === window && event.data?.type === BUNDLE_BRIDGE.ANSWER && event.data.id === id) done(event.data);
      };
      const timer = setTimeout(() => done(null), BRIDGE_WAIT_MS);
      window.addEventListener('message', onMessage);
      window.postMessage({ type: BUNDLE_BRIDGE.REQUEST, id, ...request }, location.origin);
    });
  }

  const SEARCH_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><circle cx="11" cy="11" r="6.5"/><path d="m16 16 4.5 4.5"/></svg>';

  const css = (THEME) => `
    :host { all: initial; }
    * { box-sizing: border-box; }
    ${THEME.css('.wrap')}
    .wrap {
      position: fixed; top: var(--float-top, ${PILL_TOP}px); left: 50%; transform: translateX(-50%); z-index: var(--layer, ${LAYER_CLOSED});
      width: min(440px, calc(100vw - 32px));
      display: flex; flex-direction: column; align-items: center; gap: 8px;
      font: 400 var(--ca-fs-base)/1.4 var(--ca-font); color: rgb(var(--ca-fg)); -webkit-font-smoothing: antialiased;
    }
    :host(.inline) .wrap { position: relative; top: auto; left: auto; transform: none; width: 100%; align-items: stretch; }
    :host(.docked) .wrap { position: fixed; top: ${PILL_TOP}px; left: var(--dock-left); width: var(--dock-width); }
    :host(.inline) .pill { width: 100%; }
    :host(.inline) .drawer { position: absolute; top: 50px; left: 0; min-width: min(440px, calc(100vw - 32px)); }
    button, input { font: inherit; color: inherit; }
    button { cursor: pointer; }
    :focus-visible { outline: 2px solid rgb(var(--ca-focus)); outline-offset: 2px; }
    .pill { display: flex; align-items: center; gap: 10px; width: min(280px, 100%); height: 40px; padding: 0 6px 0 12px; border-radius: var(--ca-r-pill); background: rgb(var(--ca-bg)); box-shadow: 0 2px 10px rgb(0 0 0 / .14), 0 0 0 1px rgb(var(--ca-edge)); transition: box-shadow .15s; }
    .pill:focus-within { box-shadow: 0 2px 10px rgb(0 0 0 / .14), 0 0 0 2px rgb(var(--ca-accent)); }
    .pill .zmark { flex: none; width: 22px; height: 22px; }
    .pill input { flex: 1; min-width: 0; height: 100%; border: 0; background: none; outline: none; font-size: 15px; }
    .pill input::placeholder { color: rgb(var(--ca-fg-subtle)); }
    .pill input::-webkit-search-cancel-button { display: none; }
    .icon { flex: none; display: grid; place-items: center; width: var(--ca-icon-btn-sm); height: var(--ca-icon-btn-sm); padding: 0; border: 0; border-radius: var(--ca-r-pill); background: none; color: rgb(var(--ca-fg-muted)); transition: background-color .15s, color .15s; }
    .icon:hover { background: rgb(var(--ca-surface-2)); color: rgb(var(--ca-fg)); }
    .drawer { position: relative; width: 100%; max-height: 70vh; display: flex; flex-direction: column; background: rgb(var(--ca-bg)); border-radius: 20px; box-shadow: 0 24px 64px rgb(0 0 0 / .24), 0 0 0 1px rgb(var(--ca-edge)); overflow: hidden; }
    .drawer[hidden] { display: none; }
    .body { overflow-y: auto; padding: 8px; scrollbar-width: thin; scrollbar-color: rgb(var(--ca-scrollbar)) transparent; }
    ul { list-style: none; margin: 0; padding: 0; }
    li { display: flex; gap: 12px; align-items: center; padding: 6px 10px 6px 6px; border-radius: 16px; transition: background-color .15s; }
    li:hover { background: rgb(var(--ca-surface)); }
    li img, li .noimg { flex: none; width: 72px; height: 72px; border-radius: 12px; object-fit: contain; background: #fff; box-shadow: inset 0 0 0 1px rgb(var(--ca-edge)); }
    li a.main { flex: 1; min-width: 0; display: flex; gap: 12px; align-items: center; color: inherit; text-decoration: none; }
    li.sep { display: block; padding: 12px 8px 4px; font-size: 14px; font-weight: 600; color: rgb(var(--ca-fg)); }
    li.sep:hover { background: none; }
    .price { display: block; font-size: 20px; font-weight: 700; line-height: 1.25; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
    .title { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; margin-top: 2px; font-size: 13px; line-height: 1.3; color: rgb(var(--ca-fg-muted)); }
    .compare { flex: none; border: 0; border-radius: var(--ca-r-pill); padding: 8px 14px; background: rgb(var(--ca-surface-2)); font-size: 13.5px; font-weight: 600; line-height: 1.2; white-space: nowrap; transition: background-color .15s, color .15s; }
    .compare:hover { background: rgb(var(--ca-accent)); color: rgb(var(--ca-on-accent)); }
    .ask { display: flex; align-items: center; gap: 12px; margin: 14px 12px; }
    .ask p { flex: 1; margin: 0; font-size: 14px; line-height: 1.35; }
    .ask .why { padding: 0; border: 0; background: none; font-size: 13px; color: rgb(var(--ca-fg-muted)); text-decoration: underline; text-underline-offset: 2px; }
    .ask .on { flex: none; border: 0; border-radius: var(--ca-r-pill); padding: 9px 16px; background: rgb(var(--ca-accent)); color: rgb(var(--ca-accent-fg, 255 255 255)); font-size: 14px; font-weight: 600; white-space: nowrap; }
    .empty { margin: 20px 12px; text-align: center; font-size: 14.5px; color: rgb(var(--ca-fg-muted)); }
    .progress { position: absolute; top: 0; left: 0; right: 0; height: 3px; background: rgb(var(--ca-accent)); animation: pulse 1.2s ease-in-out infinite; }
    @keyframes pulse { 50% { opacity: .3; } }
    @media (prefers-reduced-motion: reduce) { .progress { animation: none; } .icon, .compare, li, .pill { transition: none; } }
  `;

  let teardown = null; // nimmt die laufende Leiste zurück (stop)
  // Abgeholte Brücken-Marke { path, mark }: TAKE_BUNDLE_SEARCH löscht sie im Dienst sofort,
  // deshalb überlebt sie hier einen Neustart der Leiste, bis ein Lauf sie anwendet.
  let carried = null;
  let carryAsk = null;

  function start(ctx) {
    const B = globalThis.NOCHBILLIGER_BUNDLE;
    const THEME = globalThis.NOCHBILLIGER_THEME;
    const timers = new Set();
    const later = (fn, ms) => {
      const id = setTimeout(() => { timers.delete(id); fn(); }, ms);
      timers.add(id);
      return id;
    };
    const cancel = (id) => { clearTimeout(id); timers.delete(id); };

    let pageItems = []; // Karten der offenen Kombi-Seite (fromPageCard)
    let feedItems = []; // nachgeladene Kategorien dieser Seite (Kombi-Feed)
    let feedLoading = false;
    let pageCurrency = null; // Währungscode der Seite, solange eine Karte ihn zeigt
    let listNoted = null; // Pfad, für den die Artikelliste schon vermerkt ist
    let query = '';
    let carriedQuery = ''; // Suchbegriff aus der Brücke der normalen Suche (TAKE_BUNDLE_SEARCH)
    let carriedItems = []; // dort ausgeblendete Kombi-Karten (nur im Speicher dieses Tabs)
    let wantSimilar = false;
    let remembered = []; // Treffer der gemeinsamen Datenbank zu query (fromRecord)
    let asked = new Set(); // zu query schon gefragt: shared:<Währung>, similar:<Währung>
    let currencyWait = null;
    let currencyTries = 0;
    let waiting = 0;
    let open = false;
    let placed = false; // schon einmal eingehängt
    let remounts = 0;
    let pad = 0; // Abstand der Pille zu den Rändern ihres Platzes im Kopf

    const currentPath = () => B.bundlePath(location.href);
    const hasQuery = () => B.queryWords(query).length > 0;
    // Teilen wirkt nur zusammen mit Mitlesen (wie im Dienst).
    // shareNow: Wert aus dem Speicherwechsel selbst; der Einstellungs-Cache des Rahmens kann beim
    // Wechsel noch den alten Stand haben (laufender Abruf nach pageshow).
    let shareNow = null;
    const sharing = () => (shareNow ?? ctx.setting('sharing') === true) && ctx.setting('recording') === true;
    const currency = () => pageCurrency || globalThis.NOCHBILLIGER_FETCH?.context?.()?.currency || null;

    // ---------------------------------------------------------- Oberfläche

    THEME.ensureFonts(document);
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-zack-billiger', 'bundle-bar');
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${css(THEME)}</style><div class="wrap" role="search" aria-label="Kombi-Knaller durchsuchen">
      <form class="pill">${THEME.LOGO}<input type="search" placeholder="Kombi-Knaller durchsuchen" aria-label="Kombi-Knaller durchsuchen" maxlength="80" autocomplete="off">
        <button type="submit" class="icon" aria-label="Suchen">${SEARCH_ICON}</button></form>
      <div class="drawer" hidden></div></div>`;
    const form = shadow.querySelector('form');
    const input = shadow.querySelector('input');
    const drawer = shadow.querySelector('.drawer');
    teardown = () => {
      for (const id of timers) clearTimeout(id);
      timers.clear();
      host.remove();
    };

    const layer = () => (open && !pageDialog() ? LAYER_OPEN : LAYER_CLOSED);
    // Am Host (im Kopf) und an der Pille (schwebend, angedockt); Seiten-CSS kommt an keins heran.
    const setLayer = () => {
      const z = String(layer());
      if (host.classList.contains('inline')) host.style.zIndex = z;
      host.style.setProperty('--layer', z);
    };

    // Neben der Suche der Seite nur, wenn die Zeile dafür reicht: sonst würde die Seite breiter
    // als das Fenster. Zu eng ist es, wenn die Pille dort gestaucht wird; die Suche der Seite
    // hat dann ihre Mindestbreite (searchLeast), und erst mit genug Platz darüber geht es zurück.
    let searchLeast = 0;
    const beside = (search) => host.isConnected && host.previousElementSibling === search;
    const squeezed = () => host.getBoundingClientRect().width < BESIDE_WIDTH - 1;

    function headerSlot() {
      if (remounts > MAX_REMOUNTS) return null;
      for (const slot of HEADER_SLOTS) {
        const el = document.querySelector(slot.find);
        if (!el) continue;
        const fits = !slot.beside || beside(el) || el.getBoundingClientRect().width - searchLeast >= BESIDE_WIDTH + 2 * BESIDE_GAP;
        return fits ? { ...slot, el } : null;
      }
      return null;
    }

    function mountIn(slot) {
      pad = slot.pad;
      if (slot.beside) {
        if (!beside(slot.el)) slot.el.after(host);
      } else if (host.parentElement !== slot.el) slot.el.appendChild(host);
      host.classList.add('inline');
      // Als Inline-Stil: das Seiten-CSS für div schlägt die :host-Regeln.
      host.style.cssText = slot.beside
        ? `display: block; position: relative; flex: 0 1 ${BESIDE_WIDTH}px; min-width: 0; height: 40px; align-self: center; margin: 0 ${BESIDE_GAP}px; padding: 0;`
        : `display: block; position: relative; height: 100%; margin: 0; padding: ${PILL_TOP}px ${pad}px 0;`;
      if (!slot.beside || !squeezed()) return true;
      searchLeast = slot.el.getBoundingClientRect().width;
      return false;
    }

    // Im Seitenkopf; ohne Platz dort schwebt die Leiste mittig unter dem Kopf.
    // Hat die Seite sie hinausgeworfen, zählt das Wiedereinhängen; ein Umzug in den
    // erst später gebauten Seitenkopf zählt nicht.
    function place() {
      if (placed && !host.isConnected) remounts += 1;
      placed = true;
      if (remounts > 2 * MAX_REMOUNTS) { ctx.disable(); return; }
      const slot = headerSlot();
      if (!(slot && mountIn(slot)) && (host.parentElement !== document.documentElement || host.classList.contains('inline'))) {
        host.classList.remove('inline', 'docked');
        host.style.cssText = '';
        document.documentElement.appendChild(host);
      }
      setLayer();
      dock();
      if (open && hasQuery() && currency()) askCatalog(wantSimilar).catch(ctx.fail);
    }

    // Im Kopf: scrollt er weg, bleibt das Feld genau an seiner Stelle oben stehen. Nur das
    // Feld, nicht der ganze Kopf: der Warenkorb rechts bleibt frei.
    // Schwebend: direkt unter dem Kopf, solange er zu sehen ist, sonst oben am Fensterrand.
    function dock() {
      if (!host.classList.contains('inline')) {
        const bottom = document.querySelector(HEADER)?.getBoundingClientRect().bottom || 0;
        host.style.setProperty('--float-top', `${Math.round(bottom > 0 ? bottom + FLOAT_GAP : PILL_TOP)}px`);
        return;
      }
      const box = host.getBoundingClientRect();
      host.classList.toggle('docked', box.top < 0);
      host.style.setProperty('--dock-left', `${Math.round(box.left + pad)}px`);
      host.style.setProperty('--dock-width', `${Math.round(Math.max(0, box.width - 2 * pad))}px`);
    }

    function stopCurrencyWait() {
      if (currencyWait) {
        cancel(currencyWait);
        currencyWait = null;
      }
      currencyTries = 0;
    }

    function waitForCurrency() {
      if (currencyWait || !open || !hasQuery() || !sharing() || currency() || currencyTries >= CURRENCY_POLL_MAX) return;
      currencyWait = later(() => {
        currencyWait = null;
        currencyTries += 1;
        if (!ctx.alive() || !open || !hasQuery() || !sharing()) return;
        if (currency()) askCatalog(wantSimilar).catch(ctx.fail);
        else waitForCurrency();
      }, CURRENCY_POLL_MS);
    }

    function setOpen(value) {
      open = value;
      if (!open) stopCurrencyWait();
      setLayer();
      render();
    }

    // ---------------------------------------------------------- Suchen

    function hits() {
      const code = currency();
      const own = remembered.filter((item) => item.currency === code);
      // Karten aus der normalen Suche behalten ihre Relevanz für genau diesen Suchbegriff
      // (auch bei Synonym-/Übersetzungstiteln); bei einer neuen Suche greift die normale Wortsuche.
      const carried = carriedItems
        .filter((item) => !code || !item.currency || item.currency === code)
        .map((item) => (query === carriedQuery ? { ...item, similar: true } : item));
      // Nachgeladenes in einer anderen Währung als die Seite lässt sich nicht mit ihr ordnen.
      const feed = feedItems.filter((item) => !code || !item.currency || item.currency === code);
      return B.searchItems([...pageItems, ...feed, ...carried, ...own], query, RESULTS_MAX);
    }

    // Treffer der gemeinsamen Datenbank zu query; Antworten zu einem älteren Suchtext fallen
    // weg. Ohne Antwort (aus, gedrosselt, Fehler) bleibt es still bei den Karten der Seite.
    async function askCatalog(similar) {
      if (!sharing()) { stopCurrencyWait(); return; }
      const code = currency();
      if (!code) { waitForCurrency(); return; }
      stopCurrencyWait();
      const text = query;
      const ask = async (source, message) => {
        const key = `${source}:${code}`;
        if (asked.has(key)) return;
        // Seitenwechsel ohne Neuladen (etwa in den Kombi-Warenkorb): vor dem Senden selbst prüfen.
        if (quietPage(location, ctx.rules)) return;
        asked.add(key);
        waiting += 1;
        render();
        const r = await send(message);
        if (!ctx.alive()) return;
        waiting -= 1;
        if (query === text && r?.ok) {
          const items = (r.offers || []).map((o) => B.fromRecord(o, location.origin)).filter(Boolean);
          remembered.push(...(source === 'similar' ? items.map((item) => ({ ...item, similar: true })) : items));
        }
        render();
      };
      const vector = similar && (text.length >= SIMILAR_MIN || CJK.test(text));
      await Promise.all([
        ask('shared', { type: MESSAGES.V2_SHARED_BUNDLES, terms: [text], categoryPath: null, currency: code }),
        vector && ask('similar', { type: MESSAGES.V2_SIMILAR_BUNDLES, q: text, currency: code, limit: SIMILAR_LIMIT }),
      ]);
    }

    // Tippen und Enter; similar: Enter, lange Pause oder Übergabe aus der Brücke.
    function search(text, { similar = false } = {}) {
      if (text !== query) {
        query = text;
        remembered = [];
        asked = new Set();
        wantSimilar = false;
        stopCurrencyWait();
      }
      if (similar) wantSimilar = true;
      if (!hasQuery()) { setOpen(false); return; }
      setOpen(true);
      askCatalog(wantSimilar).catch(ctx.fail);
    }

    // ---------------------------------------------------------- Öffnen

    // Produkt-Pop-up der Seite öffnen; die Schublade geht darunter. Rückgabe: ob es sichtbar
    // aufging — die Brücke meldet nur, dass die Seite den Aufruf angenommen hat.
    async function showDetail(item) {
      globalThis.NOCHBILLIGER_POPUP_BLOCKER?.expectOwnPopup();
      const answer = await askBridge({ op: 'detail', productId: item.id, skuId: item.sku || null });
      if (!ctx.alive() || !answer?.ok) return false;
      for (let waited = 0; !pageDialog(); waited += DIALOG_POLL_MS) {
        if (waited >= DIALOG_WAIT_MS) return false;
        await new Promise((resolve) => later(resolve, DIALOG_POLL_MS));
        if (!ctx.alive()) return false;
      }
      setLayer();
      return true;
    }

    async function openDetail(item) {
      if (!(await showDetail(item)) && ctx.alive()) window.open(item.url, '_blank', 'noopener');
    }

    // Treffer dieser Seite im eigenen Produkt-Pop-up vergleichen, sonst in einem neuen Tab.
    async function compareItem(item) {
      const inPopup = globalThis.NOCHBILLIGER_KOMBI_COMPARE;
      if (item.path === currentPath() && typeof inPopup === 'function') {
        inPopup(item.id);
        if (await showDetail(item)) return;
        inPopup(null);
      }
      if (ctx.alive() && MESSAGES.OPEN_COMPARE) send({ type: MESSAGES.OPEN_COMPARE, ...B.compareRequest(item) });
    }

    function onClick(event) {
      // Nur echte Klicks: die Seite kann Klicks nachahmen, soll aber weder
      // Pop-ups noch den Preisvergleich auslösen.
      if (!event.isTrusted) return;
      const link = event.target.closest('a[data-item]');
      if (link) {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
        const item = hits().find((i) => i.id === link.dataset.item);
        if (!item || item.path !== currentPath()) return;
        event.preventDefault();
        openDetail(item).catch(ctx.fail);
        return;
      }
      const button = event.target.closest('button');
      // „Teilen einschalten“: die Suche startet über den Speicherwechsel (onShare).
      if (button?.dataset.share) { chrome.storage.local.set({ ...SHARE_ON }).catch(ctx.fail); return; }
      // „Was wird geteilt?“: der Dienst öffnet die Willkommensseite (von der Seite aus nicht erreichbar).
      if (button?.dataset.explain) { send({ type: MESSAGES.OPEN_WELCOME }); return; }
      if (button?.dataset.compare) {
        const item = hits().find((i) => i.id === button.dataset.compare);
        if (item) compareItem(item).catch(ctx.fail);
      }
    }

    // ---------------------------------------------------------- Zeichnen

    // Fokus in der Schublade als Selektor, damit er ein neues Zeichnen übersteht.
    function focusKey() {
      const el = shadow.activeElement;
      if (!el || !drawer.contains(el)) return null;
      for (const name of ['compare', 'item']) if (el.dataset[name]) return `[data-${name}="${el.dataset[name]}"]`;
      return null;
    }

    function render() {
      drawer.hidden = !open;
      if (!open) { drawer.innerHTML = ''; return; }
      // Ohne Teilen keine Suche: eine Zeile, ein Knopf. Einschalten sucht sofort.
      if (!sharing()) {
        // Steht die Frage schon, bleibt sie stehen: Neuzeichnen (Feed) nähme Fokus und Klick weg.
        if (drawer.querySelector('.ask')) return;
        drawer.innerHTML = `<div class="body"><div class="ask"><p>Die Suche braucht Teilen: Angebote, die du ansiehst, und dein Suchbegriff gehen an Zack billiger. <button type="button" class="why" data-explain="1">Was wird geteilt?</button></p><button type="button" class="on" data-share="1">Teilen einschalten</button></div></div>`;
        return;
      }
      const scroll = drawer.querySelector('.body')?.scrollTop || 0;
      const focus = focusKey();
      const list = hits();
      const compare = Boolean(MESSAGES.OPEN_COMPARE) && ctx.setting('productButton') !== false;
      const asking = hasQuery() && waiting > 0;
      const firstWeak = list.findIndex((item) => item.weak);
      const rows = list.map((item, i) => `${i === firstWeak && i > 0 ? '<li class="sep">Weniger passend</li>' : ''}<li>
          <a class="main" href="${esc(item.url)}" target="_blank" rel="noopener" data-item="${esc(item.id)}">
            ${item.image ? `<img src="${esc(item.image)}" alt="" loading="lazy">` : '<span class="noimg"></span>'}
            <span><span class="price">${esc(money(item))}</span>
            <span class="title" title="${esc(item.title)}">${esc(item.title)}</span></span></a>
          ${compare ? `<button type="button" class="compare" data-compare="${esc(item.id)}">Billiger finden</button>` : ''}</li>`).join('');
      // Ohne Treffer ehrlich sagen, worin gesucht wurde: nur in dem, was geladen ist.
      const known = pageItems.length + feedItems.length;
      const status = asking ? 'Sucht …'
        : feedLoading ? 'Noch nichts gefunden, lädt weitere Kombi-Knaller …'
          : known ? 'Keine Treffer unter den geladenen Kombi-Knallern' : 'Noch keine Kombi-Knaller gelesen';
      const empty = rows ? '' : `<p class="empty" aria-live="polite">${status}</p>`;
      drawer.innerHTML = `${asking ? '<div class="progress"></div>' : ''}
        <div class="body">${rows ? `<ul>${rows}</ul>` : empty}</div>`;
      const body = drawer.querySelector('.body');
      if (body) body.scrollTop = scroll;
      if (focus) drawer.querySelector(focus)?.focus();
    }

    // ---------------------------------------------------------- Karten der Seite

    // Nur wenn Karten gelesen wurden: eine Seite ohne Liste nicht als Abkürzung abwerten,
    // nur weil readAlong noch nicht durch ist.
    const noteList = ctx.guard(async (path) => {
      const stored = (await chrome.storage.local.get(B.SHORTCUTS_KEY))[B.SHORTCUTS_KEY];
      if (!ctx.alive()) return;
      const next = B.markList(stored, path, true, Date.now());
      if (next) await chrome.storage.local.set({ [B.SHORTCUTS_KEY]: next });
    });

    const onCards = ctx.guard(({ path, cards }) => {
      pageItems = path ? cards.map((card) => B.fromPageCard(card, location.origin, path)).filter(Boolean) : [];
      pageCurrency = pageItems.find((item) => item.currency)?.currency || null;
      if (path && pageItems.length && listNoted !== path) { listNoted = path; noteList(path); }
      // Kam die Währung erst später (Karte oder Cookie), holt askCatalog fehlende Quellen nach.
      if (open && hasQuery() && currency()) askCatalog(wantSimilar).catch(ctx.fail);
      if (open) render();
    });
    const unsubscribe = globalThis.NOCHBILLIGER_PAGE_OFFERS.subscribe(onCards);
    ctx.signal.addEventListener('abort', unsubscribe);

    // Nachgeladene Kategorien; gebündelt zeichnen, jede Seite neu zu zeichnen ruckelt.
    let drawing = null;
    const onFeed = ctx.guard(({ path, items, loading }) => {
      const own = Boolean(path) && path === currentPath();
      feedItems = own ? items : [];
      feedLoading = own && loading === true;
      if (open && !drawing) drawing = later(() => { drawing = null; render(); }, DRAW_MS);
    });
    // Fehlt der Kombi-Feed (pausiert, aus), sucht die Leiste wie bisher in den Karten der Seite.
    const unsubscribeFeed = globalThis.NOCHBILLIGER_KOMBI_FEED?.subscribe(onFeed);
    if (unsubscribeFeed) ctx.signal.addEventListener('abort', unsubscribeFeed);

    // ---------------------------------------------------------- Ereignisse

    let typing = null;
    let pause = null;
    input.addEventListener('input', () => {
      cancel(typing);
      cancel(pause);
      typing = later(() => search(input.value.trim()), DEBOUNCE_MS);
      // Inzwischen geschlossen (Escape, Klick daneben): nicht wieder öffnen.
      pause = later(() => { if (open) search(input.value.trim(), { similar: true }); }, SIMILAR_MS);
    });
    form.addEventListener('submit', (event) => {
      event.preventDefault();
      cancel(typing);
      cancel(pause);
      search(input.value.trim(), { similar: true });
    });
    input.addEventListener('keydown', (event) => { if (event.key === 'Escape') setOpen(false); });
    input.addEventListener('focus', () => { if (!open && hasQuery()) search(query); });
    drawer.addEventListener('click', onClick);
    // Teilen umgeschaltet (Leiste, Popup, Panel): Frage oder Treffer neu zeichnen, an: gleich suchen.
    const onShare = ctx.guard((changes, area) => {
      if (area !== 'local' || !('sharing' in changes)) return;
      shareNow = changes.sharing.newValue === true;
      // Widerruf: Treffer und Abfragestand der gemeinsamen Datenbank verwerfen.
      if (!sharing()) { remembered = []; asked = new Set(); stopCurrencyWait(); }
      if (!open) return;
      if (sharing() && hasQuery()) search(query, { similar: true }); else render();
    });
    chrome.storage.onChanged.addListener(onShare);
    ctx.signal.addEventListener('abort', () => chrome.storage.onChanged.removeListener?.(onShare));
    const listen = { signal: ctx.signal };
    // Klick daneben schließt; nicht, solange ein Dialog der Seite offen ist (Produkt-Pop-up eines Treffers).
    document.addEventListener('pointerdown', ctx.guard((event) => {
      if (open && !event.composedPath().includes(host) && !pageDialog()) setOpen(false);
    }), { ...listen, capture: true });
    window.addEventListener('resize', ctx.guard(place), listen);
    // Die Seite heftet ihren Kopf erst kurz nach dem Scrollen an: danach noch einmal messen.
    let settled = null;
    window.addEventListener('scroll', ctx.guard(() => {
      dock();
      cancel(settled);
      settled = later(dock, SETTLE_MS);
    }), { ...listen, passive: true });
    // Baut die Seite den Kopf neu oder wirft die Leiste hinaus: wieder einhängen.
    ctx.watch({ delay: PLACE_MS, onChange: place });
    place();

    // Kam dieser Tab aus der Brücke der normalen Suche: Suchbegriff und ausgeblendete Karten übernehmen.
    if (MESSAGES.TAKE_BUNDLE_SEARCH) {
      if (!carried && !carryAsk) {
        const askedPath = currentPath();
        carryAsk = send({ type: MESSAGES.TAKE_BUNDLE_SEARCH }).then((answer) => {
          if (answer?.ok && answer.mark?.query) carried = { path: askedPath, mark: answer.mark };
        }).finally(() => { carryAsk = null; });
      }
      Promise.resolve(carryAsk).then(ctx.guard(() => {
        if (!carried) return;
        const { path, mark } = carried;
        carried = null;
        if (path !== currentPath() || input.value.trim() || query) return;
        carriedQuery = mark.query;
        carriedItems = (Array.isArray(mark.items) ? mark.items : [])
          .map((item) => B.fromBridgeItem(item, location.origin))
          .filter(Boolean);
        input.value = mark.query;
        search(mark.query, { similar: true });
      }));
    }
  }

  globalThis.NOCHBILLIGER_FEATURE.register('bundleBar', {
    setting: 'recording',
    needs: ['NOCHBILLIGER_BUNDLE', 'NOCHBILLIGER_THEME', 'NOCHBILLIGER_PAGE_OFFERS', 'NOCHBILLIGER_POPUP'],
    // Nie im Kombi-Warenkorb oder auf anderen Ruheseiten (isQuietPage).
    routes: (loc, rules) => Boolean(globalThis.NOCHBILLIGER_BUNDLE.bundlePath(loc.href)) && !quietPage(loc, rules),
    start,
    stop() {
      teardown?.();
      teardown = null;
    },
  });
})();
