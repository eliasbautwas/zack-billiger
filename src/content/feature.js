// Gemeinsamer Rahmen der Seitenskripte: eine Stelle entscheidet, welche Funktion auf dieser
// Seite läuft, und nimmt sie vollständig zurück, wenn sie nicht mehr laufen soll.
//
// Eine Funktion läuft nur, wenn alles stimmt: Hauptschalter (SETTINGS.active), ihre
// Einstellung, Freigabe durch den Suchdienst (featureConfig.features, false = Not-Aus), die
// nötigen globalen Namen (needs) und die Seite (routes). Neu geprüft wird bei jeder Änderung
// davon, bei neuer Adresse ohne Neuladen (gemeinsamer Seitenbeobachter, popstate) und bei
// Rückkehr aus dem Seitencache (pageshow). In history wird nicht eingegriffen.
//
// Jeder Start bekommt ein eigenes Abbruchsignal. stop ist Pflicht und nimmt alles zurück
// (Markierungen, eigene Oberfläche, Timer, Beobachter, Warteschlangen); was nach einem Abruf,
// Speicherzugriff oder einer Brückenantwort weiterarbeitet, prüft vorher ctx.alive() oder läuft
// über ctx.guard — so baut eine verspätete Antwort nach dem Ausschalten nichts mehr ein.
// Drei Fehler einer Funktion in einer Minute schalten sie bis zum Neuladen ab. Ist der
// Erweiterungskontext weg (Erweiterung neu geladen oder entfernt), stoppen alle.
//
// Schnittstelle (globalThis.NOCHBILLIGER_FEATURE):
//   register(name, { setting?, needs?, routes?, start(ctx), stop() })
//     name     Name wie in FEATURES (fetch-contracts.js) für den Not-Aus
//     setting  Schlüssel in SETTINGS; fehlt er, hängt die Funktion nur am Hauptschalter
//     needs    globale Namen, die beim Start da sein müssen (tools/check-manifest.mjs prüft sie
//              gegen die Ladereihenfolge); Abhängigkeiten erst in start lesen
//     routes   (location, rules) → true, wenn die Funktion auf dieser Seite laufen darf
//     start    darf ein Versprechen zurückgeben; ein Fehler darin stoppt die Funktion
//   ctx: { name, signal, alive(), guard(fn), fail(err), disable(), watch(options), setting(key), rules }
//     guard(fn)      Hülle für Beobachter, Timer, Ereignisse und Versprechen: läuft nur, solange
//                    der Start gilt; Fehler (auch abgelehnte Versprechen) zählen
//     fail(err)      Fehler zählen, ohne zu werfen
//     disable()      sofort stoppen, aus bis zum Neuladen (z. B. „anzeigen“, unsicherer Klick)
//     watch(options) Abonnement beim Seitenbeobachter (page-watch.js subscribe), je Funktion
//                    einmal angelegt, onChange geschützt, mit stop abgeschaltet
//     setting(key)   aktueller Wert einer Einstellung
//     rules          geprüfte Erkennungslisten des Suchdienstes (readRules); ergänzen die
//                    eingebauten; ändern sie sich, startet die Funktion neu
//   status() → { <name>: 'running' | 'off' | 'disabled' } (Tests, Konsole)

