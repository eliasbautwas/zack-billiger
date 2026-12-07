// Ausführer der Browser-Suche im Content-Skript (Bauvertrag der Browser-Suche,
// docs/browsersuche-vertrag.md, Abschnitt 4).
//
// Zwei Rollen:
// - Panel: searchPage / readDetail melden Aufträge über einen Port beim
//   Abrufplaner im Dienst an (FETCH_PORT) und liefern je Aufruf genau ein
//   Ergebnis — Zustellung des Planers, eigene Frist (skipped) oder Abbruch
//   über signal (aborted). Späte Zustellungen werden verworfen. ownPageData
//   fragt die Brücke direkt nach den Startmodulen des eigenen Artikels (kein Abruf).
// - Ausführer: führt einen freigegebenen Versuch (grant) höchstens einmal aus,
//   nach Prüfung unmittelbar vor dem Abruf (Epoche, startBy, sichtbare
//   Abfrage, Kontext), und meldet started / not_started / result an den
//   Planer. T1 html_fetch ruft hier ab, T2 json_post und T3 mtop_detail über
//   die Brücke im Seitenkontext (src/page/product-data-bridge.js),
//   Kombi-Seiten (bundlePage, Art bundle über mtop_detail) über die Brücke der
//   Kombi-Seiten (src/page/bundle-bridge.js).
//
// Kontomarke: nur ein lokaler Abdruck (FNV-1a) der Konto-Kennung aus den
// Cookies; die Kennung selbst wird weder gespeichert noch gesendet.
// Keine eigenen Kopfzeilen, kein Umgehen einer Sicherheitsabfrage.
//
// Lädt nach messages.js, offer-match.js, search-queries.js, fetch-contracts.js,
// extension-contracts.js, page-profile.js, offer-reading.js, fetch-classify.js, offer-read.js.
// Klassisches Skript (globalThis.NOCHBILLIGER_FETCH); Node-Tests laden es in vm.

