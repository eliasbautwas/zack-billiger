// Wählt im Warenkorb alle Artikel aus, wenn der Schalter „Warenkorb: alles auswählen“
// (SETTINGS.cartAutoSelect, ohne Schalter, intern aus) an ist. AliExpress behält beim Laden
// höchstens 10 ausgewählte Artikel; der Gesamtpreis gilt dann nur für einen Teil.
//
// Was jemand selbst abwählt, bleibt abgewählt: Eigene Änderungen (change-Ereignis
// mit isTrusted, außer dem des eigenen Klicks) merkt sich das Skript (chrome.storage.local, Schlüssel cartSelection)
// und wählt diese Artikel nach „alle auswählen“ wieder ab; wer alles abwählt, bekommt
// nichts mehr ausgewählt, bis er selbst wieder etwas auswählt.
//
// Die Klicks ändern die Kaufauswahl, deshalb streng: höchstens ein Durchlauf je
// Seitenaufruf; vor jedem Klick Seite, sichtbares Ziel, genau ein Kopfkästchen und
// eine eindeutige Zeile prüfen; nach jedem Klick muss der Zustand stimmen. Sonst, bei
// jedem Fehler und nach einem eigenen Klick: Stopp für die Seite, keine Wiederholung.
// Ausschalten verhindert weitere Klicks; ausgeführte nimmt es nicht zurück.
// Funktion cartSelectAll am Rahmen feature.js; „höchstens ein Durchlauf“ gilt auch über
// Aus- und Einschalten hinweg, bis die Seite neu lädt.

