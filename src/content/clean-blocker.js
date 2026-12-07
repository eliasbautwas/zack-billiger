// Skript im Seitenkontext (Funktion cleanMode am Rahmen feature.js): blendet Werbung und
// Druck-Elemente aus, solange die Einstellung cleanMode an ist: Werbekarten, Timer, Knappheits- und Dringlichkeitshinweise,
// Münz-Rabatte, Ratenwerbung, Werbe-Aufkleber, 30-Tage-Tiefstpreis, Werbe-Seitenleiste, schwebende
// Werbeflächen, Teilen-Leiste und der Warenkorb-Knopf auf Produktkarten (die Gutschein-Zeile
// und der Aufkleber „Choice“ bleiben). Pop-ups (popupBlocker) und die Warenkorb-Auswahl
// (cartSelectAll) haben eigene Schalter und Skripte.
// Erkannt wird nach Form und ganzem Text eines Elements (clean-detect.js), Bild-Aufkleber
// am Bildnamen, Werbekarten über die gemeinsame Kartengrenze (kombi-filter.js); Werbekennzeichnungen
// und Bildnamen ergänzt der Dienst (rules.adLabels, rules.badgeImages); ein Text,
// der sekündlich herunterzählt, ist immer ein Timer. Ausgeblendet wird nur per Attribut
// + CSS; stop() nimmt alles zurück. Nichts wird angeklickt, geändert oder gelöscht.