(function (root) {
  const load = (name, file) => root[name] || (typeof require === 'function' ? require(file) : null);
  const { FETCH_PORT, FETCH_PORT_MESSAGES: PM, PAGE_BRIDGE, BUNDLE_BRIDGE, MESSAGES } = load('NOCHBILLIGER_SHARED', '../shared/messages.js');
  const C = load('NOCHBILLIGER_FETCH_CONTRACTS', '../../../../shared/zack-billiger/fetch-contracts.js');
  // Später geladene oder parallel gebaute Teile erst beim Gebrauch holen.
  const classifier = () => root.NOCHBILLIGER_FETCH_CLASSIFY;
  const reader = () => root.NOCHBILLIGER_READ;
  const win = root.window || root;

  const DEADLINE_RESERVE_MS = 250; // eigene Frist etwas nach der des Planers
  const DEFAULT_DEADLINE_MS = 60000;
  const MAX_DEADLINE_MS = 10 * 60 * 1000;
  const FROZEN_LATE_MS = 2000; // Zeitgeber so viel zu spät: Tab war eingefroren
  const BRIDGE_EXTRA_MS = 1000; // eigene Frist über der Brücke
  const DETAIL_BRIDGE_MS = 7500; // Frist der Brücke für detail (TIMEOUT_MS dort)
  const OWN_WAIT_MAX_MS = 20000; // Höchstfrist der Brücke für own (OWN_WAIT_RANGE dort)
  const RECONNECT_DELAYS = [0, 250, 1000, 3000, 5000];
  const CHALLENGE_REPORT_GAP_MS = 5000; // höchstens eine Meldung einer sichtbaren Abfrage je 5 s
  const MAX_ATTEMPT_IDS = 2000;
  const PAGE_VERSION_RE = /^[\w.:-]{1,128}$/;

  const randomId = () => {
    try { return root.crypto.randomUUID(); } catch { /* ältere Umgebung */ }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
  };
  const panelId = randomId();

  // ------------------------------------------------------------ Kontext

  function cookieRaw(name) {
    const match = String(root.document?.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    if (!match) return null;
    try { return decodeURIComponent(match[1]); } catch { return match[1]; }
  }

  /** Cookie im Aufbau a=1&b=2 (aep_usuc_f, xman_us_f). */
  function cookieParams(name) {
    const raw = cookieRaw(name);
    return raw === null ? null : new URLSearchParams(raw);
  }

  /** Cookie im Aufbau a=1|b=2 (ali_apache_track, ali_apache_tracktmp). */
  function cookiePipe(name) {
    const raw = cookieRaw(name);
    if (raw === null) return null;
    const out = new Map();
    for (const part of raw.split('|')) {
      const at = part.indexOf('=');
      if (at > 0) out.set(part.slice(0, at), part.slice(at + 1));
    }
    return out;
  }

  function fnv1a(text, seed) {
    let h = seed >>> 0;
    for (const ch of text) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h;
  }
  const hex8 = (n) => n.toString(16).padStart(8, '0');

  /**
   * Kontomarke: "a" + 16 Hex (Abdruck der Konto-Kennung),
   * "guest" (sicher abgemeldet) oder "unknown". Angemeldet laut xman_us_f
   * x_l=1 bzw. ali_apache_tracktmp W_signed=Y; abgemeldet bei x_l=0 bzw.
   * W_signed=N; widersprechen sie sich, ist es unbekannt. Kennung: x_lid aus
   * xman_us_f, sonst mid aus ali_apache_track.
   */
  function accountMark() {
    const xman = cookieParams('xman_us_f');
    const tmp = cookiePipe('ali_apache_tracktmp');
    const signals = [
      xman?.get('x_l') === '1' ? true : xman?.get('x_l') === '0' ? false : null,
      tmp?.get('W_signed') === 'Y' ? true : tmp?.get('W_signed') === 'N' ? false : null,
    ].filter((v) => v !== null);
    if (!signals.length || signals.some((v) => v !== signals[0])) return 'unknown';
    if (signals[0] === false) return 'guest';
    const id = xman?.get('x_lid') || cookiePipe('ali_apache_track')?.get('mid') || '';
    if (!/^[\w.@-]{3,128}$/.test(id)) return 'unknown';
    return `a${hex8(fnv1a(`nochbilliger-account:${id}`, 0x811c9dc5))}${hex8(fnv1a(`${id}:nochbilliger-account`, 0x050c5d1f))}`;
  }

  /** Kontext dieses Dokuments (readContext) oder null außerhalb von AliExpress. */
  function context() {
    const usuc = cookieParams('aep_usuc_f');
    return C.readContext({
      host: root.location?.hostname,
      lang: usuc?.get('b_locale'),
      currency: usuc?.get('c_tp'),
      shipTo: usuc?.get('region'),
      account: accountMark(),
    });
  }

  const sameContext = (a, b) => Boolean(a && b) && C.CONTEXT_FIELDS.every((f) => (a[f] ?? '') === (b[f] ?? ''));

  // ------------------------------------------------------------ Zustand

  const limits = { panelTickMs: C.PARAMS.panelTickMs.value, maxResponseBytes: C.PARAMS.maxResponseBytes.value };
  let port = null;
  let dead = false; // Erweiterungskontext ungültig (Erweiterung neu geladen)
  let reconnectTimer = null;
  let reconnectTries = 0;
  let tickTimer = null;
  let lastEpoch = null;
  let lastView = null;
  let viewKnown = false;
  let lastChallengeReport = -Infinity;
  let subSeq = 0;
  let bridgeSeq = 0;
  const open = new Map(); // subId -> offener Aufruf
  const running = new Map(); // attemptId -> { started }
  const handled = new Set(); // angenommene attemptIds: höchstens ein Start je Freigabe
  const viewers = new Set();

  const isVisible = () => root.document?.visibilityState !== 'hidden';
  const busy = () => open.size > 0 || running.size > 0;

  function contextAlive() {
    try { return Boolean(root.chrome?.runtime?.id); } catch { return false; }
  }

  // ------------------------------------------------------------ Port

  function requestsForHello() {
    return [...open.values()].filter((e) => e.submitted).map((e) => e.request);
  }

  function flushSubmits(p) {
    for (const entry of open.values()) {
      if (entry.submitted) continue;
      p.postMessage({ type: PM.SUBMIT, panelId, request: entry.request });
      entry.submitted = true;
    }
  }

  /** Port öffnen (hello, dann noch nicht gesendete Anfragen); null, wenn es nicht geht. */
  function connect() {
    if (port) return port;
    if (dead) return null;
    if (!contextAlive()) { invalidate(); return null; }
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    let p;
    try {
      p = root.chrome.runtime.connect({ name: FETCH_PORT });
    } catch {
      if (!contextAlive()) invalidate(); else scheduleReconnect();
      return null;
    }
    port = p;
    p.onMessage.addListener((msg) => { if (port === p) onMessage(msg); });
    p.onDisconnect.addListener(() => {
      try { void root.chrome.runtime.lastError; } catch { /* Kontext weg */ }
      if (port !== p) return;
      port = null;
      if (!contextAlive()) invalidate();
      else if (busy()) scheduleReconnect();
    });
    try {
      p.postMessage({
        type: PM.HELLO,
        panelId,
        visible: isVisible(),
        requests: requestsForHello(),
        attempts: [...running].map(([attemptId, r]) => ({ attemptId, started: r.started })),
      });
      flushSubmits(p);
    } catch {
      if (port === p) port = null;
      if (!contextAlive()) invalidate(); else scheduleReconnect();
      return null;
    }
    return port;
  }

  function scheduleReconnect() {
    if (reconnectTimer || dead) return;
    const delay = RECONNECT_DELAYS[Math.min(reconnectTries, RECONNECT_DELAYS.length - 1)];
    reconnectTries += 1;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      if (!port && busy()) connect();
    }, delay);
  }

  /** Nachricht an den Planer; verbindet bei Bedarf neu (einmal). */
  function post(msg) {
    for (let i = 0; i < 2 && !dead; i += 1) {
      const p = port || connect();
      if (!p) return false;
      try {
        p.postMessage({ ...msg, panelId });
        return true;
      } catch {
        if (port === p) port = null;
        if (!contextAlive()) { invalidate(); return false; }
      }
    }
    return false;
  }

  /** Erweiterung neu geladen: alle offenen Aufrufe enden mit network. */
  function invalidate() {
    if (dead) return;
    dead = true;
    port = null;
    clearTimeout(reconnectTimer);
    clearTimeout(tickTimer);
    reconnectTimer = null;
    tickTimer = null;
    for (const entry of [...open.values()]) settle(entry, () => localResult(entry, 'network', { code: 'extension_reloaded' }));
    running.clear();
  }

  function updateTick() {
    if (open.size && !dead) {
      if (!tickTimer) tickTimer = setTimeout(onTick, limits.panelTickMs);
    } else if (tickTimer) {
      clearTimeout(tickTimer);
      tickTimer = null;
    }
  }

  function onTick() {
    tickTimer = null;
    if (!open.size || dead) return;
    post({ type: PM.TICK });
    updateTick();
  }

  function onMessage(msg) {
    if (!msg || typeof msg !== 'object') return;
    reconnectTries = 0;
    if (msg.type === PM.ACCEPTED) {
      const entry = open.get(msg.subId);
      if (entry && msg.status === 'rejected') settle(entry, () => localResult(entry, 'format', { code: 'rejected', error: String(msg.error ?? '').slice(0, 120) }));
    } else if (msg.type === PM.DELIVER) {
      const entry = open.get(msg.subId);
      if (entry) settle(entry, () => deliveredResult(entry, msg));
    } else if (msg.type === PM.GRANT) {
      onGrant(msg.attempt);
    } else if (msg.type === PM.VIEW) {
      onViewMessage(msg);
    }
  }

  function seeEpoch(epoch) {
    if (Number.isFinite(epoch)) lastEpoch = lastEpoch === null ? epoch : Math.max(lastEpoch, epoch);
  }

  function onViewMessage(msg) {
    seeEpoch(msg.epoch);
    const p = C.clampParams(msg.params);
    const tickBefore = limits.panelTickMs;
    for (const name of Object.keys(limits)) if (p[name] !== undefined) limits[name] = p[name];
    // Neuer Takt gilt sofort, nicht erst nach dem alten Lebenszeichen.
    if (limits.panelTickMs !== tickBefore && tickTimer) {
      clearTimeout(tickTimer);
      tickTimer = null;
      updateTick();
    }
    lastView = msg.view ?? null;
    viewKnown = true;
    for (const cb of [...viewers]) {
      try { cb(lastView); } catch { /* Anzeige darf den Ausführer nicht stören */ }
    }
  }

  // ------------------------------------------------------------ Aufrufe

  /** Ergebnis ohne Zustellung des Planers (Frist, Abbruch, Fehler). */
  function localResult(entry, outcome, evidence) {
    const waitedMs = Date.now() - entry.startedAt;
    if (entry.kind === 'search') {
      return { status: C.searchStatus(outcome), outcome, cards: [], offers: [], cached: false, waitedMs, transport: null, evidence };
    }
    if (entry.kind === 'bundle') return { status: C.searchStatus(outcome), outcome, list: [], finished: false, cached: false, waitedMs, evidence };
    return { status: C.detailStatus(outcome, null), outcome, profile: null, details: null, cached: false, waitedMs, fresh: false, evidence };
  }

  async function deliveredResult(entry, msg) {
    const outcome = C.OUTCOMES.includes(msg.outcome) ? msg.outcome : 'format';
    const items = msg.items && typeof msg.items === 'object' ? msg.items : null;
    const evidence = msg.evidence && typeof msg.evidence === 'object' ? msg.evidence : {};
    const cached = msg.cached === true;
    const waitedMs = Number.isFinite(msg.waitedMs) ? msg.waitedMs : Date.now() - entry.startedAt;
    if (entry.kind === 'search') {
      const status = C.searchStatus(outcome);
      // Bildadresse der Rohkarte an der Karte (https), für das Kartenpaket des Preisvergleichs.
      const images = new Map((Array.isArray(items?.raw) ? items.raw : []).map((item) => [String(item?.productId ?? ''), item?.image?.imgUrl]));
      const cards = status === 'ok' && Array.isArray(items?.cards) ? items.cards.map((card) => withImage(card, images.get(card?.id))) : [];
      let offers = [];
      if (status === 'ok' && Array.isArray(items?.raw) && items.raw.length) {
        try { offers = await reader().offersFromItems(items.raw, root.location.origin); } catch { offers = []; }
      }
      return { status, outcome, cards, offers, cached, waitedMs, transport: msg.transport ?? null, evidence };
    }
    if (entry.kind === 'bundle') {
      const status = C.searchStatus(outcome);
      const list = status === 'ok' && Array.isArray(items?.list) ? items.list : [];
      return { status, outcome, list, finished: status === 'ok' && items?.finished === true, cached, waitedMs, evidence };
    }
    const status = C.detailStatus(outcome, items);
    const fresh = typeof msg.fresh === 'boolean' ? msg.fresh : outcome === 'ok' && !evidence.stale && !evidence.contextChanged;
    return {
      status,
      outcome,
      profile: outcome === 'ok' ? items?.profile ?? null : null,
      details: outcome === 'ok' ? items?.details ?? null : null,
      cached,
      waitedMs,
      fresh,
      evidence,
    };
  }

  /** Karte mit https-Bildadresse (aus „//…“ der Rohkarte), wenn sie eine hat. */
  function withImage(card, url) {
    const text = typeof url === 'string' ? (url.startsWith('//') ? `https:${url}` : url) : '';
    return /^https:\/\/[^\s"<>]{1,1990}$/.test(text) ? { ...card, image: text } : card;
  }

  /** Genau ein Ergebnis je Aufruf: der erste Abschluss gewinnt, alles Spätere wird verworfen. */
  function settle(entry, build) {
    if (entry.done) return false;
    entry.done = true;
    open.delete(entry.subId);
    clearTimeout(entry.timer);
    if (entry.onAbort) entry.signal?.removeEventListener?.('abort', entry.onAbort);
    updateTick();
    Promise.resolve()
      .then(build)
      .catch(() => localResult(entry, 'format', { code: 'client_error' }))
      .then(entry.resolve);
    return true;
  }

  function cancelRemote(entry) {
    if (entry.submitted && !dead) post({ type: PM.CANCEL, subId: entry.subId });
  }

  function clampDeadline(ms) {
    const n = Number(ms);
    return Number.isFinite(n) && n >= 0 ? Math.min(n, MAX_DEADLINE_MS) : DEFAULT_DEADLINE_MS;
  }

  function submitCall(kind, fields, opts) {
    const startedAt = Date.now();
    const deadlineMs = clampDeadline(opts.deadlineMs);
    subSeq += 1;
    const subId = `s${subSeq}`;
    const runId = String(opts.runId ?? 'default').slice(0, 64);
    const entry = { subId, kind, startedAt, request: null, done: false, submitted: false, timer: null, signal: opts.signal, onAbort: null, resolve: null };
    return new Promise((resolve) => {
      entry.resolve = resolve;
      const checked = C.readJobRequest({ kind, ...fields, context: context(), priority: opts.priority });
      if (checked.error) {
        settle(entry, () => localResult(entry, 'format', { code: 'invalid_request', field: checked.error }));
        return;
      }
      if (opts.signal?.aborted) {
        settle(entry, () => localResult(entry, 'aborted', { code: 'signal' }));
        return;
      }
      if (dead || !contextAlive()) {
        invalidate();
        settle(entry, () => localResult(entry, 'network', { code: 'extension_reloaded' }));
        return;
      }
      entry.request = { subId, runId, ...checked.job, deadline: startedAt + deadlineMs, ...(opts.fresh === true ? { fresh: true } : {}) };
      open.set(subId, entry);
      entry.timer = setTimeout(() => {
        if (settle(entry, () => localResult(entry, 'skipped', { code: 'deadline' }))) cancelRemote(entry);
      }, deadlineMs + DEADLINE_RESERVE_MS);
      if (opts.signal) {
        entry.onAbort = () => {
          if (settle(entry, () => localResult(entry, 'aborted', { code: 'signal' }))) cancelRemote(entry);
        };
        opts.signal.addEventListener('abort', entry.onAbort, { once: true });
      }
      updateTick();
      // Neuer Port: connect schickt hello und danach alle noch nicht gesendeten Anfragen.
      if (port) {
        try { flushSubmits(port); } catch { port = null; connect(); }
      } else {
        connect();
      }
    });
  }

  /**
   * Eine Suchseite über den Planer. Rückgabe { status, outcome, cards, offers,
   * cached, waitedMs, transport, evidence }; offers = Angebote in der Form von offer-read.js,
   * cards mit image (https), wenn die Rohkarte ein Bild nennt. fresh: true holt die Seite neu
   * aus der laufenden Sitzung statt aus dem Kandidaten-Speicher (Browsersuche des Preisvergleichs).
   */
  function searchPage(query, { page = 1, sort = 'default', priority = 'search', signal, deadlineMs = DEFAULT_DEADLINE_MS, runId, fresh = false } = {}) {
    return submitCall('search', { query, page, sort }, { priority, signal, deadlineMs, runId, fresh });
  }

  /**
   * Produktdaten eines Artikels über den Planer. Rückgabe { status, outcome,
   * profile, details, cached, waitedMs, fresh, evidence }; details = Produktdaten (parseProductData).
   */
  function readDetail(productId, { priority = 'finalist', signal, deadlineMs = DEFAULT_DEADLINE_MS, runId } = {}) {
    return submitCall('detail', { productId: String(productId ?? '') }, { priority, signal, deadlineMs, runId });
  }

  /**
   * Eine Seite einer Kombi-Knaller-Kategorie über den Planer (Kombi-Leiste).
   * page: { path, resource, page, params } (bundle-deals.js campaignParams).
   * Rückgabe { status, outcome, list (rohe Artikel), finished, cached, waitedMs, evidence }.
   */
  function bundlePage({ path, resource, page, params } = {}, { priority = 'extra', signal, deadlineMs = DEFAULT_DEADLINE_MS, runId } = {}) {
    return submitCall('bundle', { path, resource, page, params }, { priority, signal, deadlineMs, runId });
  }

  /**
   * PanelView bei jeder Änderung; ist schon eine bekannt, einmal asynchron mit
   * der letzten. Rückgabe: abmelden.
   */
  function onView(callback) {
    if (typeof callback !== 'function') return () => {};
    viewers.add(callback);
    if (viewKnown) {
      const view = lastView;
      const later = typeof root.queueMicrotask === 'function' ? root.queueMicrotask.bind(root) : (fn) => Promise.resolve().then(fn);
      later(() => {
        if (!viewers.has(callback)) return; // inzwischen abgemeldet
        try { callback(view); } catch { /* Anzeige darf den Ausführer nicht stören */ }
      });
    }
    return () => viewers.delete(callback);
  }

  /**
   * Das Panel sieht selbst eine Sicherheitsabfrage auf der Seite (außerhalb
   * einer Freigabe): visible_challenge an den Planer, Port bei Bedarf öffnen.
   * Höchstens eine Meldung je 5 s. Rückgabe: gesendet (bool).
   */
  function reportVisibleChallenge() {
    if (dead) return false;
    const now = Date.now();
    if (now - lastChallengeReport < CHALLENGE_REPORT_GAP_MS) return false;
    if (!post({ type: PM.VISIBLE_CHALLENGE })) return false;
    lastChallengeReport = now;
    return true;
  }

  // ------------------------------------------------------------ Freigabe ausführen

  function rememberAttempt(id) {
    handled.add(id);
    if (handled.size > MAX_ATTEMPT_IDS) handled.delete(handled.values().next().value);
  }

  function htmlSearchUrl(attempt) {
    const url = new URL(root.NOCHBILLIGER_SEARCH.searchUrl(attempt.query, root.location.origin, attempt.page));
    if (attempt.sort === 'price_asc') url.searchParams.set('sortType', 'price_asc');
    return url.toString();
  }

  /**
   * Prüfung unmittelbar vor dem Abruf. Rückgabe { reason } (nicht starten)
   * oder { job } (geprüfte Felder des Versuchs, Kontext normalisiert).
   */
  function checkGrant(attempt) {
    if (!Number.isFinite(attempt.epoch) || !Number.isFinite(attempt.startBy) || !Number.isFinite(attempt.endBy)) return { reason: 'invalid' };
    if (reader()?.hasVisibleChallenge?.(root.document)) return { reason: 'visible_challenge' };
    if (lastEpoch !== null && attempt.epoch < lastEpoch) return { reason: 'epoch' };
    seeEpoch(attempt.epoch);
    if (!(Date.now() < attempt.startBy)) return { reason: 'expired' };
    const kind = attempt.transport === 'mtop_detail' ? (attempt.kind === 'bundle' ? 'bundle' : 'detail') : C.SEARCH_TRANSPORTS.includes(attempt.transport) ? 'search' : '';
    if (!kind || attempt.kind !== kind) return { reason: 'invalid' };
    // Kombi-Seiten nur im sichtbaren Tab und nur auf der Kombi-Seite, für die sie angefragt waren.
    if (kind === 'bundle' && (root.document?.visibilityState !== 'visible' || root.location?.pathname !== attempt.path)) return { reason: 'expired' };
    const checked = C.readJobRequest({
      kind, query: attempt.query, page: attempt.page, sort: attempt.sort, productId: attempt.productId,
      path: attempt.path, resource: attempt.resource, params: attempt.params, context: attempt.context,
    });
    if (checked.error) return { reason: 'invalid' };
    const job = { ...attempt, ...checked.job };
    if (job.transport === 'json_post' && !PAGE_VERSION_RE.test(String(job.pageVersion ?? ''))) return { reason: 'invalid' };
    if (job.transport === 'html_fetch') {
      try { htmlSearchUrl(job); } catch { return { reason: 'invalid' }; }
    }
    if (!sameContext(context(), job.context)) return { reason: 'context' };
    return { job };
  }

  function onGrant(attempt) {
    const id = attempt?.attemptId;
    if (typeof id !== 'string' || !id || handled.has(id) || dead) return;
    rememberAttempt(id);
    const { reason, job } = checkGrant(attempt);
    if (reason) {
      if (reason === 'visible_challenge') post({ type: PM.VISIBLE_CHALLENGE });
      post({ type: PM.NOT_STARTED, attemptId: id, reason });
      return;
    }
    running.set(id, { started: true });
    post({ type: PM.STARTED, attemptId: id });
    // execute startet den Abruf synchron, ohne await davor.
    execute(job).then((report) => {
      post({ type: PM.RESULT, attemptId: id, ...report });
      running.delete(id);
    });
  }

  async function execute(attempt) {
    const t0 = Date.now();
    let out;
    try {
      if (attempt.kind === 'bundle') out = await runBundle(attempt);
      else if (attempt.transport === 'html_fetch') out = await runHtml(attempt);
      else if (attempt.transport === 'json_post') out = await runJson(attempt);
      else out = await runDetail(attempt);
    } catch (err) {
      out = { outcome: 'network', evidence: { code: 'client_error', error: String(err?.message || err).slice(0, 120) } };
    }
    const outcome = C.EXECUTOR_OUTCOMES.includes(out.outcome) ? out.outcome : 'format';
    const evidence = { ...(out.evidence && typeof out.evidence === 'object' ? out.evidence : {}), transport: attempt.transport };
    // Kontext nach der Antwort: weicht er ab, bestätigt das Ergebnis keinen Preis.
    if (!sameContext(context(), attempt.context)) evidence.contextChanged = true;
    const report = { outcome, ms: Date.now() - t0, bytes: Number(out.bytes) || 0, evidence };
    if ((outcome === 'ok' || outcome === 'empty') && out.items) report.items = out.items;
    if (out.pageVersion && PAGE_VERSION_RE.test(out.pageVersion)) report.pageVersion = out.pageVersion;
    return report;
  }

  /** Zeitgeber mit Sollzeit, um ein Einfrieren des Tabs zu erkennen. */
  function startTimer(ms, onFire) {
    const clock = { dueAt: Date.now() + ms, fired: false, firedAt: 0, id: null };
    clock.id = setTimeout(() => {
      clock.fired = true;
      clock.firedAt = Date.now();
      onFire();
    }, ms);
    clock.clear = () => clearTimeout(clock.id);
    return clock;
  }

  /**
   * Fristüberschreitung: timeout nur bei Gerät online und nicht eingefrorenem
   * Tab (Zeitgeber bzw. Antwort höchstens 2 s nach der Sollzeit); sonst network.
   */
  function timeoutResult(dueAt, at) {
    if (root.navigator?.onLine === false) return { outcome: 'network', evidence: { code: 'offline', offline: true } };
    const lateMs = at - dueAt;
    if (lateMs > FROZEN_LATE_MS) return { outcome: 'network', evidence: { code: 'frozen', frozen: true, lateMs } };
    return { outcome: 'timeout', evidence: { code: 'timeout' } };
  }
  const clockTimeout = (clock) => timeoutResult(clock.dueAt, clock.fired ? clock.firedAt : Date.now());

  function networkResult(err) {
    const evidence = { code: 'network', error: String(err?.message || err || '').slice(0, 120) };
    if (root.navigator?.onLine === false) evidence.offline = true;
    return { outcome: 'network', evidence };
  }

  /** Antworttext höchstens maxBytes lesen. Rückgabe { text, bytes, tooLarge?, error? }. */
  async function readLimited(response, maxBytes) {
    const declared = Number(response.headers?.get?.('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      try { response.body?.cancel?.().catch?.(() => {}); } catch { /* schon zu */ }
      return { text: '', bytes: declared, tooLarge: true };
    }
    const stream = response.body;
    if (stream && typeof stream.getReader === 'function') {
      const streamReader = stream.getReader();
      const decoder = new TextDecoder();
      const parts = [];
      let bytes = 0;
      try {
        for (;;) {
          const { done, value } = await streamReader.read();
          if (done) break;
          bytes += value.byteLength;
          if (bytes > maxBytes) {
            streamReader.cancel().catch(() => {});
            return { text: '', bytes, tooLarge: true };
          }
          parts.push(decoder.decode(value, { stream: true }));
        }
        parts.push(decoder.decode());
        return { text: parts.join(''), bytes };
      } catch (error) {
        return { text: '', bytes, error };
      }
    }
    try {
      const text = await response.text();
      return text.length > maxBytes ? { text: '', bytes: text.length, tooLarge: true } : { text, bytes: text.length };
    } catch (error) {
      return { text: '', bytes: 0, error };
    }
  }

  const isChallengePath = (url) => {
    try { return Boolean(classifier()?.challengePath?.(url)); } catch { return false; }
  };

  /** T1: Suchseite als HTML (fetch, gleiche Sitzung, keine eigenen Kopfzeilen). */
  async function runHtml(attempt) {
    const url = htmlSearchUrl(attempt);
    const maxBytes = limits.maxResponseBytes;
    const ms = Math.max(0, Math.min(Number(attempt.timeoutMs) || C.PARAMS.searchTimeoutMs.value, attempt.endBy - Date.now()));
    const ctrl = new AbortController();
    const clock = startTimer(ms, () => ctrl.abort());
    try {
      let response;
      try {
        response = await root.fetch(url, { credentials: 'same-origin', signal: ctrl.signal });
      } catch (err) {
        return clock.fired ? clockTimeout(clock) : networkResult(err);
      }
      const finalUrl = String(response.url || url);
      // Ein Beleg einer Sicherheitsabfrage zählt auch spät.
      const challenge = isChallengePath(finalUrl);
      if (!challenge && (clock.fired || Date.now() > attempt.endBy)) {
        ctrl.abort();
        return clockTimeout(clock);
      }
      const body = await readLimited(response, maxBytes);
      if (body.tooLarge) return { outcome: 'format', bytes: body.bytes, evidence: { code: 'too_large', status: response.status } };
      if (!challenge) {
        if (clock.fired || Date.now() > attempt.endBy) return { ...clockTimeout(clock), bytes: body.bytes };
        if (body.error) return { ...networkResult(body.error), bytes: body.bytes };
      }
      const c = classifier().classifyHtmlSearch({
        status: response.status, url, finalUrl, html: body.text, bytes: body.bytes, requestHost: root.location.hostname, maxBytes,
        retryAfter: response.headers?.get?.('retry-after') ?? undefined,
      });
      return { outcome: c?.outcome, items: c?.items, pageVersion: c?.pageVersion, bytes: body.bytes, evidence: c?.evidence };
    } finally {
      clock.clear();
    }
  }

  /** Anfrage an die Brücke im Seitenkontext; answer null, wenn sie in waitMs nicht antwortet. */
  function bridgeCall(payload, waitMs, names = PAGE_BRIDGE) {
    return new Promise((resolve) => {
      bridgeSeq += 1;
      // Nicht vorhersagbar: die Seite sieht die Nachrichten, soll aber keine Antwort vorwegnehmen.
      const id = `nbf-${randomId()}-${bridgeSeq}`;
      const sentAt = Date.now();
      let done = false;
      let clock = null;
      const finish = (answer) => {
        if (done) return;
        done = true;
        win.removeEventListener('message', onMessage);
        clock.clear();
        resolve({ answer, clock, sentAt });
      };
      function onMessage(event) {
        const data = event.data;
        if (event.source !== win || data?.type !== names.ANSWER || data.id !== id) return;
        finish(data);
      }
      win.addEventListener('message', onMessage);
      clock = startTimer(waitMs, () => finish(null));
      win.postMessage({ type: names.REQUEST, id, ...payload }, root.location.origin);
    });
  }

  /** Brücke antwortet nicht: Tab eingefroren oder Brücke fehlt (beides network). */
  function noBridge(clock) {
    const late = clock.firedAt - clock.dueAt;
    if (late > FROZEN_LATE_MS) return { outcome: 'network', evidence: { code: 'frozen', frozen: true, lateMs: late } };
    return { outcome: 'network', evidence: { code: 'no-bridge' } };
  }

  /** T2: Suchseite als JSON über die Brücke (POST /fn/search-pc/index). */
  async function runJson(attempt) {
    const timeoutMs = Math.round(Number(attempt.timeoutMs) || C.PARAMS.searchTimeoutMs.value);
    const maxBytes = limits.maxResponseBytes;
    const { answer, clock, sentAt } = await bridgeCall({
      op: 'search', query: attempt.query, page: attempt.page, sort: attempt.sort, pageVersion: attempt.pageVersion, timeoutMs, maxBytes,
    }, timeoutMs + BRIDGE_EXTRA_MS);
    if (!answer) return noBridge(clock);
    const bytes = Number(answer.bytes) || 0;
    if (answer.error === 'timeout') return { ...timeoutResult(sentAt + timeoutMs, Date.now()), bytes };
    if (answer.error === 'too_large') return { outcome: 'format', bytes, evidence: { code: 'too_large', status: answer.status } };
    if (answer.error === 'invalid') return { outcome: 'format', bytes, evidence: { code: 'bridge_invalid' } };
    if (!answer.ok) return { outcome: 'network', bytes, evidence: { code: String(answer.error || 'bridge').slice(0, 60), ...(root.navigator?.onLine === false ? { offline: true } : {}) } };
    const c = classifier().classifyJsonSearch({
      status: answer.status, finalUrl: String(answer.finalUrl || ''), text: String(answer.text ?? ''), bytes, requestHost: root.location.hostname, maxBytes,
      retryAfter: typeof answer.retryAfter === 'string' ? answer.retryAfter : undefined,
    });
    return { outcome: c?.outcome, items: c?.items, bytes, evidence: c?.evidence };
  }

  /** T3: Produktdaten über die Brücke (mtop); details = Produktdaten (parseProductData), result danach verworfen. */
  async function runDetail(attempt) {
    const timeoutMs = Math.round(Number(attempt.timeoutMs) || C.PARAMS.detailTimeoutMs.value);
    const { answer, clock, sentAt } = await bridgeCall({ op: 'detail', productId: attempt.productId }, Math.max(timeoutMs, DETAIL_BRIDGE_MS) + BRIDGE_EXTRA_MS);
    if (!answer) {
      const out = noBridge(clock);
      if (out.evidence.frozen) return out;
      const c = classifier().classifyDetail({ ok: false, ret: [], error: 'no-bridge' }, { productId: attempt.productId });
      return { outcome: c?.outcome, evidence: c?.evidence };
    }
    // Eigene Frist der Brücke ohne Rückmeldung von mtop (ret leer): keine Antwort.
    const hasRet = Array.isArray(answer.ret) && answer.ret.length > 0;
    if (answer.error === 'timeout' && !hasRet) return timeoutResult(sentAt + DETAIL_BRIDGE_MS, Date.now());
    let bytes = 0;
    try { bytes = answer.result ? JSON.stringify(answer.result).length : 0; } catch { bytes = 0; }
    const c = classifier().classifyDetail(answer, { productId: attempt.productId });
    let items = c?.items;
    if (c?.outcome === 'ok' && items) {
      let details = null;
      try { details = reader().parseProductData(answer.result); } catch { details = null; }
      items = { ...items, details };
    }
    answer.result = null;
    return { outcome: c?.outcome, items, bytes, evidence: c?.evidence };
  }

  /**
   * Startmodule des eigenen Artikels über die Brücke, ohne Abruf bei AliExpress: die Antwort,
   * mit der die Seite sich selbst aufbaute. Wartet höchstens waitMs; sonst null.
   */
  async function ownPageData({ waitMs = 0 } = {}) {
    const wait = Math.max(0, Math.min(OWN_WAIT_MAX_MS, Math.round(Number(waitMs) || 0)));
    const { answer } = await bridgeCall({ op: 'own', waitMs: wait }, wait + BRIDGE_EXTRA_MS);
    return answer?.ok === true && answer.result && typeof answer.result === 'object' ? answer.result : null;
  }

  /** Kombi-Seite über die Brücke der Kombi-Seiten (campaign.data); items = { list, finished }. */
  async function runBundle(attempt) {
    const { answer, clock, sentAt } = await bridgeCall({ op: 'page', params: attempt.params }, DETAIL_BRIDGE_MS + BRIDGE_EXTRA_MS, BUNDLE_BRIDGE);
    if (!answer) return noBridge(clock);
    const hasRet = Array.isArray(answer.ret) && answer.ret.length > 0;
    if (answer.error === 'timeout' && !hasRet) return timeoutResult(sentAt + DETAIL_BRIDGE_MS, Date.now());
    let bytes = 0;
    try { bytes = answer.data ? JSON.stringify(answer.data).length : 0; } catch { bytes = 0; }
    const c = classifier().classifyBundle(answer, { resource: attempt.resource });
    return { outcome: c?.outcome, items: c?.items, bytes, evidence: c?.evidence };
  }

  // ------------------------------------------------------------ Mitlesen der Nutzerseite

  // Suchadresse ohne Filter: nur diese Parameter, sonst passt die Seite zu keinem Auftrag.
  const USER_SEARCH_PARAMS = new Set(['SearchText', 'page', 'sortType', 'spm', 'catId', 'initiative_id', 'g', 'origin', 'dida', 'trafficChannel', 'pvid', 'scm', 'utparam']);
  const reportedHrefs = new Set();
  let documentReported = false;
  let lastUserSearchIds = '';
  let pageScripts = null; // { href, dida, init, productData }

  /**
   * Eingebettete Daten der Seite, je Adresse einmal kopiert: die Inline-Skripte
   * sind oft Megabytes groß, und die Seite meldet Änderungen ständig. Erst wenn
   * das Dokument fertig geparst ist, sonst fehlen noch Skripte. Behalten wird die
   * Kopie nur bis zur Meldung (reportUserPage gibt sie frei).
   */
  function inlineData(href) {
    if (pageScripts?.href === href) return pageScripts;
    if (root.document.readyState === 'loading') return null;
    const texts = [...root.document.querySelectorAll('script:not([src])')].map((s) => String(s.textContent || ''));
    pageScripts = {
      href,
      dida: texts.find((t) => t.includes('_dida_config_')) || '',
      init: texts.find((t) => t.includes('_init_data_')) || '',
      productData: texts.some((t) => /_d_c_\s*=/.test(t)),
    };
    return pageScripts;
  }

  /** Suchdaten der Nutzerseite: { request, items }, 'stale' oder null. */
  function userSearch(init, dida) {
    const params = new URLSearchParams(root.location.search);
    if (!/^\/w\/wholesale-/.test(root.location.pathname) && !params.has('SearchText')) return null;
    if (!init || !params.get('SearchText')) return null;
    for (const [key, value] of params) {
      if (!USER_SEARCH_PARAMS.has(key) || (key === 'catId' && value !== '' && value !== '0')) return null;
    }
    const sortType = params.get('sortType');
    const sort = !sortType || sortType === 'default' ? 'default' : sortType === 'price_asc' ? 'price_asc' : '';
    if (!sort) return null;
    const page = params.has('page') ? Number(params.get('page')) : 1;
    const checked = C.readJobRequest({ kind: 'search', query: params.get('SearchText'), page, sort, context: context(), priority: 'search' });
    if (checked.error) return null;
    const html = dida && dida !== init ? `${dida}\n${init}` : init;
    const c = classifier().classifyHtmlSearch({
      status: 200, url: root.location.href, finalUrl: root.location.href, html, bytes: html.length, requestHost: root.location.hostname, maxBytes: limits.maxResponseBytes,
    });
    if (!(c?.outcome === 'ok' || c?.outcome === 'empty') || !c.items) return null;
    // Adresswechsel ohne Neuladen: dieselben Treffer wie zuletzt sind die alte Seite.
    const ids = (Array.isArray(c.items.raw) ? c.items.raw : []).map((r) => String(r?.productId ?? '')).join(',');
    if (ids && ids === lastUserSearchIds) return 'stale';
    lastUserSearchIds = ids;
    return { request: checked.job, items: c.items };
  }

  /**
   * Vom Nutzer selbst geladene Seite melden (MESSAGES.FETCH_USER_PAGE): Daten
   * da, keine sichtbare Abfrage. Je Dokument einmal; nach einem Adresswechsel
   * ohne Neuladen nur mit frischen Suchdaten. withSearch: Suchtreffer der Seite
   * mitschicken (nur mit „Angebote merken“). Rückgabe: gemeldet (bool).
   */
  function reportUserPage({ withSearch = false } = {}) {
    try {
      if (dead || !contextAlive()) return false;
      const href = root.location.href;
      if (reportedHrefs.has(href)) return false;
      if (reader()?.hasVisibleChallenge?.(root.document)) return false;
      const data = inlineData(href);
      if (!data) return false; // Dokument wird noch geparst: später erneut
      const { dida, init } = data;
      const isItem = /\/item\/\d+/.test(root.location.pathname);
      const productData = isItem && (data.productData || Boolean(reader()?.readProductPage?.(root.document, href)));
      if (!dida && !productData) {
        // Seite noch nicht fertig: später erneut. Die Skripte bleiben je Adresse gelesen (kein
        // erneutes Kopieren bei jedem Umbau), ihr Text aber nicht im Speicher: ohne
        // _dida_config_ wird diese Adresse aus ihnen nichts mehr.
        pageScripts = { href, dida: '', init: '', productData: data.productData };
        return false;
      }
      const search = withSearch ? userSearch(init, dida) : null;
      reportedHrefs.add(href);
      pageScripts = null; // gemeldet: die Kopie wird nicht mehr gebraucht
      if (search === 'stale' || (documentReported && !search)) return false;
      documentReported = true;
      const message = { type: MESSAGES.FETCH_USER_PAGE, host: root.location.hostname };
      const pageVersion = dida ? classifier()?.readPageVersion?.(dida) : null;
      if (typeof pageVersion === 'string' && PAGE_VERSION_RE.test(pageVersion)) message.pageVersion = pageVersion;
      if (search) message.search = search;
      const sent = root.chrome.runtime.sendMessage(message);
      sent?.catch?.(() => { /* Dienst nicht erreichbar: nur das Mitlesen fehlt */ });
      return true;
    } catch {
      pageScripts = null;
      return false;
    }
  }

  root.document?.addEventListener?.('visibilitychange', () => {
    if (port && !dead) post({ type: PM.VISIBILITY, visible: isVisible() });
  });

  const api = Object.freeze({
    searchPage, readDetail, ownPageData, bundlePage, onView, context, reportUserPage, reportVisibleChallenge, panelId,
    // Nur für Tests: Zeichen der gemerkten Inline-Skripte.
    _test: Object.freeze({ inlineChars: () => (pageScripts ? pageScripts.dida.length + pageScripts.init.length : 0) }),
  });
  root.NOCHBILLIGER_FETCH = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
