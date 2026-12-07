// Skript im Seitenkontext (Funktion popupBlocker am Rahmen feature.js): blendet Pop-ups aus,
// die von selbst aufgehen, solange die Einstellung popupBlocker an ist. Erkannt wird nach Merkmalen
// (src/content/popup-detect.js), nicht nach Text. Ausgeblendet
// wird nur per Attribut + CSS; stop() nimmt alles zurück. Nichts wird angeklickt,
// geschlossen oder gelöscht.
//
// Zurückhaltend, weil ein verborgener nötiger Dialog schlimmer ist als Werbung:
// - Was der Nutzer selbst öffnet (Klick, Taste oder Absenden bis 10 s davor, auch
//   in der eigenen Oberfläche), bleibt während dieser Öffnung sichtbar, samt allem,
//   was dazu nachkommt. Kommen nach einer Nutzeraktion in einem ausgeblendeten
//   Behälter Elemente hinzu oder wechselt ein Bild, gehört er ab dann dem Nutzer.
// - Ein Pop-up, das die Erweiterung selbst öffnet (Produkt-Pop-up aus der Kombi-Leiste),
//   kündigt sie vorher an (NOCHBILLIGER_POPUP_BLOCKER.expectOwnPopup); es zählt wie vom
//   Nutzer geöffnet, auch ohne Klick davor.
// - Nie auf Warenkorb-, Kassen-, Konto- und Anmeldeseiten (dazu rules.quietPaths vom
//   Dienst); nie Elemente nach KEEP.
// - Ein kleiner Hinweis „Pop-up ausgeblendet · anzeigen“ ist der Rückweg. Er schrumpft
//   nach einigen Sekunden im sichtbaren Tab zu einem Punkt, bleibt aber, solange etwas
//   ausgeblendet ist.
// - Bleibt die Seite nach dem Ausblenden gesperrt oder taucht dasselbe Pop-up
//   immer wieder auf, wird alles wieder gezeigt und der Blocker ruht bis zum
//   Neuladen.