(function () {
  // Abhängigkeiten liest start (feature.js prüft needs).
  let clean, filter, WATCH, MARKERS;
  const MARK = 'data-nochbilliger-clean';
  const MAX_CLIMB = 5; // so viele Hüllen um einen Hinweis dürfen mit verschwinden
  // Arbeitsschritte je Durchlauf (Textknoten, Merkmale; Kartengrenzen zählen mehr), damit die
  // Seite nicht ausgebremst wird. Der Rest folgt im nächsten Durchlauf.
  const BUDGET = 1500;
  const BUDGET_INITIAL = 8000;
  const TILE_COST = 20;
  const INTERACTIVE = 'a[href], button, input, select, textarea, [role="button"], [role="tab"], [role="menuitem"]';
  const LANDMARKS = 'header, nav, footer, [role="navigation"], [role="banner"], [role="contentinfo"]';
  // ae_button_type: AliExpress' Kennzeichnung bedienbarer Elemente, auch als <div> (Sortierung „Bestseller“).
  const CONTROL = 'a[href], button, [role="button"], [role="tab"], [role="menuitem"], [role="radio"], [role="option"], [ae_button_type], label';
  const BASE_MARKERS = 'img[alt], [aria-label], [data-ad="true"], [data-sponsored="true"], [class*="countdown" i], [class*="count-down" i], [data-spm="newsidebar"], a[href*="chromewebstore.google.com"], [class*="drogue-poplayer" i], [ae_button_type="detail-sns-shares"]';
  // Warenkorb-Knopf: leeres Element in einem Produktlink, erkannt an seinem Hintergrundbild.
  const CART_CANDIDATES = 'a[href] span:empty, a[href] i:empty';
  const CART_MAX_PX = 64;
  // Werbekennzeichnung, deren Karte noch nachlädt (Bild oder Preis fehlen): so lange und je
  // Durchlauf höchstens so viele neu prüfen, damit sie das Budget nicht aufbrauchen.
  const AD_WAIT_MS = 30000;
  const AD_RETRIES_PER_SCAN = 25;
  const HEADINGS = 'h1, h2, h3, h4, h5, h6';
  const DIALOG = 'dialog, [role="dialog"], [role="alertdialog"], [aria-modal="true"]';

  let running = false;
  let guardedScan = null;
  let scanTimer = null;
  let initial = false;
  let budget = 0;
  let style = null;
  const invalidated = new Set(); // alte Markierungen erst im Scan neu bewerten, ohne Zwischen-Paint
  const pending = new Set(); // Elemente, die neu oder verändert sind
  const queue = []; // angefangene Durchläufe — was das Budget nicht schafft, kommt als Nächstes
  let ticks = new WeakMap(); // Zähltext → letzte Stände { t, text }
  const waitingAds = new Map(); // Werbekennzeichnung ohne fertige Karte → bis wann neu prüfen

  let lastPath = location.pathname;

  const text = (el) => clean.norm(el.textContent);

  function facts(el) {
    let bigMedia = false;
    for (const media of [el, ...el.querySelectorAll('img, video, canvas, picture')]) {
      if (!/^(IMG|VIDEO|CANVAS|PICTURE)$/.test(media.tagName)) continue;
      const rect = media.getBoundingClientRect();
      if (rect.width > 40 || rect.height > 40) { bigMedia = true; break; }
    }
    return {
      tag: el.tagName,
      ownUi: WATCH.isOwnUi(el),
      interactive: el.matches(INTERACTIVE) || !!el.querySelector(INTERACTIVE),
      bigMedia,
      background: /url\(/.test(getComputedStyle(el).backgroundImage),
      landmark: !!el.closest(LANDMARKS),
    };
  }

  const hidden = (el) => el.hasAttribute(MARK) || !!el.closest(`[${MARK}]`);

  // Ein Hinweis steckt oft in Hüllen (Chip, Kasten), die sonst leer stehen blieben:
  // solange die Hülle nichts anderes enthält, geht sie mit.
  function outermost(el, ownText) {
    let top = el;
    for (let i = 0; i < MAX_CLIMB; i++) {
      const parent = top.parentElement;
      if (!parent || text(parent) !== ownText || !clean.mayHide(facts(parent))) break;
      top = parent;
    }
    return top;
  }

  // Beschriftung ("Ends in") und Trennzeichen (";") neben einem Treffer gehören dazu.
  function hideWithNeighbours(el, kind) {
    el.setAttribute(MARK, kind);
    for (const side of ['previousElementSibling', 'nextElementSibling']) {
      const other = el[side];
      if (!other || other.hasAttribute(MARK) || !clean.mayHide(facts(other))) continue;
      const t = text(other);
      if ((kind === 'timer' && side === 'previousElementSibling' && clean.isTimerLabel(t)) || clean.isSeparator(t)) {
        other.setAttribute(MARK, 'companion');
      }
    }
  }

  // Ist der Text der gesamte Inhalt eines Links/Knopfs, ist er Navigation, kein Hinweis.
  // Ausnahme: ein Produkt-Bildlink, auf dem nur ein Aufkleber steht ("Only 2 left").
  function isWholeControl(el, ownText) {
    const control = el.closest(CONTROL);
    if (!control || text(control) !== ownText) return false;
    if (!control.matches('a[href]') || !filter.productKey(control.getAttribute('href'))) return true;
    const inner = [control, ...control.querySelectorAll('*')].slice(0, 40);
    return !inner.some((node) => /url\(/.test(getComputedStyle(node).backgroundImage)
      || (node.tagName === 'IMG' && node.getBoundingClientRect().width > 40));
  }

  function checkAd(el) {
    if (WATCH.isOwnUi(el) || el.closest('h1, h2, h3, [itemprop="name"]')) return false;
    const label = el.getAttribute('aria-label') || el.getAttribute('alt') || text(el);
    if (!filter.isAdLabel(label) && el.getAttribute('data-ad') !== 'true' && el.getAttribute('data-sponsored') !== 'true') return false;
    budget -= TILE_COST;
    const tile = filter.findOfferTile(el);
    if (!tile) {
      // Kennzeichnung niemals allein verstecken. Lädt die Karte noch (Bild, Preis), später erneut.
      if (!waitingAds.has(el)) waitingAds.set(el, performance.now() + AD_WAIT_MS);
      return false;
    }
    waitingAds.delete(el);
    tile.setAttribute(MARK, 'advertisement');
    return true;
  }

  function retryAds() {
    const now = performance.now();
    let left = AD_RETRIES_PER_SCAN;
    for (const [el, until] of [...waitingAds]) {
      if (budget <= 0 || left-- <= 0) return;
      waitingAds.delete(el);
      if (!el.isConnected || hidden(el) || now > until) continue;
      waitingAds.set(el, until); // ans Ende: der Rest kommt im nächsten Durchlauf dran
      checkAd(el);
    }
  }

  // Warenkorb-Knopf auf einer Produktkarte samt seiner leeren, kleinen Hüllen (der Kreis um das Symbol).
  // Erst das Linkziel, dann der teure berechnete Stil.
  function checkCart(el) {
    const link = el.closest('a[href]');
    if (!link || !filter.productKey(link.getAttribute('href')) || hidden(el) || WATCH.isOwnUi(el)) return;
    if (!clean.isCartIcon(getComputedStyle(el).backgroundImage)) return;
    const small = (node) => {
      const rect = node.getBoundingClientRect();
      return rect.width <= CART_MAX_PX && rect.height <= CART_MAX_PX;
    };
    if (!small(el)) return;
    let top = el;
    for (let i = 0; i < 3; i++) {
      const parent = top.parentElement;
      if (!parent || parent === link || parent.childElementCount !== 1 || parent.textContent.trim() || !small(parent)) break;
      top = parent;
    }
    top.setAttribute(MARK, 'cart');
  }

  // Sterne einer Produktkarte: eine Hülle, deren ganzer Text die Bewertung ist und die mindestens
  // drei kleine Sternbilder enthält. Mit ihr gehen die Bewertungszahl „(139)“ dahinter und eine leere
  // Trennlinie vor „402 verkauft“; die Verkaufszahl bleibt.
  function checkStars(el) {
    const own = text(el);
    for (let box = el.parentElement, i = 0; box && i < 2; box = box.parentElement, i++) {
      if (text(box) !== own || WATCH.isOwnUi(box)) return false;
      const stars = [...box.querySelectorAll('img')];
      if (stars.length < 3 || stars.some((img) => { const r = img.getBoundingClientRect(); return r.width > 24 || r.height > 24; })) continue;
      const link = box.closest('a[href]');
      if (!link || link === box || !filter.productKey(link.getAttribute('href'))) return false;
      box.setAttribute(MARK, 'rating');
      const next = box.nextElementSibling;
      if (next && !hidden(next)) {
        const first = next.firstElementChild;
        if (clean.isRatingCount(text(next))) next.setAttribute(MARK, 'companion');
        else if (first && first !== next.lastElementChild && !first.childElementCount && !text(first)) first.setAttribute(MARK, 'companion');
      }
      return true;
    }
    return false;
  }

  function checkText(node) {
    const parent = node.parentElement;
    if (!parent || hidden(parent) || /^(SCRIPT|STYLE|NOSCRIPT|TEXTAREA)$/.test(parent.tagName)) return;
    if (checkAd(parent) || parent.closest(HEADINGS)) return;
    if (clean.isRating(text(parent)) && checkStars(parent)) return;
    // Der Text kann auf mehrere Elemente verteilt sein ("22" ":" "55" ":" "21"): bis zu 3 Ebenen prüfen.
    let el = parent;
    for (let depth = 0; el && depth < 3 && el !== document.body; depth++, el = el.parentElement) {
      const t = text(el);
      if (t.length > 60) return;
      const kind = clean.classifyText(t);
      if (!kind) continue;
      if (!clean.mayHide(facts(el)) || isWholeControl(el, t)) return;
      hideWithNeighbours(outermost(el, t), kind);
      return;
    }
  }

  // Werbe-Seitenleiste: schmal, fest am Fensterrand, nicht höher als das Fenster, ohne
  // Eingabe, Dialog oder Kaufknopf. Enthält Links, deshalb eigener Weg an mayHide vorbei.
  function hidePromoBar(el) {
    if (el.closest(DIALOG)) return;
    const vw = document.documentElement.clientWidth || innerWidth;
    const vh = document.documentElement.clientHeight || innerHeight;
    for (let node = el, i = 0; node && node !== document.body && i < 8; node = node.parentElement, i++) {
      if (getComputedStyle(node).position !== 'fixed') continue;
      const rect = node.getBoundingClientRect();
      const atEdge = rect.left <= 48 || rect.right >= vw - 48;
      if (rect.width > 120 || rect.height > vh * 0.9 || !atEdge || node.closest(LANDMARKS) || WATCH.isOwnUi(node)
        || node.querySelector(`input, select, textarea, form, ${DIALOG}`) || filter.hasBuyButton(node)) return;
      node.setAttribute(MARK, 'promo');
      return;
    }
  }

  // Bild-Aufkleber vor dem Titel, nur klein; eine Hülle, die nur ihn enthält (<span><img></span>), geht mit.
  function hideBadgeImage(img) {
    if (img.getBoundingClientRect().height > 40) return;
    const wrap = img.parentElement;
    const alone = wrap && wrap.tagName === 'SPAN' && wrap.childElementCount === 1 && !text(wrap) && !WATCH.isOwnUi(wrap);
    (alone ? wrap : img).setAttribute(MARK, 'badge');
  }

  function checkMarker(el) {
    if (hidden(el) || checkAd(el)) return;
    if (el.tagName === 'IMG') {
      if (clean.classifyImage(el.getAttribute('src')) && !WATCH.isOwnUi(el)) hideBadgeImage(el);
      return;
    }
    const kind = clean.classifyMarker({ className: el.getAttribute('class'), buttonType: el.getAttribute('ae_button_type'), spm: el.getAttribute('data-spm') })
      || (clean.isCountdownComponent(el.getAttribute('class'), text(el)) ? 'timer' : null);
    if (kind === 'promo' || /chromewebstore\.google\.com/.test(el.getAttribute('href') || '')) { hidePromoBar(el); return; }
    if (!kind || !clean.mayHide(facts(el))) return;
    hideWithNeighbours(outermost(el, text(el)), kind);
  }

  // Ein Timer, dessen Text die Regeln nicht kennen ("14:59", "00:12:34.5"), verrät sich
  // durch Herunterzählen. Der Text kann auf mehrere Elemente verteilt sein: die größte
  // Hülle nehmen, die nur Zähltext enthält.
  function tick(el) {
    if (!el || el === document.body || hidden(el)) return;
    let group = null;
    for (let node = el, i = 0; node && node !== document.body && i < 4; node = node.parentElement, i++) {
      if (node.textContent.length > 120) break; // Inhalt, kein Zähler (und teuer zu lesen)
      if (clean.clockNumbers(text(node))) group = node;
      else if (group) break;
    }
    if (!group) return;
    const samples = ticks.get(group) || [];
    samples.push({ t: performance.now(), text: text(group) });
    if (samples.length > 6) samples.shift();
    ticks.set(group, samples);
    if (!clean.isCountingDown(samples) || !clean.mayHide(facts(group)) || isWholeControl(group, text(group))) return;
    hideWithNeighbours(outermost(group, text(group)), 'timer');
  }

  // Erst die Merkmale eines Teilbaums, dann seine Textknoten; jeder Schritt kostet Budget.
  function* work(root) {
    if (root.matches(MARKERS)) yield () => checkMarker(root);
    for (const el of root.querySelectorAll(MARKERS)) yield () => checkMarker(el);
    if (root.matches(CART_CANDIDATES)) yield () => checkCart(root);
    for (const el of root.querySelectorAll(CART_CANDIDATES)) yield () => checkCart(el);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let node = walker.nextNode(); node; node = walker.nextNode()) {
      if (node.nodeValue.trim()) yield () => checkText(node);
    }
  }

  function scan() {
    scanTimer = null;
    if (!running || clean.shouldSkipPage(location.pathname)) { pending.clear(); queue.length = 0; return; }
    for (const el of invalidated) el.removeAttribute(MARK);
    invalidated.clear();
    budget = initial ? BUDGET_INITIAL : BUDGET;
    initial = false;
    retryAds();
    for (const root of pending) {
      // Neue Teilbaeume nicht fuer jeden ihrer ebenfalls gemeldeten Vorfahren
      // erneut durchlaufen. Das Budget soll tatsaechlich verschiedene Knoten abarbeiten.
      let covered = false;
      for (let parent = root.parentElement; parent; parent = parent.parentElement) {
        if (pending.has(parent)) { covered = true; break; }
      }
      if (covered) continue;
      if (!root.isConnected || hidden(root)) continue;
      queue.push(work(root));
    }
    pending.clear();
    while (queue.length && budget > 0) {
      const step = queue[0].next();
      if (step.done) { queue.shift(); continue; }
      budget--;
      step.value();
    }
    if (queue.length) schedule();
  }

  function showAll() {
    queue.length = 0;
    invalidated.clear();
    waitingAds.clear();
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
  }

  function schedule() {
    if (scanTimer) return;
    scanTimer = setTimeout(guardedScan, 250);
  }

  function initialScan() {
    if (!document.body || clean.shouldSkipPage(location.pathname)) return;
    initial = true;
    pending.add(document.body);
    schedule();
  }

  function routeChanged() {
    if (lastPath === location.pathname) return;
    lastPath = location.pathname;
    showAll();
    pending.clear();
    if (running) initialScan();
  }

  // AliExpress baut die Seite nach dem Laden auf und tauscht Texte aus (z. B. der
  // Bestand nach Wahl einer Variante) — Neues und Geändertes gebündelt prüfen
  // (page-watch.js, ohne eigene Oberfläche). Durchlaufen wird nur Neues und das
  // geänderte Element selbst, nicht der ganze Inhalt der Hülle, in die etwas
  // eingefügt wurde. Kleine Textwechsel laufen außerdem durch die Zähler-Erkennung.
  const WATCH_OPTIONS = {
    attributes: ['class', 'style', 'href', 'src', 'alt', 'aria-label', 'data-ad', 'data-sponsored'],
    characterData: true,
    delay: 250,
    onChange({ added, parents, changed, texts }) {
      if (!running) return;
      routeChanged();
      if (clean.shouldSkipPage(location.pathname)) return;
      for (const el of [...parents, ...changed, ...texts]) {
        // Recycelte Karte bzw. veränderter Hinweis: alte Entscheidung verwerfen.
        const marked = el.closest(`[${MARK}]`);
        if (marked) { invalidated.add(marked); pending.add(marked); }
      }
      for (const el of added) {
        // Wieder eingesetzter Knoten mit alter Markierung (auch von vor dem Ausschalten): neu bewerten.
        if (el.hasAttribute(MARK)) invalidated.add(el);
        for (const old of el.querySelectorAll(`[${MARK}]`)) invalidated.add(old);
        pending.add(el);
      }
      for (const el of changed) pending.add(el);
      for (const el of texts) { pending.add(el); tick(el); }
      for (const el of parents) if (el.childElementCount <= 3) tick(el);
      if (pending.size && !scanTimer) scan();
    },
  };

  function start(ctx) {
    clean = globalThis.NOCHBILLIGER_CLEAN;
    filter = globalThis.NOCHBILLIGER_FILTER;
    WATCH = globalThis.NOCHBILLIGER_PAGE_WATCH;
    clean.useRules(ctx.rules);
    filter.useRules(ctx.rules);
    MARKERS = `${BASE_MARKERS}, ${clean.badgeImageSelector()}`;
    guardedScan = ctx.guard(scan);
    running = true;
    lastPath = location.pathname;
    style = document.createElement('style');
    style.textContent = `[${MARK}] { display: none !important; }`;
    (document.head || document.documentElement).appendChild(style);
    for (const type of ['popstate', 'hashchange']) addEventListener(type, ctx.guard(routeChanged), { signal: ctx.signal });
    ctx.watch(WATCH_OPTIONS);
    initialScan();
  }

  // Nimmt alles zurück: Markierungen, Timer und Warteschlangen (Ereignisse und Beobachter beendet der Rahmen).
  function stop() {
    if (!running) return;
    running = false;
    clearTimeout(scanTimer);
    scanTimer = null;
    pending.clear();
    showAll();
    ticks = new WeakMap();
    style?.remove();
    style = null;
  }

  globalThis.NOCHBILLIGER_FEATURE.register('cleanMode', {
    setting: 'cleanMode',
    needs: ['NOCHBILLIGER_CLEAN', 'NOCHBILLIGER_FILTER'],
    start,
    stop,
  });
})();