(function (root) {
  const { SETTINGS, MESSAGES } = root.NOCHBILLIGER_SHARED;
  const FEATURE_KEY = 'featureConfig'; // fetch-remote.js KEYS.FEATURES
  const MAX_FAILURES = 3;
  const FAILURE_WINDOW_MS = 60 * 1000;

  const features = new Map();
  let state = null; // { settings, features, rules } nach dem ersten Lesen
  let reads = 0; // laufende Nummer der Lesungen; nur die neueste gilt
  let readDone = 0; // Nummer der zuletzt übernommenen Lesung
  let lost = false;
  let lastHref = root.location?.href;
  let urlWatch = null;

  const contextLost = () => !root.chrome?.runtime?.id;
  const log = (...args) => root.console?.error?.('[Zack billiger]', ...args);

  function readRemote(raw) {
    const contracts = root.NOCHBILLIGER_FETCH_CONTRACTS;
    if (!contracts) return { features: {}, rules: {} };
    return { features: contracts.readFeatures(raw?.features), rules: contracts.readRules(raw?.rules) };
  }

  // ------------------------------------------------------------ Start und Stopp

  function wanted(rec) {
    if (lost || rec.disabled || !state || state.settings.active === false) return false;
    if (rec.spec.setting && !state.settings[rec.spec.setting]) return false;
    if (state.features[rec.name] === false) return false;
    const missing = (rec.spec.needs || []).filter((name) => !root[name]);
    if (missing.length) {
      if (!rec.warned) root.console?.warn?.(`[Zack billiger] ${rec.name}: fehlt ${missing.join(', ')}`);
      rec.warned = true;
      return false;
    }
    try {
      return !rec.spec.routes || Boolean(rec.spec.routes(root.location, state.rules));
    } catch (err) {
      log(rec.name, err);
      return false;
    }
  }

  function fail(rec, controller, err) {
    log(rec.name, err);
    if (contextLost()) { stopAll(); return; }
    if (rec.running?.controller !== controller) return; // Fehler eines früheren Starts
    const now = Date.now();
    rec.failures = rec.failures.filter((t) => now - t < FAILURE_WINDOW_MS);
    rec.failures.push(now);
    if (rec.failures.length >= MAX_FAILURES) disable(rec);
  }

  function makeContext(rec, controller) {
    const alive = () => !controller.signal.aborted;
    const guard = (fn) => (...args) => {
      if (!alive()) return undefined;
      if (contextLost()) { stopAll(); return undefined; }
      try {
        const result = fn(...args);
        return typeof result?.then === 'function' ? result.catch((err) => fail(rec, controller, err)) : result;
      } catch (err) {
        fail(rec, controller, err);
        return undefined;
      }
    };
    let watchIndex = 0;
    return {
      name: rec.name,
      signal: controller.signal,
      rules: state.rules,
      alive,
      guard,
      fail: (err) => fail(rec, controller, err),
      disable() { if (rec.running?.controller === controller) disable(rec); },
      setting: (key) => state.settings[key],
      watch(options) {
        const i = watchIndex++;
        let entry = rec.watches[i];
        if (!entry) {
          entry = { onChange: null };
          entry.sub = root.NOCHBILLIGER_PAGE_WATCH.subscribe({ ...options, active: false, onChange: (batch) => entry.onChange?.(batch) });
          rec.watches[i] = entry;
        }
        entry.onChange = guard(options.onChange);
        entry.sub.setActive(true);
        return entry.sub;
      },
    };
  }

  function start(rec) {
    const controller = new AbortController();
    rec.running = { controller };
    try {
      const result = rec.spec.start(makeContext(rec, controller));
      if (typeof result?.then === 'function') {
        result.catch((err) => { fail(rec, controller, err); if (rec.running?.controller === controller) stop(rec); });
      }
    } catch (err) {
      fail(rec, controller, err);
      if (rec.running?.controller === controller) stop(rec);
    }
  }

  function stop(rec) {
    const run = rec.running;
    if (!run) return;
    rec.running = null;
    run.controller.abort();
    for (const entry of rec.watches) entry.sub.setActive(false);
    try { rec.spec.stop(); } catch (err) { log(rec.name, err); }
  }

  function disable(rec) {
    rec.disabled = true;
    stop(rec);
  }

  function stopAll() {
    lost = true;
    for (const rec of features.values()) stop(rec);
    urlWatch?.setActive(false);
  }

  function evaluate(rec, restart = false) {
    const want = wanted(rec);
    if (rec.running && (!want || restart)) stop(rec);
    if (want && !rec.running) start(rec);
  }

  function evaluateAll(restart = false) {
    if (!state) return;
    if (contextLost()) { stopAll(); return; }
    lastHref = root.location?.href;
    urlWatch?.setActive(state.settings.active !== false);
    for (const rec of features.values()) evaluate(rec, restart);
  }

  // ------------------------------------------------------------ Einstellungen und Seite

  async function load() {
    const seq = ++reads;
    const stored = await root.chrome.storage.local.get({ ...SETTINGS, [FEATURE_KEY]: null });
    // Überholt: eine neuere Lesung (nach einer Speicheränderung) kennt den aktuelleren Stand.
    if (seq !== reads) return;
    readDone = seq;
    const remote = readRemote(stored[FEATURE_KEY]);
    const rulesChanged = state && JSON.stringify(state.rules) !== JSON.stringify(remote.rules);
    const settings = {};
    for (const key of Object.keys(SETTINGS)) settings[key] = stored[key] ?? SETTINGS[key];
    state = { settings, ...remote };
    evaluateAll(Boolean(rulesChanged));
  }

  function refresh() {
    if (contextLost()) { stopAll(); return; }
    load().catch((err) => { log(err); if (contextLost()) stopAll(); });
  }

  function onStorage(changes, area) {
    if (area !== 'local' || lost) return;
    // Läuft noch eine Lesung (auch die erste), kann ihr Ergebnis älter sein als diese Änderung: neu lesen.
    if (!state || readDone !== reads) {
      if (Object.keys(changes).some((key) => key in SETTINGS || key === FEATURE_KEY)) refresh();
      return;
    }
    let changed = false;
    let rulesChanged = false;
    for (const key of Object.keys(changes)) {
      if (key in SETTINGS) {
        state.settings[key] = changes[key].newValue ?? SETTINGS[key];
        changed = true;
      } else if (key === FEATURE_KEY) {
        const remote = readRemote(changes[key].newValue);
        rulesChanged = JSON.stringify(remote.rules) !== JSON.stringify(state.rules);
        Object.assign(state, remote);
        changed = true;
      }
    }
    if (changed) evaluateAll(rulesChanged);
  }

  function checkUrl() {
    if (contextLost()) { stopAll(); return; }
    if (root.location?.href !== lastHref) evaluateAll();
  }

  function register(name, spec) {
    if (features.has(name)) throw new Error(`Funktion ${name} doppelt angemeldet`);
    if (typeof spec?.start !== 'function' || typeof spec?.stop !== 'function') throw new Error(`Funktion ${name}: start und stop fehlen`);
    const rec = { name, spec, running: null, disabled: false, warned: false, failures: [], watches: [] };
    features.set(name, rec);
    if (state && !lost) evaluate(rec);
  }

  function status() {
    return Object.fromEntries([...features.values()].map((rec) => [rec.name, rec.running ? 'running' : rec.disabled ? 'disabled' : 'off']));
  }

  if (root.chrome?.storage?.local) {
    root.chrome.storage.onChanged.addListener(onStorage);
    // Läuft das Skript in diesem Tab? (Der Dienst lädt sonst einen alten Tab neu.)
    root.chrome.runtime?.onMessage?.addListener((message, _sender, sendResponse) => {
      if (message?.type === MESSAGES.PING) sendResponse({ ok: true });
    });
    // Seitenwechsel ohne Neuladen: Adresse prüfen, sobald die Seite umbaut (gebündelt).
    urlWatch = root.NOCHBILLIGER_PAGE_WATCH?.subscribe?.({ delay: 250, active: false, onChange: checkUrl }) || null;
    root.addEventListener?.('popstate', checkUrl);
    root.addEventListener?.('pageshow', (event) => { if (event.persisted) refresh(); else checkUrl(); });
    root.document?.addEventListener?.('visibilitychange', () => { if (contextLost()) stopAll(); });
    refresh();
  }

  root.NOCHBILLIGER_FEATURE = Object.freeze({ register, status });
})(globalThis);