(function () {
  // Abhängigkeiten liest start (feature.js prüft needs).
  let classifyPopup, isCompanion, isQuietPage, KEEP, WATCH, THEME;
  const { language, message: t, html, integer, pluralKey } = globalThis.NOCHBILLIGER_I18N;
  const MARK = 'data-nochbilliger-popup';
  const UNLOCK = 'data-nochbilliger-unlock';
  const USER_WINDOW_MS = 10000; // so lange nach Klick/Taste/Absenden gilt ein neues Fenster als vom Nutzer gewollt
  const HOVER_WINDOW_MS = 1200; // so kurz nach Mausbewegung kann eine Karte ein Menü sein: stehen lassen
  const HINT_MS = 6000; // so lange steht der Hinweis groß im sichtbaren Tab, danach als Punkt
  const MAX_HIDES = 3; // taucht dasselbe Element öfter wieder auf, kämpft die Seite dagegen: aufgeben
  const MAX_SCAN = 600; // Elemente je Durchlauf, damit die Seite nicht ausgebremst wird; Rest folgt im nächsten
  const MAX_SCAN_INITIAL = 4000;
  const CLICKABLE = 'a[href], button, input, select, textarea, label, summary, img, picture, video, canvas, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [aria-haspopup], [onclick]';
  const PAGE_CONTENT = 'body > *, main, [role="main"]';

  let running = false;
  let ctx = null; // Rahmen dieses Starts
  let guardedScan = null;
  let scanTimer = null;
  let hint = null; // { host, box, text, button, timer }
  let style = null;
  let lastGesture = -Infinity;
  let ownUntil = -Infinity; // bis dann gilt ein neues Fenster als von der Erweiterung geöffnet
  let lastHover = -Infinity;
  let initial = false;
  const pending = new Set(); // Elemente, die neu oder verändert sind: samt Inhalt prüfen
  const touched = new Set(); // Elemente, in denen sich etwas geändert hat: sie und ihre Hüllen prüfen, ohne Inhalt
  const queue = []; // angefangene Durchläufe (TreeWalker) — was das Budget nicht schafft, kommt als Nächstes
  const inserted = new Set(); // seit dem letzten Durchlauf eingefügte Elemente (ohne reinen Textwechsel)
  const swapped = new Set(); // seit dem letzten Durchlauf geänderte Bilder
  const userOpened = new Set(); // Schutz gilt nur für die aktuelle sichtbare Öffnung
  const kept = new Set(); // Pop-ups, die nach KEEP bleiben (brauchen ihre Scrollsperre)
  let wasVisible = new WeakMap();
  let hides = new WeakMap(); // Element → wie oft ausgeblendet
  let sources = new WeakMap(); // Bild in einer ausgeblendeten Hülle → src beim Ausblenden

  const WATCH_OPTIONS = {
    attributes: ['class', 'style', 'hidden', 'open', 'aria-hidden', 'inert', 'role', 'aria-modal', 'src', 'type'],
    delay: 250,
    onChange({ added, parents, changed }) {
      for (const el of added) {
        pending.add(el);
        // Neuer Text meldet sein Element unter added und parents; ein eingefügtes Element
        // steht dagegen unter einem geänderten Elternteil.
        if (!parents.has(el) || parents.has(el.parentElement)) inserted.add(el);
      }
      for (const el of changed) {
        pending.add(el); touched.add(el);
        if (el.tagName === 'IMG') swapped.add(el);
      }
      for (const el of parents) touched.add(el);
      if (!scanTimer) scan();
    },
  };

  // Anklickbar: Bedienelemente, Bilder und alles mit Hand-Mauszeiger (Kacheln und
  // Bewertungsfotos sind oft nur <div>/<img> mit Klick-Skript). Ein Klick ins Leere
  // ist keine Erlaubnis für ein daneben von selbst erscheinendes Werbefenster.
  // composedPath: Klicks in der eigenen Oberfläche (Shadow DOM) zählen immer.
  function isGesture(event) {
    if (!event.isTrusted) return false;
    if (event.type !== 'pointerdown') return true;
    const path = (event.composedPath?.() || [event.target]).filter((n) => n?.nodeType === 1);
    if (path.some((el) => WATCH.isOwnUi(el) || el.matches(CLICKABLE))) return true;
    for (const el of path.slice(0, 4)) {
      if (el === document.body || el === document.documentElement) return false;
      try { if (getComputedStyle(el).cursor === 'pointer') return true; } catch { return false; }
    }
    return false;
  }

  // Frei liegend: absolute ohne positionierten Vorfahren (hängt direkt an der Seite).
  function isDocAbsolute(el, cs) {
    if (cs.position !== 'absolute') return false;
    const parent = el.offsetParent;
    return !parent || parent === document.body || parent === document.documentElement;
  }

  const isKept = (el) => Boolean(el.closest(KEEP) || el.querySelector(KEEP));

  function facts(el, cs = getComputedStyle(el)) {
    const rect = el.getBoundingClientRect();
    let layerZ = parseInt(cs.zIndex, 10) || 0;
    let inOverlay = false;
    for (let parent = el.parentElement; parent && parent !== document.body; parent = parent.parentElement) {
      const layer = getComputedStyle(parent);
      if (layer.position === 'fixed') inOverlay = true;
      if (layer.position === 'fixed' || layer.position === 'absolute') layerZ = Math.max(layerZ, parseInt(layer.zIndex, 10) || 0);
    }
    return {
      tag: el.tagName,
      fixed: cs.position === 'fixed',
      docAbsolute: isDocAbsolute(el, cs),
      visible: cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0.01 && rect.width > 0 && rect.height > 0,
      pointerEvents: cs.pointerEvents,
      z: layerZ, inOverlay,
      x: rect.left, y: rect.top, w: rect.width, h: rect.height,
      vw: document.documentElement.clientWidth, vh: document.documentElement.clientHeight, scrollX, scrollY,
      modalAttr: el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true',
      keep: isKept(el),
      hasLandmark: !!el.querySelector('main, header, nav, footer, [role="main"]'),
      ownUi: WATCH.isOwnUi(el),
    };
  }

  // Ausblenden samt Schließen-Knopf, der direkt am Kasten hängt.
  function hide(el, f, kind) {
    const count = (hides.get(el) || 0) + 1;
    if (count > MAX_HIDES) { pause(); return; }
    hides.set(el, count);
    el.setAttribute(MARK, kind);
    for (const img of el.querySelectorAll('img')) sources.set(img, img.getAttribute('src'));
    for (const sibling of el.parentElement?.children || []) {
      if (sibling === el || sibling.hasAttribute(MARK) || userOpened.has(sibling)) continue;
      if (isCompanion(facts(sibling), { kind, ...f })) sibling.setAttribute(MARK, 'companion');
    }
  }

  // Nicht nochmal messen, was sicher nicht über der Seite schwebt (spart die meiste Zeit).
  const cheapSkip = (cs, el) => cs.position !== 'fixed' && cs.position !== 'absolute' && !el.matches('[role="dialog"], [aria-modal="true"]');

  // Prüft ein Element; true, wenn es (neu oder weiter) ausgeblendet ist.
  function checkOne(el, byUser) {
    if (!running || el.getAttribute(MARK) === 'companion') return false;
    // Erst die eigene Ausblendung zur Messung aufheben, im selben Durchlauf vor dem nächsten Paint.
    const blocked = el.hasAttribute(MARK);
    if (blocked) el.removeAttribute(MARK);
    const cs = getComputedStyle(el);
    if (cheapSkip(cs, el) || el.closest(`[${MARK}]`)) return false;
    for (let parent = el.parentElement; parent; parent = parent.parentElement) if (userOpened.has(parent)) return false;
    const f = facts(el, cs);
    const previouslyVisible = wasVisible.get(el) || false;
    wasVisible.set(el, f.visible);
    if (!f.visible) { userOpened.delete(el); kept.delete(el); return false; }
    const kind = classifyPopup(f);
    if (!kind && f.keep && classifyPopup({ ...f, keep: false })) kept.add(el);
    if (!kind || userOpened.has(el)) return false;
    if (!blocked && !previouslyVisible && byUser) { userOpened.add(el); return false; }
    // Freie Karte kann ein Menü unter der Maus sein oder gerade bedient werden.
    if (kind === 'card' && (el.matches(':hover') || performance.now() - lastHover < HOVER_WINDOW_MS
      || (el.contains(document.activeElement) && document.activeElement !== document.body))) return false;
    if (blocked) el.setAttribute(MARK, kind);
    else hide(el, f, kind);
    return !blocked && running;
  }

  function scan() {
    clearTimeout(scanTimer);
    scanTimer = null;
    if (!running) return;
    if (isQuietPage(location, ctx.rules.quietPaths)) { reset(); return; }
    // Vom Nutzer: kurz nach seiner Aktion, oder solange ein von ihm geöffnetes
    // Fenster offen ist (Abdunkelung und Inhalt kommen oft getrennt und später).
    const byUser = performance.now() - lastGesture < USER_WINDOW_MS || performance.now() < ownUntil || userLayerOpen();
    if (byUser) releaseRefilled();
    inserted.clear(); swapped.clear();
    let budget = initial ? MAX_SCAN_INITIAL : MAX_SCAN;
    initial = false;
    let fresh = false;
    // Hüllen um eine Änderung: ein Pop-up, dessen Inhalt nachlädt oder das eine
    // Klasse bekommt, ist fast immer eine von ihnen. Nur sie selbst messen, nicht
    // ihren ganzen Inhalt (der wäre bei einer Ergebnisliste riesig).
    const shells = new Set();
    for (const el of touched) {
      if (!el.isConnected || WATCH.isOwnUi(el)) continue;
      for (let node = el, depth = 0; node && depth < 6; node = node.parentElement, depth++) {
        if (node === document.body || node === document.documentElement) break;
        if (!pending.has(node)) shells.add(node);
      }
    }
    touched.clear();
    for (const el of shells) fresh = checkOne(el, byUser) || fresh;
    // Zuerst die neuen Wurzeln selbst (ein Pop-up ist fast immer die Wurzel), dann ihr Inneres.
    for (const root of pending) {
      let covered = false;
      for (let parent = root.parentElement; parent; parent = parent.parentElement) {
        if (pending.has(parent)) { covered = true; break; }
      }
      if (covered || !root.isConnected) continue;
      fresh = checkOne(root, byUser) || fresh;
      if (root.firstElementChild) queue.push(document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT));
    }
    pending.clear();
    while (running && queue.length && budget > 0) {
      const node = queue[0].nextNode();
      if (!node) { queue.shift(); continue; }
      fresh = checkOne(node, byUser) || fresh;
      budget--;
    }
    if (!running) return;
    if (!checkPageFree()) { pause(); return; }
    if (fresh) showHint();
    else if (hint && !document.querySelector(`[${MARK}="dialog"], [${MARK}="card"]`)) removeHint();
    if (queue.length) schedule();
  }

  function userLayerOpen() {
    for (const el of userOpened) {
      if (el.isConnected && !el.closest(`[${MARK}]`) && facts(el).visible) return true;
    }
    return false;
  }

  // AliExpress verwendet Fensterbehälter wieder: Kommen nach einer Nutzeraktion Elemente
  // in einen ausgeblendeten Behälter (Bildansicht, Produktvorschau, Rückfrage) oder wechselt
  // dort ein Bild, gehört er jetzt dem Nutzer. Neuer Text in bestehenden Elementen (ein
  // tickender Countdown in der Werbung) zählt nicht.
  function releaseRefilled() {
    const changedImages = [...swapped].filter((img) => sources.has(img) && sources.get(img) !== img.getAttribute('src'));
    for (const el of [...inserted, ...changedImages]) {
      if (!el.isConnected) continue;
      for (let host = el.closest(`[${MARK}]`); host; host = host.parentElement?.closest(`[${MARK}]`)) {
        host.removeAttribute(MARK);
        userOpened.add(host);
        wasVisible.set(host, true);
      }
    }
  }

  // Ist die Seite nach dem Ausblenden frei? Ein Pop-up sperrt oft das Scrollen;
  // das lösen wir. Bleibt der Inhalt gesperrt (inert/aria-hidden am Seiteninhalt,
  // Fokus im Ausgeblendeten, Scrollsperre lässt sich nicht lösen), war das Pop-up
  // nötig oder hält die Seite fest: false.
  function checkPageFree() {
    const html = document.documentElement;
    const hiddenAny = !!document.querySelector(`[${MARK}]:not([${MARK}="card"]):not([${MARK}="companion"])`);
    for (const set of [userOpened, kept]) for (const el of set) if (!el.isConnected || !facts(el).visible) set.delete(el);
    const pageDialog = [...userOpened, ...kept].some((el) => !el.closest(`[${MARK}]`));
    html.removeAttribute(UNLOCK);
    if (!document.querySelector(`[${MARK}]`) || pageDialog) return true;
    if (document.activeElement?.closest?.(`[${MARK}]`)) return false;
    const vh = html.clientHeight;
    for (const el of [html, document.body, ...document.querySelectorAll(PAGE_CONTENT)]) {
      if (!el || el.hasAttribute(MARK) || WATCH.isOwnUi(el)) continue;
      if (!(el.hasAttribute('inert') || el.getAttribute('aria-hidden') === 'true')) continue;
      if (el === html || el === document.body || el.getBoundingClientRect().height >= vh / 2) return false;
    }
    if (!hiddenAny) return true;
    const locked = () => [html, document.body].some((node) => node && getComputedStyle(node).overflowY === 'hidden')
      || getComputedStyle(document.body).position === 'fixed';
    if (!locked()) return true;
    html.setAttribute(UNLOCK, '');
    return !locked();
  }

  // Kleiner Hinweis mit Rückweg. Nach HINT_MS im sichtbaren Tab bleibt nur ein Punkt am
  // Rand (Tooltip, Klick zeigt alles), solange etwas ausgeblendet ist.
  function showHint() {
    const count = Math.max(1, document.querySelectorAll(`[${MARK}="dialog"], [${MARK}="card"]`).length);
    if (!hint) {
      THEME.ensureFonts(document);
      const host = document.createElement('div');
      host.setAttribute('data-zack-billiger', 'popup-hint');
      host.setAttribute('lang', language);
      const shadow = host.attachShadow({ mode: 'open' });
      shadow.innerHTML = `<style>
        :host { all: initial; }
        ${THEME.css('.hint')}
        .hint { position: fixed; left: 50%; bottom: 16px; transform: translateX(-50%); z-index: 2147483000; display: flex; align-items: center; gap: 6px;
          padding: 4px 6px 4px 12px; border-radius: var(--ca-r-pill); background: rgb(var(--ca-bg)); color: rgb(var(--ca-fg-muted));
          box-shadow: var(--ca-shadow-menu), 0 0 0 1px rgb(var(--ca-edge)); font: 400 var(--ca-fs-sm)/1.4 var(--ca-font); }
        button { font: inherit; font-weight: 600; color: rgb(var(--ca-accent-text)); background: none; border: 0; border-radius: var(--ca-r-pill); padding: 2px 8px; cursor: pointer; }
        button:hover { background: rgb(var(--ca-surface-2)); }
        button:focus-visible { outline: 2px solid rgb(var(--ca-focus)); outline-offset: 1px; }
        .hint.mini { left: auto; right: 6px; bottom: 6px; transform: none; padding: 3px; gap: 0; opacity: 0.55; }
        .hint.mini:hover, .hint.mini:focus-within { opacity: 1; }
        .hint.mini .text, .hint.mini .sep { display: none; }
        .hint.mini button { width: 10px; height: 10px; padding: 0; font-size: 0; background: rgb(var(--ca-fg-muted)); }
      </style><div class="hint" role="status"><span class="text"></span><span class="sep">·</span><button type="button" aria-label="${html('popupRestoreLabel')}">${html('popupRestore')}</button></div>`;
      const button = shadow.querySelector('button');
      button.addEventListener('click', pause);
      document.body.appendChild(host);
      hint = { host, box: shadow.querySelector('.hint'), text: shadow.querySelector('.text'), button, timer: null };
    }
    const label = t(pluralKey('popupHidden', count), { n: integer(count) });
    hint.text.textContent = label;
    hint.button.title = t('popupHiddenTip', { status: label });
    hint.box.classList.remove('mini');
    clearTimeout(hint.timer);
    hint.timer = null;
    shrinkLater();
  }

  // Erst im sichtbaren Tab herunterzählen (sonst sähe niemand den großen Hinweis).
  function shrinkLater() {
    if (!hint || hint.timer || hint.box.classList.contains('mini') || document.hidden) return;
    hint.timer = setTimeout(() => { if (hint) { hint.timer = null; hint.box.classList.add('mini'); } }, HINT_MS);
  }

  function removeHint() {
    if (!hint) return;
    clearTimeout(hint.timer);
    hint.host.remove();
    hint = null;
  }

  // Alle Ausblendungen zurück, Blocker läuft weiter (z. B. Wechsel auf die Kasse).
  function reset() {
    queue.length = 0;
    pending.clear(); touched.clear(); inserted.clear(); swapped.clear(); userOpened.clear(); kept.clear();
    for (const el of document.querySelectorAll(`[${MARK}]`)) el.removeAttribute(MARK);
    document.documentElement.removeAttribute(UNLOCK);
    removeHint();
  }

  function schedule() {
    if (scanTimer) return;
    scanTimer = setTimeout(guardedScan, 250);
  }

  function initialScan() {
    if (!document.body) return;
    initial = true;
    pending.add(document.body);
    schedule();
  }

  function start(context) {
    ({ classifyPopup, isCompanion, isQuietPage, KEEP } = globalThis.NOCHBILLIGER_POPUP);
    WATCH = globalThis.NOCHBILLIGER_PAGE_WATCH;
    THEME = globalThis.NOCHBILLIGER_THEME;
    ctx = context;
    guardedScan = ctx.guard(scan);
    running = true;
    style = document.createElement('style');
    style.textContent = `[${MARK}] { display: none !important; }
html[${UNLOCK}], html[${UNLOCK}] > body { overflow-x: auto !important; overflow-y: auto !important; }`;
    (document.head || document.documentElement).appendChild(style);
    const on = (type, fn) => addEventListener(type, fn, { capture: true, signal: ctx.signal });
    for (const type of ['pointerdown', 'keydown', 'submit']) on(type, (event) => { if (isGesture(event)) lastGesture = performance.now(); });
    on('pointerover', (event) => { if (event.isTrusted) lastHover = performance.now(); });
    // Auch fertig animierte Pop-ups prüfen: CSS-Animationen erzeugen nicht zwingend eine DOM-Mutation.
    for (const type of ['animationend', 'transitionend']) on(type, (event) => {
      const el = event.target;
      if (el?.nodeType !== 1 || WATCH.isOwnUi(el)) return;
      pending.add(el);
      touched.add(el);
      schedule();
    });
    on('resize', initialScan);
    document.addEventListener('visibilitychange', shrinkLater, { signal: ctx.signal });
    ctx.watch(WATCH_OPTIONS);
    initialScan();
  }

  // Nimmt alles zurück: Markierungen, Hinweis und Timer (Ereignisse und Beobachter beendet der Rahmen).
  function stop() {
    if (!ctx) return;
    running = false;
    ctx = null;
    clearTimeout(scanTimer);
    scanTimer = null;
    reset();
    style?.remove();
    style = null;
    wasVisible = new WeakMap();
    hides = new WeakMap();
    sources = new WeakMap();
  }

  // „anzeigen“, gesperrte Seite oder Wiederauftauchen: alles zeigen, aus bis zum Neuladen.
  function pause() {
    ctx?.disable();
  }

  // Schon beim Laden da, damit die Ankündigung auch gilt, wenn der Blocker erst danach startet.
  globalThis.NOCHBILLIGER_POPUP_BLOCKER = Object.freeze({
    expectOwnPopup() { ownUntil = performance.now() + USER_WINDOW_MS; },
  });

  globalThis.NOCHBILLIGER_FEATURE.register('popupBlocker', {
    setting: 'popupBlocker',
    needs: ['NOCHBILLIGER_POPUP', 'NOCHBILLIGER_THEME'],
    routes: (loc, rules) => !globalThis.NOCHBILLIGER_POPUP.isQuietPage(loc, rules.quietPaths),
    start,
    stop,
  });
})();
