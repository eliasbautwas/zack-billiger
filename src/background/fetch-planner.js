// Abrufplaner im Dienst (Bauvertrag der Browser-Suche, Abschnitt 6): die einzige
// Stelle, die einen Abruf bei AliExpress freigibt. Die Entscheidungen trifft die
// reine Logik (NOCHBILLIGER_FETCH_PLAN: initialState, reduce, nextWakeAt, view);
// hier liegen nur Ablauf, Speicherung und Versand:
//
// - Eine Warteschlange (Promise-Kette) für alle Ereignisse: Zustand aus
//   chrome.storage.local.fetchPlanState laden → wirksame Konfiguration →
//   reduce → Zustand speichern → erst danach Befehle ausführen. Scheitert das
//   Speichern, wird nichts verschickt. Nie zwei Stände gegeneinander.
// - Der Dienst darf jederzeit enden: nichts Wichtiges liegt nur im Speicher
//   des Dienstes. Beim Laden einmal boot; Panels melden sich mit hello neu.
// - Speicher zuerst: submit (und Anfragen in hello) fragen vorher den
//   Kandidaten- bzw. Preis-Speicher; ein Treffer geht sofort als deliver
//   cached: true hinaus, ohne Planer-Ereignis und ohne Budget. Eine Anfrage mit
//   fresh: true (Browsersuche des Preisvergleichs) fragt den Speicher nicht.
// - Wecker: nextWakeAt → setTimeout unter 30 s, sonst chrome.alarms.
//
// Port-Nachrichten (FETCH_PORT_MESSAGES) werden zu Ereignissen des Vertrags;
// panelId aus hello, tabId und documentId aus port.sender.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_FETCH_PLANNER). createFetchPlanner
// bekommt alles von außen (Tests); startFetchPlanner baut es im Dienst aus den
// per importScripts geladenen Teilen.