(function () {
  const CART_PATH = /^\/p\/shoppingcart\//i;
  // Kennungen statt Texte, damit es in jeder Sprache greift.
  const HEADER = '.cart-header-checkbox';
  const HEADER_BOX = `${HEADER} input[type="checkbox"]`;
  const GROUP = '.group-container';
  const ROW = '.cart-product';
  const ROW_BOX = '.cart-product-body input[type="checkbox"]';
  const BOX = '.comet-v2-checkbox';
  const STORE_KEY = 'cartSelection';
  const MAX_KEYS = 500;
  // Das Kästchen springt sofort um, verarbeitet ist der Klick erst, wenn der Ladekreis
  // wieder weg ist; ein Klick während des Ladens geht bei AliExpress verloren.
  const LOADING = '.comet-v2-loading';
  const SPINNER_MS = 300; // bis dahin ist der Ladekreis sicher da
  const CLICK_WAIT_MS = 5000; // länger wird nicht gewartet
  const POLL_MS = 200;
  const REMEMBER_MS = 1000; // eigene Änderung: so lange auf die Seite warten, dann merken

  const STOP = new Error('cart-select-all: Stopp');
  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

  let memory = { unselected: new Set(), allOff: false };
  let done = false; // Durchlauf begonnen: in diesem Seitenaufruf keiner mehr
  let touched = false; // selbst ein Kästchen geändert: ab jetzt nichts mehr automatisch
  let ownClick = null; // Kästchen, das das Skript gerade klickt
  let session = null; // läuft: { rememberTimer }; null = aus
  let ctx = null; // Rahmen des laufenden Starts
  const pending = []; // Bereiche eigener Änderungen, deren Ergebnis noch zu merken ist

  const keyOf = (row) => {
    const id = row.querySelector('a[href*="/item/"]')?.getAttribute('href').match(/\/item\/(\d+)/)?.[1];
    const sku = (row.querySelector('.cart-product-sku')?.textContent || '').replace(/\s+/g, ' ').trim();
    return id ? `${id}|${sku}` : null;
  };

  // Artikel = Produktnummer + Variante; nicht lieferbare Artikel haben kein Kästchen.
  function rowsIn(scope) {
    const list = [];
    for (const row of scope.matches?.(ROW) ? [scope] : scope.querySelectorAll(ROW)) {
      const box = row.querySelector(ROW_BOX);
      const key = box && keyOf(row);
      if (key) list.push({ key, box });
    }
    return list;
  }
  const rows = () => rowsIn(document);

  // Alle Artikel geladen, wenn die Zahl im Titel („Warenkorb (31)“) erreicht ist.
  function allLoaded() {
    const count = Number((document.querySelector('.cart-header-title')?.textContent || '').match(/\((\d+)\)/)?.[1]);
    return Number.isInteger(count) && count > 0 && document.querySelectorAll(ROW).length === count;
  }

  function setMemory(unselected, allOff) {
    if (allOff === memory.allOff && unselected.size === memory.unselected.size
      && [...unselected].every((key) => memory.unselected.has(key))) return;
    memory = { unselected, allOff };
    chrome.storage.local.set({ [STORE_KEY]: { unselected: [...unselected].slice(-MAX_KEYS), allOff } }).catch(() => {});
  }

  // ------------------------------------------------------------ Klicken

  // Ziel eines Klicks (null = Kopfkästchen) nur, wenn alles eindeutig ist; sonst Stopp.
  function target(key) {
    if (!CART_PATH.test(location.pathname)) throw STOP;
    const headers = document.querySelectorAll(HEADER_BOX);
    if (headers.length !== 1) throw STOP;
    let box = headers[0];
    if (key !== null) {
      const matches = rows().filter((r) => r.key === key);
      if (matches.length !== 1) throw STOP;
      box = matches[0].box;
    }
    if (box.disabled || !(box.closest(BOX) || box).getClientRects().length) throw STOP;
    return box;
  }

  // Stimmt der Zustand? Beim Kopfkästchen auch jede Zeile.
  function matches(key, want) {
    if (document.querySelector(LOADING) || target(key).checked !== want) return false;
    return key !== null || rows().every(({ box }) => box.checked === want);
  }

  async function step(s, key, want) {
    if (s !== session || touched) throw STOP;
    const box = target(key);
    if (box.checked === want) {
      // Kopfkästchen an, aber nicht jede Zeile: ein Klick wählte alles ab.
      if (key === null && !matches(null, want)) throw STOP;
      return;
    }
    // Chromium löst auch bei box.click() ein vertrauenswürdiges change aus, und zwar noch
    // während des Aufrufs: so lange ist es als eigener Klick gekennzeichnet.
    ownClick = box;
    try { box.click(); } finally { ownClick = null; }
    await sleep(SPINNER_MS);
    const until = Date.now() + CLICK_WAIT_MS;
    for (;;) {
      if (s !== session || touched) throw STOP; // ausgeschaltet oder selbst geklickt
      let ok = false;
      try { ok = matches(key, want); } catch { /* Seite baut gerade um */ }
      if (ok) return;
      if (Date.now() >= until) throw STOP;
      await sleep(POLL_MS);
    }
  }

  // Der eine Durchlauf: „alle auswählen“, dann die gemerkten abwählen. Fehlt ein gemerkter
  // Artikel und ist der Warenkorb nicht vollständig geladen, ließe er sich nicht abwählen:
  // dann alles abwählen und die geladenen Artikel einzeln auswählen.
  async function runOnce(s) {
    done = true;
    try {
      if (memory.allOff) {
        if (rows().some(({ box }) => box.checked)) { await step(s, null, true); await step(s, null, false); }
        return;
      }
      await step(s, null, true);
      const present = new Set(rows().map((r) => r.key));
      if (!allLoaded() && [...memory.unselected].some((key) => !present.has(key))) {
        await step(s, null, false);
        for (const { key } of rows()) if (!memory.unselected.has(key)) await step(s, key, true);
        return;
      }
      if (allLoaded()) setMemory(new Set([...memory.unselected].filter((key) => present.has(key))), false);
      for (const { key } of rows()) if (memory.unselected.has(key)) await step(s, key, false);
    } catch (err) {
      if (err !== STOP) ctx?.fail(err); // Stopp für diese Seite; Unerwartetes zählt beim Rahmen
    }
  }

  // Bereit, wenn genau ein Kopfkästchen und Artikel da sind und nichts lädt.
  function maybeRun() {
    if (!session || done || touched) return;
    if (document.querySelectorAll(HEADER_BOX).length !== 1 || !rows().length || document.querySelector(LOADING)) return;
    runOnce(session);
  }

  // ------------------------------------------------------------ Eigene Änderungen merken

  function remember() {
    if (!pending.length || document.querySelector(LOADING)) return; // nach dem Laden erneut (Beobachter)
    const unselected = new Set(memory.unselected);
    for (const scope of pending.splice(0)) {
      const list = rowsIn(scope);
      for (const { key, box } of list) {
        if (box.checked) unselected.delete(key);
        else unselected.add(key);
      }
      if (scope === document && list.length && list.every(({ box }) => box.checked)) unselected.clear();
    }
    const all = rows();
    setMemory(unselected, all.length > 0 && all.every(({ box }) => !box.checked));
  }

  function onChange(event) {
    const box = event.target;
    if (!event.isTrusted || !session || box === ownClick || box?.type !== 'checkbox' || !box.closest) return;
    const scope = box.closest(ROW) || (box.closest('.group-title-ctn') && box.closest(GROUP)) || (box.closest(HEADER) && document);
    if (!scope) return;
    touched = true; // eigene Klicks gehen vor
    pending.push(scope);
    clearTimeout(session.rememberTimer);
    session.rememberTimer = setTimeout(() => { try { remember(); } catch { /* beim nächsten Umbau */ } }, REMEMBER_MS);
  }

  function onPage() {
    try {
      remember();
      maybeRun();
    } catch (err) {
      done = true; // Fehler: Stopp für diese Seite
      ctx?.fail(err);
    }
  }

  // ------------------------------------------------------------ Start und Stopp

  async function start(context) {
    ctx = context;
    const s = { rememberTimer: null };
    session = s;
    const saved = (await chrome.storage.local.get({ [STORE_KEY]: null }))[STORE_KEY];
    if (s !== session) return;
    if (saved) memory = { unselected: new Set(Array.isArray(saved.unselected) ? saved.unselected : []), allOff: saved.allOff === true };
    document.addEventListener('change', onChange, { capture: true, signal: ctx.signal });
    ctx.watch({ attributes: ['class'], delay: 300, onChange: onPage });
    onPage();
  }

  function stop() {
    const s = session;
    if (!s) return;
    session = null;
    ctx = null;
    clearTimeout(s.rememberTimer);
    pending.length = 0;
  }

  globalThis.NOCHBILLIGER_FEATURE.register('cartSelectAll', {
    setting: 'cartAutoSelect',
    routes: (loc) => CART_PATH.test(loc.pathname),
    start,
    stop,
  });
})();