(function (root) {
  const KEYS = Object.freeze({
    STATE: 'fetchPlanState',
    DIAG: 'fetchDiag',
    OVERRIDE: 'FETCH_PARAMS_OVERRIDE',
  });
  const DIAG_MAX = 1000; // gut zwei Tage beim Tagesbudget von 400 Abrufen
  const WAKE_ALARM = 'fetch-planner-wake';
  const SHORT_WAKE_MS = 30 * 1000; // darunter setTimeout (Dienst lebt nach einem Ereignis rund 30 s)
  const MIN_WAKE_MS = 100; // nie schneller als so wecken, auch wenn nextWakeAt schon vorbei ist
  const PRUNE_EVERY_MS = 60 * 60 * 1000;
  const HELLO_MAX_REQUESTS = 200;
  const PANEL_ID = /^[\w.:-]{1,128}$/;
  const PAGE_VERSION = /^[\w.:-]{1,128}$/;

  const loadShared = () => root.NOCHBILLIGER_SHARED
    || (typeof module === 'object' && typeof require === 'function' ? require('../shared/messages.js') : null);

  const validSubId = (v) => (typeof v === 'string' && v.length > 0 && v.length <= 128) || (Number.isInteger(v) && v >= 0);

  function createFetchPlanner({
    chrome, plan, contracts, shared = loadShared(), storeDb, remote,
    now = Date.now, random = Math.random, setTimer = setTimeout, clearTimer = clearTimeout,
    diagnose = false, diagLog = null, keepDiag = true, log = (...a) => console.error(...a),
  } = {}) {
    for (const [name, value] of Object.entries({ chrome, plan, contracts, shared, storeDb, remote })) {
      if (!value) throw new TypeError(`createFetchPlanner braucht ${name}`);
    }
    const { FETCH_PORT, FETCH_PORT_MESSAGES: PM } = shared;
    const ports = new Map(); // panelId -> port
    const portInfo = new WeakMap(); // port -> { panelId, tabId, documentId, visible }
    const side = new Set(); // Nebenaufgaben (Netz, Aufräumen), nur für idle()
    let queue = Promise.resolve();
    let wakeTimer = null;
    let alarmAt = null;
    let prunedAt = 0;
    let started = false;

    const isDiagnose = () => (typeof diagnose === 'function' ? !!diagnose() : !!diagnose);
    const get = (keys) => chrome.storage.local.get(keys);
    const set = (values) => chrome.storage.local.set(values);

    function track(promise) {
      if (!promise || typeof promise.then !== 'function') return;
      const p = Promise.resolve(promise)
        .catch((err) => log('[Zack billiger] Abrufplaner (Nebenaufgabe):', err))
        .finally(() => side.delete(p));
      side.add(p);
    }

    /** fn in die eine Warteschlange; Rückgabe: ihr Ergebnis. */
    function enqueue(fn) {
      const run = queue.then(fn);
      queue = run.catch((err) => log('[Zack billiger] Abrufplaner:', err));
      return run;
    }

    function fire(event) {
      enqueue(() => step(event)).catch(() => {});
    }

    // ------------------------------------------------------------ Zustand und Konfiguration

    async function loadEnv() {
      const stored = await get([KEYS.STATE, KEYS.OVERRIDE]);
      let state = stored[KEYS.STATE];
      if (!state || typeof state !== 'object' || state.v !== contracts.STATE_VERSION) state = plan.initialState();
      const inputs = await remote.inputs();
      const t = now();
      const configFor = (s, at) => contracts.effectiveConfig({
        pi: inputs.pi,
        overrides: stored[KEYS.OVERRIDE],
        stopLatched: inputs.stopLatched,
        offLatched: s?.offLatched || {},
        bucket: inputs.bucket,
        now: at,
      });
      return { state, env: { now: t, config: configFor(state, t), random }, configFor };
    }

    function begin(env) {
      track(remote.onEvent(env.now));
      if (env.now - prunedAt >= PRUNE_EVERY_MS) {
        prunedAt = env.now;
        track(storeDb.prune(env.now, env.config.params));
      }
    }

    /**
     * Ein Ereignis: (geladen) → reduce → speichern → hooks.afterSave → Befehle → Wecker.
     * hooks.loaded: schon geladener Stand (innerhalb derselben Aufgabe der Warteschlange).
     * hooks.before(state): sieht den Stand vor reduce.
     */
    async function step(event, hooks = {}) {
      const loaded = hooks.loaded || await loadEnv();
      const { state, configFor } = loaded;
      const env = { ...loaded.env, now: now() };
      if (!hooks.loaded) begin(env);
      hooks.before?.(state);
      const out = plan.reduce(state, event, env);
      const next = out?.state;
      if (!next || typeof next !== 'object') throw new Error(`reduce ohne Zustand (${event?.type})`);
      const commands = Array.isArray(out.commands) ? out.commands : [];
      // Speichern vor Senden: ohne gespeicherten Stand geht kein Befehl hinaus.
      await set({ [KEYS.STATE]: next });
      const envAfter = { ...env, config: configFor(next, env.now) };
      if (hooks.afterSave) hooks.afterSave(next, envAfter);
      await execute(commands, next, envAfter);
      track(remote.schedule({ active: Object.keys(next.jobs || {}).length > 0, params: envAfter.config.params }));
      wake(next, envAfter);
      return { state: next, env: envAfter };
    }

    // ------------------------------------------------------------ Befehle

    function post(panelId, message) {
      const port = ports.get(panelId);
      if (!port) return false;
      try {
        port.postMessage(message);
        return true;
      } catch {
        return false; // Port schon zu; das Panel meldet sich mit hello neu
      }
    }

    function sendViews(targets, state, env, sent) {
      const ids = targets == null ? [...ports.keys()] : [targets];
      for (const id of ids) {
        if (sent.has(id) || !ports.has(id)) continue;
        sent.add(id);
        let view;
        try {
          view = plan.view(state, env, id);
        } catch (err) {
          log('[Zack billiger] view:', err);
          continue;
        }
        const { panelTickMs, maxResponseBytes } = env.config.params;
        post(id, { type: PM.VIEW, view, epoch: state.epoch, params: { panelTickMs, maxResponseBytes } });
      }
    }

    async function storeWrite(cmd) {
      if (cmd.store === 'candidates') return storeDb.putCandidate(cmd.job, cmd.outcome, cmd.items, cmd.transport, cmd.at);
      if (cmd.store === 'prices') return storeDb.putPrice(cmd.job, cmd.items, cmd.at);
      return false;
    }

    // Lokales Abrufprotokoll (Ring, auch ohne Teilen, für die Planer-Abnahme). Die Laufkennung des
    // Preisvergleichs beginnt mit der Artikelnummer; die bleibt hier weg.
    const withoutItem = (entry) => (Array.isArray(entry?.runIds)
      ? { ...entry, runIds: entry.runIds.map((id) => String(id).replace(/^\d{6,}-(?=\d{10,}-)/, '')) } : entry);

    async function appendDiag(entries) {
      if (!keepDiag) return;
      const list = (await get([KEYS.DIAG]))[KEYS.DIAG];
      // Auch ältere Einträge (vor dieser Bereinigung geschrieben) verlieren die Artikelnummer.
      const ring = (Array.isArray(list) ? list : []).concat(entries).map(withoutItem);
      await set({ [KEYS.DIAG]: ring.slice(-DIAG_MAX) });
      if (isDiagnose() && typeof diagLog === 'function') {
        for (const entry of entries) {
          try { diagLog('fetch:attempt', entry); } catch { /* Protokoll ist Beiwerk */ }
        }
      }
    }

    async function execute(commands, state, env) {
      const diags = [];
      const viewed = new Set();
      for (const cmd of commands) {
        try {
          switch (cmd?.type) {
            case 'grant':
              post(cmd.panelId, { type: PM.GRANT, attempt: cmd.attempt });
              break;
            case 'deliver': {
              const { type, panelId, ...rest } = cmd;
              post(panelId, { ...rest, type: PM.DELIVER });
              break;
            }
            case 'view':
              sendViews(cmd.panelId ?? null, state, env, viewed);
              break;
            case 'store':
              await storeWrite(cmd);
              break;
            case 'diag':
              if (keepDiag && cmd.entry && typeof cmd.entry === 'object') diags.push(cmd.entry);
              break;
            case 'count':
              await remote.count(cmd.transport, cmd.outcome, env.config.configVersion, env.config.trial === true);
              break;
            case 'alarm':
              track(remote.sendAlarm({ kind: cmd.kind, transport: cmd.transport }));
              break;
            default:
              log('[Zack billiger] Abrufplaner: unbekannter Befehl', cmd?.type);
          }
        } catch (err) {
          log(`[Zack billiger] Befehl ${cmd?.type}:`, err);
        }
      }
      if (diags.length) {
        try { await appendDiag(diags); } catch (err) { log('[Zack billiger] fetchDiag:', err); }
      }
    }

    // ------------------------------------------------------------ Wecker

    function wake(state, env) {
      let at;
      try {
        at = plan.nextWakeAt(state, env);
      } catch (err) {
        log('[Zack billiger] nextWakeAt:', err);
        return;
      }
      if (wakeTimer) {
        clearTimer(wakeTimer);
        wakeTimer = null;
      }
      if (at == null || !Number.isFinite(at)) return;
      const delay = at - env.now;
      if (delay < SHORT_WAKE_MS) {
        wakeTimer = setTimer(() => {
          wakeTimer = null;
          fire({ type: 'tick' });
        }, Math.max(MIN_WAKE_MS, delay));
      } else if (chrome.alarms?.create && alarmAt !== at) {
        alarmAt = at;
        Promise.resolve(chrome.alarms.create(WAKE_ALARM, { when: at })).catch((err) => log('[Zack billiger] Alarm:', err));
      }
    }

    // ------------------------------------------------------------ Speicher zuerst

    function subscribed(state, panelId, subId) {
      return Object.values(state.jobs || {}).some((job) => (job.subscribers || []).some((s) => s.panelId === panelId && s.subId === subId));
    }

    async function cacheLookup(job, env) {
      try {
        const p = env.config.params;
        if (job.kind === 'search') {
          const entry = await storeDb.getCandidate(job, env.now, p);
          if (entry) return { outcome: entry.outcome, items: { raw: entry.raw || [], cards: entry.cards || [] }, transport: entry.transport || undefined, at: entry.at };
        } else if (job.kind === 'detail') {
          const found = await storeDb.getPrice(job, env.now, p);
          if (found?.fresh) {
            const e = found.entry;
            return { outcome: 'ok', items: { status: e.status, profile: e.profile, details: e.details }, at: e.at, fresh: true };
          }
        }
      } catch (err) {
        log('[Zack billiger] Speicher:', err); // Speicher kaputt: dann eben abrufen
      }
      return null;
    }

    // Treffer aus dem Speicher: accepted cached + deliver, dazu ein Diagnose-Eintrag (end: "cached").
    async function serveCached(panelId, subId, job, hit, env, runId = '') {
      post(panelId, { type: PM.ACCEPTED, subId, status: 'cached' });
      const deliver = { type: PM.DELIVER, subId, outcome: hit.outcome, items: hit.items, cached: true, waitedMs: 0, at: hit.at };
      if (hit.transport) deliver.transport = hit.transport;
      if (hit.fresh) deliver.fresh = true;
      post(panelId, deliver);
      try {
        await appendDiag([{
          attemptId: null, panelId, runIds: runId ? [String(runId)] : [], kind: job.kind, priority: job.priority, submittedAt: env.now, grantedAt: null, startedAt: null,
          endedAt: env.now, waitReason: null, transport: hit.transport || null, outcome: hit.outcome, end: 'cached',
          configVersion: env.config.configVersion, ms: 0, bytes: 0,
        }]);
      } catch (err) {
        log('[Zack billiger] fetchDiag:', err);
      }
    }

    async function handleSubmit(meta, request) {
      const panelId = meta.panelId;
      const subId = request?.subId;
      const read = contracts.readJobRequest(request);
      if (read.error || !validSubId(subId)) {
        post(panelId, { type: PM.ACCEPTED, subId: validSubId(subId) ? subId : null, status: 'rejected', error: read.error || 'subId' });
        return;
      }
      const loaded = await loadEnv();
      begin(loaded.env);
      track(remote.noteContext(read.job.context));
      track(remote.maybeFetch(loaded.env.config.params));
      if (request.fresh !== true && !subscribed(loaded.state, panelId, subId)) {
        const hit = await cacheLookup(read.job, loaded.env);
        if (hit) {
          await serveCached(panelId, subId, read.job, hit, loaded.env, request?.runId);
          return;
        }
      }
      const key = contracts.jobKey(read.job);
      let status = 'queued';
      await step({ type: 'submit', panelId, tabId: meta.tabId, documentId: meta.documentId, visible: meta.visible, request }, {
        loaded,
        before: (state) => { if (Object.values(state.jobs || {}).some((job) => job.key === key)) status = 'joined'; },
        afterSave: () => post(panelId, { type: PM.ACCEPTED, subId, status }),
      });
    }

    async function handleHello(meta, message) {
      const panelId = meta.panelId;
      const loaded = await loadEnv();
      begin(loaded.env);
      const requests = Array.isArray(message.requests) ? message.requests.slice(0, HELLO_MAX_REQUESTS) : [];
      const keep = [];
      for (const request of requests) {
        const subId = request?.subId;
        const read = contracts.readJobRequest(request);
        if (read.error || !validSubId(subId)) {
          post(panelId, { type: PM.ACCEPTED, subId: validSubId(subId) ? subId : null, status: 'rejected', error: read.error || 'subId' });
          continue;
        }
        // Schon Mitleser eines Auftrags: der Planer kennt die Anfrage, kein zweites Ergebnis.
        if (request.fresh !== true && !subscribed(loaded.state, panelId, subId)) {
          const hit = await cacheLookup(read.job, loaded.env);
          if (hit) {
            await serveCached(panelId, subId, read.job, hit, loaded.env, request?.runId);
            continue;
          }
        }
        keep.push(request);
      }
      const attempts = Array.isArray(message.attempts) ? message.attempts.filter((a) => a && typeof a === 'object') : [];
      await step({
        type: 'hello', panelId, tabId: meta.tabId, documentId: meta.documentId, visible: meta.visible, requests: keep, attempts,
      }, { loaded });
    }

    // ------------------------------------------------------------ Ports

    function bind(port, meta, panelId) {
      meta.panelId = panelId;
      ports.set(panelId, port); // Wiederverbindung ersetzt den alten Port
    }

    function onPortMessage(port, message) {
      if (!message || typeof message !== 'object') return;
      const meta = portInfo.get(port);
      if (!meta) return;
      if (message.type === PM.HELLO) {
        if (!PANEL_ID.test(String(message.panelId ?? ''))) return;
        bind(port, meta, String(message.panelId));
        meta.visible = message.visible === true;
        enqueue(() => handleHello(meta, message)).catch(() => {});
        return;
      }
      // Ohne hello nur, wenn die Nachricht selbst eine panelId nennt.
      if (!meta.panelId) {
        if (!PANEL_ID.test(String(message.panelId ?? ''))) return;
        bind(port, meta, String(message.panelId));
      }
      const panelId = meta.panelId;
      switch (message.type) {
        case PM.SUBMIT:
          enqueue(() => handleSubmit(meta, message.request)).catch(() => {});
          break;
        case PM.CANCEL:
          fire({ type: 'cancel', panelId, subId: message.subId });
          break;
        case PM.STARTED:
          fire({ type: 'started', panelId, attemptId: message.attemptId });
          break;
        case PM.NOT_STARTED:
          fire({ type: 'not_started', panelId, attemptId: message.attemptId, reason: message.reason });
          break;
        case PM.RESULT: {
          const event = {
            type: 'result', panelId, attemptId: message.attemptId, outcome: message.outcome, items: message.items,
            ms: message.ms, bytes: message.bytes, evidence: message.evidence,
          };
          if (PAGE_VERSION.test(String(message.pageVersion ?? ''))) event.pageVersion = message.pageVersion;
          fire(event);
          break;
        }
        case PM.TICK:
          fire({ type: 'tick' });
          break;
        case PM.VISIBILITY:
          meta.visible = message.visible === true;
          fire({ type: 'visibility', panelId, visible: meta.visible });
          break;
        case PM.VISIBLE_CHALLENGE:
          fire({ type: 'visible_challenge', panelId });
          break;
        default:
          break;
      }
    }

    function onConnect(port) {
      if (port?.name !== FETCH_PORT) return;
      const sender = port.sender || {};
      // Nur Dokumente in einem Tab können Aufträge ausführen.
      if (sender.tab?.id == null) {
        try { port.disconnect(); } catch { /* schon zu */ }
        return;
      }
      const meta = { panelId: null, tabId: sender.tab.id, documentId: sender.documentId ?? null, visible: false };
      portInfo.set(port, meta);
      port.onMessage.addListener((message) => onPortMessage(port, message));
      port.onDisconnect.addListener(() => {
        void chrome.runtime?.lastError; // Abbruch ist normal, kein Fehler im Protokoll
        if (meta.panelId && ports.get(meta.panelId) === port) {
          ports.delete(meta.panelId);
          fire({ type: 'disconnect', panelId: meta.panelId });
        }
      });
    }

    // ------------------------------------------------------------ Nachrichten aus handleMessage

    /**
     * MESSAGES.FETCH_USER_PAGE: { host, pageVersion?, search?: { request, items, outcome? } }.
     * Suchseite in den Kandidaten-Speicher (ok/empty; search schickt der Dienst
     * nur mit dem Schalter „Mitlesen“ weiter), dann Ereignis user_page.
     * Antwort { ok, stored }.
     */
    function userPage(message) {
      const host = String(message?.host ?? '').toLowerCase();
      if (!contracts.readContext({ host })) return Promise.resolve({ ok: false, error: 'host' });
      const pageVersion = PAGE_VERSION.test(String(message?.pageVersion ?? '')) ? String(message.pageVersion) : undefined;
      return enqueue(async () => {
        let stored = false;
        const search = message?.search;
        if (search && typeof search === 'object') {
          const read = contracts.readJobRequest(search.request);
          const cards = search.items?.cards;
          const outcome = search.outcome ?? (Array.isArray(cards) ? (cards.length ? 'ok' : 'empty') : null);
          if (!read.error && read.job.kind === 'search' && (outcome === 'ok' || outcome === 'empty')) {
            try {
              stored = await storeDb.putCandidate(read.job, outcome, search.items, 'user_page', now());
            } catch (err) {
              log('[Zack billiger] Speicher:', err);
            }
          }
        }
        const event = { type: 'user_page', host };
        if (pageVersion) event.pageVersion = pageVersion;
        await step(event);
        return { ok: true, stored: !!stored };
      });
    }

    /** MESSAGES.FETCH_RUN_END: { failed } — Ende eines Suchlaufs für die Stundenzählung. Antwort { ok }. */
    async function runEnd(message) {
      const failed = message?.failed ?? null;
      return { ok: await remote.countRun(failed) };
    }

    /** MESSAGES.FETCH_DIAG_EXPORT → { ok, entries, state: PanelView }. */
    function diagExport() {
      if (!keepDiag) return Promise.resolve({ ok: true, entries: [] });
      return enqueue(async () => {
        const { state, env } = await loadEnv();
        const entries = (await get([KEYS.DIAG]))[KEYS.DIAG];
        return { ok: true, entries: Array.isArray(entries) ? entries.map(withoutItem) : [], state: plan.view(state, env, null) };
      });
    }

    // ------------------------------------------------------------ Start

    /** Listener synchron anmelden (MV3: im ersten Durchlauf des Dienstes), dann boot. */
    function start() {
      if (started) return api;
      started = true;
      remote.setOnConfig?.(() => fire({ type: 'config' }));
      chrome.runtime.onConnect.addListener(onConnect);
      chrome.tabs?.onRemoved?.addListener((tabId) => fire({ type: 'tab_removed', tabId }));
      // Den Wecker der Konfiguration (remote.CONFIG_ALARM) bedient der Dienst selbst.
      chrome.alarms?.onAlarm?.addListener((alarm) => {
        if (alarm?.name !== WAKE_ALARM) return;
        alarmAt = null;
        fire({ type: 'tick' });
      });
      fire({ type: 'boot' });
      // Ältere Protokolleinträge mit Artikelnummer in der Laufkennung einmal beim Start bereinigen.
      track(enqueue(async () => {
        if (!keepDiag) return chrome.storage.local.remove(KEYS.DIAG);
        const list = (await get([KEYS.DIAG]))[KEYS.DIAG];
        if (!Array.isArray(list)) return;
        const clean = list.map(withoutItem);
        if (JSON.stringify(clean) !== JSON.stringify(list)) await set({ [KEYS.DIAG]: clean });
      }));
      return api;
    }

    /** Für Tests: warten, bis Warteschlange und Nebenaufgaben leer sind. */
    async function idle() {
      for (let i = 0; i < 100; i += 1) {
        await queue;
        if (side.size) await Promise.allSettled([...side]);
        await new Promise((resolve) => { setTimeout(resolve, 0); });
        await queue;
        if (!side.size) return;
      }
    }

    const api = { start, idle, userPage, runEnd, diagExport, dispatch: (event) => enqueue(() => step(event)), ports };
    return api;
  }

  /** Im Dienst: echte Teile zusammenstecken und starten (einmal). remote: der Konfigurationsabruf des Dienstes. */
  function startFetchPlanner({ diagnose = false, diagLog = null, keepDiag = true, remote = null } = {}) {
    if (exported.current) return exported.current;
    const shared = root.NOCHBILLIGER_SHARED;
    const contracts = root.NOCHBILLIGER_FETCH_CONTRACTS;
    const plan = root.NOCHBILLIGER_FETCH_PLAN;
    const storeApi = root.NOCHBILLIGER_FETCH_STORE;
    if (!root.chrome?.runtime?.onConnect || !shared || !contracts || !plan || !storeApi || !remote || !root.indexedDB) {
      console.error('[Zack billiger] Abrufplaner nicht gestartet: Bausteine fehlen');
      return null;
    }
    const storeDb = storeApi.createFetchStore({ indexedDB: root.indexedDB, contracts, persist: false });
    const planner = createFetchPlanner({ chrome: root.chrome, plan, contracts, shared, storeDb, remote, diagnose, diagLog, keepDiag });
    planner.start();
    exported.current = planner;
    return planner;
  }

  const exported = { createFetchPlanner, startFetchPlanner, KEYS, WAKE_ALARM, DIAG_MAX, SHORT_WAKE_MS, current: null };
  root.NOCHBILLIGER_FETCH_PLANNER = exported;
  if (typeof module === 'object' && module.exports) module.exports = exported;
})(globalThis);
