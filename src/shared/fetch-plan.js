// Abrufplaner, reine Logik (Bauvertrag docs/browsersuche-vertrag.md, Abschnitt 2). Entscheidet
// als einzige Stelle, ob und wann ein Abruf bei AliExpress startet:
//   initialState() → State
//   reduce(state, event, env) → { state, commands }   (state bleibt unverändert)
//   nextWakeAt(state, env) → ms | null
//   view(state, env, panelId) → PanelView
//   env = { now, config: effectiveConfig(...), random: () => [0,1) }
// Jedes Ereignis: Fristen prüfen → Ereignis anwenden → Fristen prüfen →
// Freigabe-Durchgang → Aufräumen. Zeit nur aus env.now, Zufall nur aus
// env.random; der Zustand bleibt JSON-fähig (chrome.storage.local).
//
// Auslegungen des Vertrags (knapp, Begründung am Ort):
// - Probeauftrag: jede Sperre mit auslösendem Versuch (challenge,
//   Sperrverdacht, throttled) merkt dessen Art, Transport und Suchtext/Seite/
//   Sortierung bzw. Artikelnummer in lock.probeJob (ohne Kontext); eine
//   sichtbare Abfrage ohne Versuch behält den gemerkten. In probe führt der
//   nächste Klick zuerst diesen Auftrag aus, mit dem Kontext des ersten neu
//   angemeldeten Mitlesers; gibt es einen wartenden Auftrag mit demselben
//   Schlüssel, ist er die Probe, sonst entsteht ein Auftrag ohne Mitleser, der
//   sofort freigegeben wird (wartet also nie ohne Mitleser). Gesperrter
//   Transport aus → anderer Weg derselben Art; Detail-Weg aus → erster
//   Suchauftrag des Klicks über html_fetch (sonst der erste neue Auftrag);
//   ohne gemerkten Probeauftrag ist der erste neue Auftrag die Probe.
//   Der Probeauftrag ohne Mitleser füllt mit ok/empty nur den Speicher.
// - „Klick“ in probe: ein Mitleser, der nach lock.probeSeq angemeldet wurde
//   (Subscriber.n aus state.seq). probeSeq wird beim Übergang nach probe und
//   am Ende jedes Probeversuchs gesetzt. Nach einer Probe ohne Entscheidung
//   (auch not_started oder verloren) folgt deshalb erst mit einem neuen Klick
//   die nächste Probe; ältere wartende Aufträge enden sofort als stopped.
//   Ein Probeversuch wird nie wiederholt (kein Neuversuch nach network,
//   throttled, format oder page_version) — er endet mit seinem Ergebnis.
// - Kombi-Seiten (kind bundle) laufen über mtop_detail, aber nur auf Kombi-Seiten
//   (eigene Brücke, Kombi-Feed kombi-feed.js), und dürfen den Preisvergleich nie
//   verdrängen: eigenes Budget (BUNDLE_BUDGET, zählt nicht gegen das gemeinsame),
//   eigener, längerer Abstand (BUNDLE_GAP_MS), Reihenfolge hinter allen anderen
//   Aufträgen, nie als Probe nach einer Sperre (in probe enden sie sofort als
//   stopped). Nur challenge und throttled wirken wie bei jedem Abruf auf Sperre
//   und Abstand; ok, empty, timeout, network, login und format lassen Folgen,
//   Abschaltung und Sperre des Transports unberührt. Kein Speicher im Planer
//   (der Kombi-Feed behält seine Seiten selbst).
// - Reihenfolge und Abstand: wartet der nach Reihenfolge nächste Auftrag auf
//   seinen Abstand, wartet der Durchgang (kein Vordrängeln der anderen Art);
//   fehlt ihm Budget, darf der nächste.
// - Reihenfolge (Durchläufe reihum, im Durchlauf abwechselnd,
//   neuer Durchlauf einmal vorn, extra am Ende des eigenen Durchlaufs und nur,
//   wenn dieser sonst nichts wartend hat — auch keinen Neuversuch); ein
//   Gesamtbudget ohne Anteile je Art. Burst, Mischverhältnis,
//   Alterung und Reserven gibt es nicht.
// - startBy vorbei ohne started: der Versuch gilt als vielleicht gestartet
//   und belegt Platz und Budget bis result, not_started, Dokument
//   weg oder endBy + attemptGraceMs; der Planer bucht dabei nie selbst zurück
//   und weckt bei startBy nicht (diag end "start_expired" entfällt). Ein
//   not_started, auch nach startBy, bucht zurück; ein spätes started mit
//   result vor endBy + Gnade zählt normal.
// - „Aktueller Versuch“ eines Auftrags ist job.attemptId; sie bleibt nach
//   dem Ende eines Versuchs stehen, bis ein neuer freigegeben wird. Beendete
//   Versuche liegen 1 h in state.recent (für späte Antworten, Regel 4).
// - Zusatzfelder im Zustand: at (Zeit des letzten reduce, für nextWakeAt),
//   recent, configStop, lock.probeJob/probeSeq, Job.retried/waitReason,
//   Attempt.kind/probe/spec/waitReason/pageVersionAfterStale, Panel.seenAt,
//   Subscriber.priority/n.
// - config.stop: beim Übergang in den Notstopp zählt die Epoche hoch (schon
//   erteilte Freigaben starten nicht mehr); wartende Aufträge enden stopped.
// - result mit evidence.contextChanged (Kontext nach der Antwort anders):
//   kein store-Befehl; deliver trägt die evidence weiter; Sperrzustand,
//   Folgen, Zählung und Diagnose wie sonst.
// - not_started mit reason "context" (Kontext vor dem Start anders)
//   beendet den Auftrag für alle Mitleser mit aborted statt neu einzureihen.
// - Sperre aus probe: Abkühlzeit min(cooldownMaxMs, max(cooldownMs, 2 × letzte)).
// - Jede Ergebnisart setzt die Folgen der anderen Arten desselben Transports
//   zurück („in Folge“); das page_version-Bild ist neutral.

(function (root) {
  const C = root.NOCHBILLIGER_FETCH_CONTRACTS || (typeof module === 'object' && typeof require === 'function' ? require('../../../../shared/zack-billiger/fetch-contracts.js') : null);

  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const DAY = 24 * HOUR;
  const KEEP_MS = HOUR; // runs, recent, formatSwitches, alte Panels
  const MAX_GRANTS = 3; // Freigaben ohne Start, dann skipped
  const DEFAULT_DEADLINE_MS = 60000;
  const MAX_RETRY_AFTER_MS = HOUR; // längste übernommene Pause aus Retry-After
  // Detail-Codes der Artikelbindung (fetch-classify.js): Antwort für einen anderen Artikel.
  const ITEM_MISMATCH = Object.freeze(['other_item', 'no_item_id']);
  const WINDOWS = Object.freeze([[10 * MIN, 'budget10m'], [HOUR, 'budget1h'], [DAY, 'budget24h']]);
  const STREAK_KINDS = Object.freeze(['timeout', 'format', 'throttled']);
  const PAGE_VERSION_RE = /^[\w.:-]{1,128}$/;
  const PRIORITY_RANK = Object.freeze({ first: 0, finalist: 1, search: 1, extra: 2 });

  const has = (o, k) => !!o && Object.prototype.hasOwnProperty.call(o, k);
  const num = (id) => Number(String(id).replace(/^\D+/, '').split('.')[0]) || 0;

  function initialState() {
    return {
      v: C.STATE_VERSION,
      seq: 0,
      epoch: 0,
      at: 0,
      lock: {
        state: 'open', reason: null, since: 0, until: null, cooldownMs: 0,
        blockedKind: null, blockedTransport: null, probeAttemptId: null,
        probeJob: null, probeSeq: 0, afterBlockUntil: 0, throttleUntil: 0,
      },
      configStop: false,
      starts: [],
      gapReadyAt: Object.fromEntries(C.KINDS.map((kind) => [kind, 0])),
      jobs: {},
      attempts: {},
      recent: {},
      panels: {},
      streaks: {},
      lastFormat: null,
      formatSwitches: [],
      offLatched: {},
      pageVersions: {},
      runs: {},
    };
  }

  // ------------------------------------------------------------ Kontext eines Aufrufs

  function makeCtx(state, env, copy) {
    const valid = state && typeof state === 'object' && state.v === C.STATE_VERSION;
    const s = valid ? (copy ? JSON.parse(JSON.stringify(state)) : state) : initialState();
    const cfg = env?.config || C.effectiveConfig({ now: Number(env?.now) || 0 });
    const rnd = typeof env?.random === 'function' ? env.random : () => 0.5;
    return {
      s,
      now: Number(env?.now) || 0,
      cfg,
      P: cfg.params,
      random: () => {
        const r = Number(rnd());
        return Number.isFinite(r) ? Math.min(Math.max(r, 0), 0.999999) : 0;
      },
      cmds: [],
      forceView: false,
      memo: copy ? null : {}, // nur lesende Aufrufe (nextWakeAt, view): Zustand fest
    };
  }

  // ------------------------------------------------------------ Transporte (Regel 12)

  // Lokal ausgeschaltet nach format in Folge: nur bis until, damit einzelne unlesbare Artikel die
  // Lesungen nicht bis zur nächsten Konfiguration abschalten.
  const latched = (x, t) => has(x.s.offLatched, t) && x.now < Number(x.s.offLatched[t]?.until);
  const isOn = (x, t) => !!x.cfg.transports?.[t] && !latched(x, t);

  function pvEntry(x, host) {
    const e = x.s.pageVersions[host];
    return e && typeof e.value === 'string' && e.value ? e : null;
  }

  function usable(x, job, t) {
    if (!t || !isOn(x, t)) return false;
    if (job.kind === 'detail' || job.kind === 'bundle') return t === 'mtop_detail';
    if (t === 'json_post') return !!pvEntry(x, job.context?.host);
    return t === 'html_fetch';
  }

  /** Transport für einen Auftrag oder null (alles aus). Probe: probePlan. */
  function transportFor(x, job) {
    if (job.forceTransport && usable(x, job, job.forceTransport)) return job.forceTransport;
    if (job.kind === 'detail' || job.kind === 'bundle') return usable(x, job, 'mtop_detail') ? 'mtop_detail' : null;
    if (usable(x, job, 'json_post')) return 'json_post';
    return usable(x, job, 'html_fetch') ? 'html_fetch' : null;
  }

  function learnPv(x, host, value) {
    if (typeof host !== 'string' || !host || typeof value !== 'string' || !PAGE_VERSION_RE.test(value)) return;
    const old = x.s.pageVersions[host];
    if (old && old.value === value) {
      old.at = x.now;
      return;
    }
    // Gelernt nach einem Verwerfen (Regel 11): bleibt markiert, bis T2 damit gelingt.
    x.s.pageVersions[host] = { value, at: x.now, afterStale: !!old && (old.value == null || !!old.afterStale) };
  }

  // ------------------------------------------------------------ Budget und Abstand (Regeln 7, 8)

  function limitsAt(x, t, scale, bundle = false) {
    const half = t < x.s.lock.afterBlockUntil ? 0.5 : 1;
    return WINDOWS.map(([ms, name]) => ({ ms, name, limit: Math.floor(Number(bundle ? C.BUNDLE_BUDGET[name] : x.P[name]) * scale * half) }));
  }

  const scaleOf = (x, transport) => {
    const v = Number(x.cfg.scale?.[transport]);
    return Number.isFinite(v) ? v : 1;
  };

  // Ein Gesamtbudget für Suche und Details, keine Anteile je Art.
  // Kombi-Seiten haben ein eigenes, festes Budget (BUNDLE_BUDGET) und zählen
  // nicht gegen das des Preisvergleichs: die Leiste blättert wie die Seite selbst.
  // reserve: Starts, die für vordere, nur auf ihren Abstand wartende Aufträge frei bleiben.
  function budgetOk(x, kind, transport, t = x.now, reserve = 0) {
    const bundle = kind === 'bundle';
    for (const { ms, limit } of limitsAt(x, t, scaleOf(x, transport), bundle)) {
      let used = 0;
      for (const st of x.s.starts) if (st.at > t - ms && st.at <= t && (st.kind === 'bundle') === bundle) used += 1;
      if (used + 1 + reserve > limit) return false;
    }
    return true;
  }

  /** Frühester Zeitpunkt ≥ now, zu dem das Budget einen Start erlaubt; null = nie. */
  function budgetFreeAt(x, kind, transport) {
    const key = `${kind}|${transport}`;
    if (x.memo && key in x.memo) return x.memo[key];
    let found = null;
    if (budgetOk(x, kind, transport)) found = x.now;
    else {
      const cands = new Set();
      for (const st of x.s.starts) for (const [ms] of WINDOWS) if (st.at + ms > x.now) cands.add(st.at + ms);
      if (x.s.lock.afterBlockUntil > x.now) cands.add(x.s.lock.afterBlockUntil);
      for (const t of [...cands].sort((a, b) => a - b)) {
        if (budgetOk(x, kind, transport, t)) {
          found = t;
          break;
        }
      }
    }
    if (x.memo) x.memo[key] = found;
    return found;
  }

  function rawGap(x, kind) {
    const [lo, hi] = kind === 'detail' ? x.P.detailGapMs : kind === 'bundle' ? C.BUNDLE_GAP_MS : x.P.searchGapMs;
    return lo + x.random() * (hi - lo);
  }

  // Ältere Zustände kennen nicht jede Art: dann gibt es keinen Abstand.
  const gapAt = (x, kind) => Number(x.s.gapReadyAt[kind]) || 0;

  /** Geforderte Pause aus evidence.retryAfterMs (Ausführer, Retry-After); 0 ohne. */
  function retryAfterOf(evidence) {
    const n = Number(evidence?.retryAfterMs);
    return Number.isFinite(n) && n > 0 ? Math.min(n, MAX_RETRY_AFTER_MS) : 0;
  }

  function gapFactor(x) {
    const L = x.s.lock;
    return x.now < L.throttleUntil || x.now < L.afterBlockUntil ? 2 : 1;
  }

  // ------------------------------------------------------------ Hilfen für Aufträge

  const jobsList = (x) => Object.values(x.s.jobs).sort((a, b) => num(a.id) - num(b.id));
  const activeList = (x) => Object.values(x.s.attempts).sort((a, b) => num(a.attemptId) - num(b.attemptId));
  const activeCount = (x) => Object.keys(x.s.attempts).length;
  const stoppedNow = (x) => !!x.cfg.stop || x.s.lock.state === 'stopped';
  const lockReason = (x) => (x.cfg.stop ? 'config_stop' : x.s.lock.reason);
  const probeActive = (x) => x.s.lock.state === 'probe' && !!x.s.lock.probeAttemptId && has(x.s.attempts, x.s.lock.probeAttemptId);

  function connectedPanelIds(x, job) {
    const ids = [];
    for (const sub of job.subscribers) {
      if (ids.includes(sub.panelId)) continue;
      if (x.s.panels[sub.panelId]?.connected) ids.push(sub.panelId);
    }
    return ids;
  }

  function findSub(x, panelId, subId) {
    for (const job of jobsList(x)) {
      const i = job.subscribers.findIndex((s) => s.panelId === panelId && s.subId === subId);
      if (i >= 0) return { job, i };
    }
    return null;
  }

  function deliverCmd(x, sub, outcome, extra = {}) {
    const cmd = { type: 'deliver', panelId: sub.panelId, subId: sub.subId, outcome, cached: false, waitedMs: Math.max(0, x.now - sub.at) };
    if (extra.items !== undefined) cmd.items = extra.items;
    if (extra.transport) cmd.transport = extra.transport;
    if (extra.evidence !== undefined) cmd.evidence = extra.evidence;
    return cmd;
  }

  /** Jeder Mitleser bekommt genau ein Ergebnis; danach ist der Auftrag weg. */
  function finish(x, job, outcome, extra = {}) {
    for (const sub of job.subscribers) x.cmds.push(deliverCmd(x, sub, outcome, extra));
    job.subscribers = [];
    delete x.s.jobs[job.id];
  }

  /** Was ein Auftrag abruft, ohne Kontext (gemerkter Probeauftrag). */
  function specOf(job, transport) {
    const sp = { kind: job.kind, transport: transport ?? null };
    if (job.kind === 'search') Object.assign(sp, { query: job.query, page: job.page, sort: job.sort });
    else if (job.kind === 'bundle') Object.assign(sp, { path: job.path, resource: job.resource, page: job.page });
    else sp.productId = job.productId;
    return sp;
  }

  function storeCmd(x, job, outcome, items, transport) {
    if (job.kind === 'bundle') return;
    const j = { key: job.key, kind: job.kind, context: job.context };
    if (job.kind === 'search') Object.assign(j, { query: job.query, page: job.page, sort: job.sort });
    else j.productId = job.productId;
    x.cmds.push({ type: 'store', store: job.kind === 'search' ? 'candidates' : 'prices', job: j, outcome, items: items ?? null, transport, at: x.now });
  }

  /** Wieder einreihen; ohne Mitleser entfällt der Auftrag. */
  function requeue(x, job, reason, notBefore) {
    if (!job.subscribers.length) {
      delete x.s.jobs[job.id];
      return;
    }
    job.state = 'queued';
    job.probe = false;
    job.retry = reason ? { reason, notBefore } : null;
  }

  function retryOnce(x, job, reason, notBefore) {
    if (job.retried.includes(reason)) return false;
    job.retried.push(reason);
    requeue(x, job, reason, notBefore);
    return true;
  }

  // ------------------------------------------------------------ Sperrvertrag (Regel 10)

  /**
   * Sperren. attempt = der auslösende Versuch (merkt den Probeauftrag);
   * null bei sichtbarer Abfrage ohne Versuch: der gemerkte Probeauftrag bleibt.
   */
  function stop(x, reason, cooldownMs, attempt) {
    const L = x.s.lock;
    x.s.epoch += 1;
    x.s.lock = {
      ...L,
      state: 'stopped', reason, since: x.now, until: x.now + cooldownMs, cooldownMs,
      blockedKind: attempt?.kind ?? null, blockedTransport: attempt?.transport ?? null, probeAttemptId: null,
      probeJob: attempt ? attempt.spec ?? null : L.probeJob ?? null,
    };
    x.s.lastFormat = null;
  }

  function challengeStop(x, attempt) {
    const L = x.s.lock;
    if (L.state === 'stopped') return;
    const P = x.P;
    const cd = L.state === 'probe' ? Math.min(P.cooldownMaxMs, Math.max(P.cooldownMs, 2 * (L.cooldownMs || P.cooldownMs))) : P.cooldownMs;
    stop(x, 'challenge', cd, attempt);
  }

  // probeSeq: nur Mitleser, die danach angemeldet werden, gelten als neuer Klick.
  function toProbe(x) {
    x.s.lock = { ...x.s.lock, state: 'probe', since: x.now, probeAttemptId: null, probeSeq: x.s.seq };
  }

  function open(x) {
    x.s.lock = {
      ...x.s.lock,
      state: 'open', reason: null, since: x.now, until: null, probeAttemptId: null, probeJob: null,
      blockedKind: null, blockedTransport: null, afterBlockUntil: x.now + x.P.afterBlockHoldMs,
    };
  }

  /** Notstopp vom Suchdienst (config.stop): beim Übergang Epoche +1, erteilte Freigaben starten nicht mehr. */
  function syncConfigStop(x) {
    const on = !!x.cfg.stop;
    if (on && !x.s.configStop) x.s.epoch += 1;
    x.s.configStop = on;
  }

  // ------------------------------------------------------------ Versuchsende (Regeln 2, 3)

  function endAttempt(x, attempt, end, outcome, ev) {
    delete x.s.attempts[attempt.attemptId];
    x.s.recent[attempt.attemptId] = { ...attempt, endedAt: x.now, end };
    if (x.s.lock.probeAttemptId === attempt.attemptId) {
      // Probe vorbei (genau ein Versuch): die nächste erst mit einem neuen Klick.
      x.s.lock.probeAttemptId = null;
      x.s.lock.probeSeq = x.s.seq;
    }
    const job = x.s.jobs[attempt.jobId];
    x.cmds.push({
      type: 'diag',
      entry: {
        attemptId: attempt.attemptId,
        panelId: attempt.panelId ?? null,
        runIds: attempt.runIds || [],
        kind: attempt.kind,
        priority: job?.priority ?? null,
        submittedAt: job?.createdAt ?? null,
        grantedAt: attempt.grantedAt,
        startedAt: attempt.startedAt,
        endedAt: x.now,
        waitReason: attempt.waitReason || '',
        transport: attempt.transport,
        outcome: outcome ?? null,
        end,
        configVersion: x.cfg.configVersion || '',
        ms: Number.isFinite(Number(ev?.ms)) ? Number(ev.ms) : null,
        bytes: Number.isFinite(Number(ev?.bytes)) ? Number(ev.bytes) : null,
      },
    });
  }

  function refundStart(x, attempt) {
    const i = x.s.starts.findIndex((st) => st.at === attempt.grantedAt && st.kind === attempt.kind && st.transport === attempt.transport);
    if (i >= 0) x.s.starts.splice(i, 1);
    if (x.s.recent[attempt.attemptId]) x.s.recent[attempt.attemptId].refunded = true;
  }

  /** Sicher nicht gestartet: Budget zurück, neu einreihen (höchstens MAX_GRANTS Freigaben). */
  function notStarted(x, attempt, reason, end) {
    endAttempt(x, attempt, end, null, null);
    refundStart(x, attempt);
    const job = x.s.jobs[attempt.jobId];
    if (!job || job.attemptId !== attempt.attemptId) return;
    if (reason === 'context') {
      finish(x, job, 'aborted', { evidence: { not_started: 'context' } });
      return;
    }
    job.grants += 1;
    if (job.grants >= MAX_GRANTS) finish(x, job, 'skipped', { evidence: { not_started: reason, grants: job.grants } });
    else requeue(x, job, null, 0);
  }

  /** Verloren (vielleicht gestartet, kein Ergebnis): einmal neu, dann timeout mit evidence.lost. */
  function lost(x, attempt, end) {
    endAttempt(x, attempt, end, null, null);
    const job = x.s.jobs[attempt.jobId];
    if (!job || job.attemptId !== attempt.attemptId) return;
    if (!job.subscribers.length) {
      delete x.s.jobs[job.id];
      return;
    }
    if (!job.lostRetry) {
      job.lostRetry = true;
      requeue(x, job, 'lost', x.now);
    } else {
      finish(x, job, 'timeout', { transport: attempt.transport, evidence: { lost: true, end } });
    }
  }

  // ------------------------------------------------------------ Fristen (Regeln 2, 9)

  function waitReasonOf(x, job) {
    if (stoppedNow(x) || probeActive(x)) return 'lock';
    const t = transportFor(x, job);
    if (t && !budgetOk(x, job.kind, t)) return 'budget';
    if (activeCount(x) >= x.P.maxParallel) return 'busy';
    if (x.now < gapAt(x, job.kind) || (job.retry && job.retry.notBefore > x.now)) return 'gap';
    return 'busy';
  }

  function expire(x) {
    const s = x.s;
    if (s.lock.state === 'stopped' && s.lock.until != null && x.now >= s.lock.until) toProbe(x);
    // Abgelaufene Transportsperre: der nächste format zählt wieder von vorn.
    for (const t of Object.keys(s.offLatched)) {
      if (latched(x, t)) continue;
      delete s.offLatched[t];
      if (s.streaks[t]) s.streaks[t].format = 0;
      x.forceView = true;
    }
    // startBy vorbei ohne started: vielleicht gestartet — kein
    // Zurückbuchen, keine neue Freigabe; erst der Rückfall gibt den Platz frei.
    for (const attempt of activeList(x)) if (x.now > attempt.endBy + x.P.attemptGraceMs) lost(x, attempt, 'fallback');
    for (const job of jobsList(x)) {
      const due = job.subscribers.filter((sub) => x.now >= sub.deadline);
      if (!due.length) continue;
      const wait = job.state === 'running' ? 'busy' : waitReasonOf(x, job);
      for (const sub of due) x.cmds.push(deliverCmd(x, sub, 'skipped', { evidence: { wait } }));
      job.subscribers = job.subscribers.filter((sub) => !due.includes(sub));
      if (job.state === 'queued' && !job.subscribers.length) delete s.jobs[job.id];
    }
  }

  // ------------------------------------------------------------ Reihenfolge

  /**
   * Reihenfolge der wartenden Aufträge:
   * 1. Durchläufe (runId) reihum, der am längsten nicht bediente zuerst; bei
   *    Gleichstand der im sichtbaren Panel.
   * 2. Ein Durchlauf ohne bisherigen Start bekommt einmal den nächsten freien
   *    Start (der erste Abruf eines Klicks), danach reiht er sich ein.
   * 3. Im Durchlauf abwechselnd: wartet ein Detail (Finalist), kommt es vor der
   *    nächsten Suche, danach wieder eine Suche; first vorn, sonst je Art in
   *    der Reihenfolge der Anmeldung.
   * 4. extra am Ende der Warteschlange seines Durchlaufs, reihum wie die
   *    anderen — nicht hinter der Arbeit anderer Durchläufe. Solange sein
   *    Durchlauf noch normale Arbeit wartend hat, hält extraHeld es zurück.
   * 5. Kombi-Seiten hinter allen anderen Aufträgen aller Durchläufe.
   * Ein geteilter Auftrag steht in jedem seiner Durchläufe; er zählt beim ersten.
   */
  function orderJobs(x, jobs) {
    const byAge = (a, b) => a.createdAt - b.createdAt || num(a.id) - num(b.id);
    const runs = new Map();
    const bundles = jobs.filter((j) => j.kind === 'bundle').sort(byAge);
    for (const job of [...jobs].filter((j) => j.kind !== 'bundle').sort(byAge)) {
      for (const runId of new Set(job.subscribers.map((sub) => sub.runId))) {
        if (!runs.has(runId)) runs.set(runId, []);
        runs.get(runId).push(job);
      }
    }
    const queues = [...runs].map(([runId, list]) => {
      const run = x.s.runs[runId] || {};
      const first = list.filter((j) => j.priority === 'first');
      const rest = list.filter((j) => j.priority !== 'first' && j.priority !== 'extra');
      const bins = { search: rest.filter((j) => j.kind === 'search'), detail: rest.filter((j) => j.kind === 'detail') };
      let next = run.lastKind === 'detail' ? 'search' : 'detail';
      if (first.length) next = 'detail'; // first ist eine Suche: danach ein wartendes Detail
      const q = [...first];
      while (bins.search.length || bins.detail.length) {
        const kind = bins[next].length ? next : next === 'search' ? 'detail' : 'search';
        q.push(bins[kind].shift());
        next = kind === 'search' ? 'detail' : 'search';
      }
      q.push(...list.filter((j) => j.priority === 'extra'));
      const visible = list.some((job) => connectedPanelIds(x, job).some((id) => x.s.panels[id].visible)) ? 1 : 0;
      const oldest = Math.min(...list.map((j) => j.createdAt));
      return { q, fresh: run.servedAt == null ? 1 : 0, servedAt: run.servedAt || 0, visible, oldest };
    });
    queues.sort((a, b) => b.fresh - a.fresh || a.servedAt - b.servedAt || b.visible - a.visible || a.oldest - b.oldest);
    const out = [];
    const seen = new Set();
    // Erst die Kopf-Aufträge aller Durchläufe, dann die nächsten … (extra
    // steht schon am Ende seines Durchlaufs, Regel 4).
    for (let i = 0; queues.some((qq) => i < qq.q.length); i += 1) {
      for (const { q } of queues) {
        const job = q[i];
        if (!job || seen.has(job.id)) continue;
        seen.add(job.id);
        out.push(job);
      }
    }
    return [...out, ...bundles];
  }

  /**
   * extra zurückhalten, solange jeder seiner Durchläufe noch normale Arbeit
   * wartend hat (auch einen Neuversuch, der auf seine Zeit wartet).
   * waiting = wartende Aufträge mit verbundenem Panel.
   */
  function extraHeld(waiting) {
    const busy = new Set();
    for (const j of waiting) if (j.priority !== 'extra') for (const sub of j.subscribers) busy.add(sub.runId);
    return (job) => job.priority === 'extra' && job.subscribers.every((sub) => busy.has(sub.runId));
  }

  // ------------------------------------------------------------ Probe

  /**
   * Mitleser, die nach dem Ende der letzten Probe angemeldet wurden (neuer
   * Klick). probeSeq fehlt in älteren Zuständen: dann zählt jeder neue Mitleser.
   */
  const freshN = (x, job) => {
    const seq = Number(x.s.lock.probeSeq) || 0;
    return Math.min(...job.subscribers.map((sub) => (Number(sub.n) > seq ? Number(sub.n) : Infinity)));
  };
  const isFresh = (x, job) => Number.isFinite(freshN(x, job));

  /**
   * Was die Probe jetzt abrufen würde: { job | null, want | null, transport,
   * kind, via } oder null. job = vorhandener Auftrag (wartend), want = neuer
   * Auftrag ohne Mitleser; via = Auftrag des Klicks, dessen Panel und Durchlauf
   * die Freigabe bekommt. Liest nur.
   */
  function probePlan(x) {
    const sp = x.s.lock.probeJob;
    const fresh = jobsList(x)
      .filter((j) => j.state === 'queued' && isFresh(x, j) && connectedPanelIds(x, j).length && j.kind !== 'bundle')
      .sort((a, b) => freshN(x, a) - freshN(x, b));
    const first = fresh[0];
    if (!first) return null;
    if (sp && (sp.kind === 'search' || sp.kind === 'detail')) {
      const want = sp.kind === 'search'
        ? { kind: 'search', query: sp.query, page: sp.page, sort: sp.sort, context: first.context }
        : { kind: 'detail', productId: sp.productId, context: first.context };
      // Gesperrter Weg, sonst ein eingeschalteter Weg derselben Art (T2 → T1).
      const ways = sp.kind === 'search' ? [sp.transport, ...C.SEARCH_TRANSPORTS] : ['mtop_detail'];
      const t = ways.find((w) => usable(x, want, w));
      if (t) {
        const key = C.jobKey(want);
        const job = jobsList(x).find((j) => j.key === key) || null;
        if (job && job.state !== 'queued') return null; // läuft noch (alte Epoche): abwarten
        const via = job && connectedPanelIds(x, job).length ? job : first;
        return { job, want: job ? null : { ...want, key }, transport: t, kind: want.kind, via };
      }
      if (sp.kind === 'detail') {
        // Details aus: Standard-Suchweg mit dem ersten Suchauftrag des Klicks.
        const job = fresh.find((j) => j.kind === 'search') || first;
        const tt = job.kind === 'search' && usable(x, job, 'html_fetch') ? 'html_fetch' : transportFor(x, job);
        return tt ? { job, want: null, transport: tt, kind: job.kind, via: job } : null;
      }
    }
    const t = transportFor(x, first);
    return t ? { job: first, want: null, transport: t, kind: first.kind, via: first } : null;
  }

  /** probe: ältere wartende Aufträge stoppen, sonst genau ein Probeversuch je Klick. */
  function releaseProbe(x) {
    const s = x.s;
    // Kombi-Seiten proben nie: sie enden gleich, damit die Leiste den Stopp zeigt.
    for (const job of jobsList(x)) {
      if (job.state === 'queued' && (job.kind === 'bundle' || !isFresh(x, job))) finish(x, job, 'stopped', { evidence: { lock: lockReason(x) } });
    }
    if (probeActive(x) || activeCount(x) >= x.P.maxParallel) return;
    const plan = probePlan(x);
    if (!plan || !budgetOk(x, plan.kind, plan.transport) || x.now < gapAt(x, plan.kind)) return;
    let job = plan.job;
    if (!job) {
      s.seq += 1;
      job = {
        id: `j${s.seq}`, ...plan.want, priority: 'first', subscribers: [], createdAt: x.now, state: 'queued', attemptId: null,
        grants: 0, lostRetry: false, retry: null, forceTransport: null, triedTransports: [], probe: false,
        retried: [], waitReason: '',
      };
      s.jobs[job.id] = job; // wird sofort freigegeben, wartet also nie ohne Mitleser
    }
    grant(x, job, plan.transport, true, plan.via);
  }

  // ------------------------------------------------------------ Freigabe (Regeln 1, 6, 7, 8, 10, 12)

  function pickPanel(x, job) {
    const ids = connectedPanelIds(x, job);
    const avoid = job.retry?.reason === 'lost' ? x.s.recent[job.attemptId]?.panelId : null;
    const score = (id) => (id === avoid ? 2 : 0) + (x.s.panels[id].visible ? 0 : 1);
    return ids.map((id, i) => ({ id, i })).sort((a, b) => score(a.id) - score(b.id) || a.i - b.i)[0]?.id ?? null;
  }

  /** via: Auftrag, dessen Mitleser Panel und Durchlauf bestimmen (Probeauftrag ohne Mitleser). */
  function grant(x, job, transport, probe, via = job) {
    const s = x.s;
    const P = x.P;
    const panelId = pickPanel(x, via);
    const panel = s.panels[panelId];
    s.seq += 1;
    // Zufallsteil: Kennungen bleiben eindeutig, auch wenn der Zustand verloren ging.
    const attemptId = `a${s.seq}.${Math.floor(x.random() * 2176782336).toString(36)}`;
    const timeoutMs = job.kind === 'search' ? P.searchTimeoutMs : P.detailTimeoutMs;
    const startBy = x.now + P.grantTtlMs;
    const endBy = startBy + timeoutMs;
    const runIds = [...new Set(via.subscribers.map((sub) => sub.runId))];
    const attempt = {
      attemptId, jobId: job.id, panelId, tabId: panel.tabId ?? null, documentId: panel.documentId ?? null,
      transport, epoch: s.epoch, grantedAt: x.now, startBy, endBy, startedAt: null,
      kind: job.kind, probe: !!probe, waitReason: job.waitReason || '', runIds, spec: specOf(job, transport),
    };
    if (transport === 'json_post') {
      const pv = pvEntry(x, job.context.host);
      attempt.pageVersion = pv.value;
      attempt.pageVersionAfterStale = !!pv.afterStale;
    }
    // Erst Versuch und Budgetbelastung in den Zustand, dann der Befehl (Regel 1).
    s.attempts[attemptId] = attempt;
    s.starts.push({ at: x.now, kind: job.kind, transport });
    s.gapReadyAt[job.kind] = x.now + Math.round(rawGap(x, job.kind) * gapFactor(x));
    if (probe) s.lock.probeAttemptId = attemptId;
    for (const runId of runIds) {
      const run = (s.runs[runId] ||= { at: x.now });
      run.at = x.now;
      run.servedAt = x.now;
      run.lastKind = job.kind;
    }
    for (const id of connectedPanelIds(x, via)) s.panels[id].lastServedAt = x.now;
    job.state = 'running';
    job.attemptId = attemptId;
    job.retry = null;
    job.probe = !!probe;
    job.waitReason = '';
    if (!job.triedTransports.includes(transport)) job.triedTransports.push(transport);

    const g = { attemptId, kind: job.kind };
    if (job.kind === 'search') Object.assign(g, { query: job.query, page: job.page, sort: job.sort });
    else if (job.kind === 'bundle') Object.assign(g, { path: job.path, resource: job.resource, page: job.page, params: job.params });
    else g.productId = job.productId;
    Object.assign(g, { context: job.context, transport, epoch: s.epoch, startBy, endBy, timeoutMs });
    if (attempt.pageVersion) g.pageVersion = attempt.pageVersion;
    x.cmds.push({ type: 'grant', panelId, attempt: g });
  }

  function release(x) {
    const s = x.s;
    if (stoppedNow(x)) {
      for (const job of jobsList(x)) if (job.state === 'queued') finish(x, job, 'stopped', { evidence: { lock: lockReason(x) } });
      return;
    }
    for (const job of jobsList(x)) {
      if (job.state !== 'queued') continue;
      const t = transportFor(x, job);
      if (!t) finish(x, job, 'skipped', { evidence: { transport_off: true } });
      // extra wartet nie auf Budget (Regel 6).
      else if (job.priority === 'extra' && !budgetOk(x, job.kind, t)) finish(x, job, 'skipped', { evidence: { wait: 'budget' } });
    }
    if (s.lock.state === 'probe') releaseProbe(x);
    else {
      for (let guard = 0; guard < 8; guard += 1) {
        if (activeCount(x) >= x.P.maxParallel) break;
        const waiting = jobsList(x).filter((j) => j.state === 'queued' && connectedPanelIds(x, j).length);
        const held = extraHeld(waiting);
        const cands = waiting.filter((j) => !(j.retry && j.retry.notBefore > x.now) && !held(j));
        if (!cands.length) break;
        let granted = false;
        // Der Abstand gilt je Art: wartet der vordere Auftrag nur auf den Abstand seiner Art,
        // darf ein startbereiter anderer Art vor — aber nur mit einem freien Platz und Budget,
        // die für den vorderen übrig bleiben, damit er dadurch nie später startet. Kombi-Seiten
        // überholen den Preisvergleich nie (Vorrang, gemeinsamer Weg mtop_detail). Die Reserve
        // gilt unter der Grenze des Wegs jedes wartenden Auftrags (scale je Transport).
        const gapped = new Map(); // Art → Weg des vorderen, auf seinen Abstand wartenden Auftrags
        const fits = ([kind, way]) => budgetOk(x, kind, way, x.now, gapped.size);
        for (const job of orderJobs(x, cands)) {
          if (job.kind === 'bundle' && gapped.size) break;
          const t = transportFor(x, job);
          if (!t || ![[job.kind, t], ...gapped].every(fits)) continue;
          if (x.now < gapAt(x, job.kind)) {
            if (!gapped.has(job.kind)) gapped.set(job.kind, t);
            continue;
          }
          if (activeCount(x) + gapped.size >= x.P.maxParallel) break;
          grant(x, job, t, false);
          granted = true;
          break;
        }
        if (!granted) break;
      }
    }
    for (const job of jobsList(x)) if (job.state === 'queued') job.waitReason = waitReasonOf(x, job);
  }

  // ------------------------------------------------------------ Ereignisse

  function upsertPanel(x, ev) {
    const id = String(ev.panelId);
    const old = x.s.panels[id] || { lastServedAt: 0 };
    x.s.panels[id] = {
      ...old,
      tabId: ev.tabId ?? old.tabId ?? null,
      documentId: ev.documentId ?? old.documentId ?? null,
      visible: ev.visible === undefined ? !!old.visible : !!ev.visible,
      connected: true,
      lastServedAt: old.lastServedAt || 0,
      seenAt: x.now,
    };
    return id;
  }

  function submitRequest(x, panelId, raw) {
    const s = x.s;
    if (!raw || typeof raw !== 'object') return;
    const subId = typeof raw.subId === 'string' || typeof raw.subId === 'number' ? String(raw.subId) : '';
    if (!subId || findSub(x, panelId, subId)) return;
    const deadline = Number.isFinite(Number(raw.deadline)) && raw.deadline !== null ? Number(raw.deadline) : x.now + DEFAULT_DEADLINE_MS;
    const runId = String(raw.runId ?? '');
    const r = C.readJobRequest(raw);
    const sub = { panelId, subId, runId, deadline, at: x.now, priority: r.job?.priority ?? null };
    if (r.error) {
      x.cmds.push(deliverCmd(x, sub, 'skipped', { evidence: { error: r.error } }));
      return;
    }
    if (stoppedNow(x)) {
      x.cmds.push(deliverCmd(x, sub, 'stopped', { evidence: { lock: lockReason(x) } }));
      return;
    }
    const key = C.jobKey(r.job);
    s.seq += 1;
    sub.n = s.seq; // Anmeldereihenfolge: neuer Klick in probe
    let job = jobsList(x).find((j) => j.key === key);
    if (job) {
      job.subscribers.push(sub);
      if (PRIORITY_RANK[r.job.priority] < PRIORITY_RANK[job.priority]) job.priority = r.job.priority;
    } else {
      s.seq += 1;
      job = {
        id: `j${s.seq}`, key, ...r.job, subscribers: [sub], createdAt: x.now, state: 'queued', attemptId: null,
        grants: 0, lostRetry: false, retry: null, forceTransport: null, triedTransports: [], probe: false,
        retried: [], waitReason: '',
      };
      s.jobs[job.id] = job;
    }
    const run = (s.runs[runId] ||= { at: x.now });
    run.at = x.now;
  }

  function onDisconnect(x, panelId) {
    const panel = x.s.panels[panelId];
    if (!panel) return;
    panel.connected = false;
    panel.seenAt = x.now;
    // Mitleser zuerst: ein verlorener Versuch geht nur an verbleibende Mitleser.
    for (const job of jobsList(x)) job.subscribers = job.subscribers.filter((sub) => sub.panelId !== panelId);
    for (const attempt of activeList(x)) if (attempt.panelId === panelId) lost(x, attempt, 'document_gone');
  }

  function bumpStreak(x, t, outcome) {
    const st = (x.s.streaks[t] ||= { timeout: 0, format: 0, throttled: 0 });
    for (const k of STREAK_KINDS) st[k] = k === outcome ? st[k] + 1 : 0;
    if (outcome !== 'format' && C.SEARCH_TRANSPORTS.includes(t)) x.s.lastFormat = null;
    return st;
  }

  function onResult(x, ev) {
    const s = x.s;
    const P = x.P;
    const id = String(ev.attemptId ?? '');
    const active = s.attempts[id];
    const attempt = active || s.recent[id];
    if (!attempt || attempt.panelId !== ev.panelId) return;
    const outcome = C.EXECUTOR_OUTCOMES.includes(ev.outcome) ? ev.outcome : 'format';
    const t = attempt.transport;
    x.cmds.push({ type: 'count', transport: t, outcome });
    const job = s.jobs[attempt.jobId];
    const sameEpoch = attempt.epoch === s.epoch;
    const current = !!job && job.attemptId === id && x.now <= attempt.endBy + P.attemptGraceMs;
    if (outcome === 'challenge') x.cmds.push({ type: 'alarm', kind: 'challenge', transport: t });
    if (!current) {
      // Späte Antwort (Regel 4): verworfen; nur ein Sperrbeleg der aktuellen Epoche wirkt.
      if (outcome === 'challenge' && sameEpoch) challengeStop(x, attempt);
      if (active) endAttempt(x, active, 'result', outcome, ev);
      return;
    }
    const isProbe = !!attempt.probe && sameEpoch && s.lock.state === 'probe';
    if (active) endAttempt(x, active, 'result', outcome, ev);
    else if (s.recent[id]?.refunded) {
      // Als nicht gestartet zurückgebucht, aber doch gelaufen: Budget wieder belasten.
      s.starts.push({ at: attempt.grantedAt, kind: attempt.kind, transport: t });
      s.recent[id].refunded = false;
    }
    learnPv(x, job.context?.host, ev.pageVersion);
    const effects = sameEpoch; // alte Epoche: liefern und speichern, Zustand nicht ändern
    const canStop = effects && s.lock.state === 'open';
    // Probe: genau ein Versuch, ohne Entscheidung kein Neuversuch.
    const retry = !isProbe;
    const base = { transport: t, evidence: ev.evidence };
    // Kombi-Seite: nur Sperre und Drosselung wirken auf den Transport; alles
    // andere beendet den Auftrag, ohne Folgen, Abschaltung oder Sperre des
    // Detailwegs zu ändern (eine fremde Seitenvariante darf den Preisvergleich
    // nicht abschalten). Neuversuche macht die Leiste selbst.
    if (job.kind === 'bundle' && outcome !== 'challenge' && outcome !== 'throttled') {
      const ok = outcome === 'ok' || outcome === 'empty';
      finish(x, job, outcome, ok ? { ...base, items: ev.items } : base);
      return;
    }
    // Antwort für einen anderen Artikel (Artikelbindung): der Abrufweg
    // funktioniert, nur die Antwort passt nicht — keine Formatstörung, kein
    // Abschalten des Transports, kein Alarm.
    if (outcome === 'format' && ITEM_MISMATCH.includes(ev.evidence?.code)) {
      if (isProbe) open(x);
      finish(x, job, 'format', base);
      return;
    }
    switch (outcome) {
      case 'ok':
      case 'empty': {
        if (effects) {
          bumpStreak(x, t, outcome);
          const pv = s.pageVersions[job.context?.host];
          if (t === 'json_post' && pv && pv.value === attempt.pageVersion) pv.afterStale = false;
        }
        if (isProbe) open(x);
        // Kontext nach der Antwort anders: kein Speichereintrag.
        if (ev.evidence?.contextChanged !== true) storeCmd(x, job, outcome, ev.items, t);
        finish(x, job, outcome, { ...base, items: ev.items });
        break;
      }
      case 'challenge':
        if (effects) challengeStop(x, attempt);
        finish(x, job, 'challenge', base);
        break;
      case 'throttled': {
        // Von AliExpress geforderte Pause (Retry-After) gilt für alle Abrufe
        // dieser Art, auch für schon wartende; mindestens doppelter Abstand.
        const asked = retryAfterOf(ev.evidence);
        const notBefore = x.now + Math.max(Math.round(2 * rawGap(x, attempt.kind)), asked);
        const stopMs = Math.round(P.cooldownMs / 3);
        let st = null;
        if (effects) {
          st = bumpStreak(x, t, 'throttled');
          s.lock.throttleUntil = Math.max(s.lock.throttleUntil, x.now + P.throttleHoldMs);
          // Gilt für den ganzen Transport: Details und Kombi-Seiten teilen mtop_detail.
          const kinds = t === 'mtop_detail' ? ['detail', 'bundle'] : [attempt.kind];
          for (const kind of kinds) s.gapReadyAt[kind] = Math.max(gapAt(x, kind), notBefore);
        }
        // Neuversuch nur, wenn er noch in die Frist eines Mitlesers passt; die
        // Frist wird dabei nicht verlängert.
        const fits = job.subscribers.some((sub) => sub.deadline > notBefore);
        // Lange geforderte Pause: Stopp auch aus probe (wie eine Abfrage), damit
        // Klicks „gestoppt bis …“ sehen statt still zu warten.
        const longPause = effects && asked >= stopMs && s.lock.state !== 'stopped';
        if ((canStop && st.throttled >= 3) || longPause) {
          stop(x, 'throttled', Math.min(P.cooldownMaxMs, Math.max(stopMs, asked)), attempt);
          finish(x, job, 'throttled', base);
        // Kombi-Seiten wiederholen nie: eine Drosselung beendet das Nachladen.
        } else if (!retry || !fits || job.kind === 'bundle' || !retryOnce(x, job, 'throttled', notBefore)) finish(x, job, 'throttled', base);
        break;
      }
      case 'timeout': {
        const st = effects ? bumpStreak(x, t, 'timeout') : null;
        if (canStop && st.timeout >= 2) stop(x, 'suspect', Math.round(P.cooldownMs / 3), attempt);
        finish(x, job, 'timeout', base);
        break;
      }
      case 'network':
        if (effects) bumpStreak(x, t, 'network');
        if (!retry || !retryOnce(x, job, 'network', x.now)) finish(x, job, 'network', base);
        break;
      case 'login':
        if (effects) bumpStreak(x, t, 'login');
        finish(x, job, 'login', base);
        break;
      default:
        onFormat(x, job, attempt, ev, base, effects, canStop, retry);
    }
  }

  function onFormat(x, job, attempt, ev, base, effects, canStop, retry) {
    const s = x.s;
    const t = attempt.transport;
    const host = job.context?.host;
    // HTTP-500-Bild von T2: gemerkte pageVersion vielleicht veraltet (Regel 11).
    if (ev.evidence?.code === 'page_version' && t === 'json_post' && !attempt.pageVersionAfterStale && !job.retried.includes('page_version')) {
      const pv = s.pageVersions[host];
      if (!pv || pv.value === attempt.pageVersion) s.pageVersions[host] = { value: null, at: x.now, afterStale: true };
      if (!retry) {
        finish(x, job, 'format', base); // Probe: Wert verworfen, aber kein zweiter Versuch
        return;
      }
      job.retried.push('page_version');
      job.forceTransport = 'html_fetch';
      requeue(x, job, 'page_version', x.now);
      return;
    }
    if (effects) {
      const st = bumpStreak(x, t, 'format');
      if (st.format >= 2 && !latched(x, t)) {
        s.offLatched[t] = { cv: x.cfg.configVersion || '-', until: x.now + Math.round(x.P.cooldownMs / 3) };
        x.cmds.push({ type: 'alarm', kind: 'format', transport: t });
      }
      if (C.SEARCH_TRANSPORTS.includes(t)) {
        if (canStop && s.lastFormat && s.lastFormat.transport !== t) stop(x, 'suspect', Math.round(x.P.cooldownMs / 3), attempt);
        else s.lastFormat = { transport: t, at: x.now };
      }
    }
    if (retry && s.lock.state !== 'stopped' && job.kind === 'search' && !job.retried.includes('format')) {
      const other = t === 'json_post' ? 'html_fetch' : 'json_post';
      const switches = s.formatSwitches.filter((at) => at > x.now - HOUR).length;
      if (usable(x, job, other) && switches < x.P.formatSwitchPerHour) {
        job.retried.push('format');
        job.forceTransport = other;
        s.formatSwitches.push(x.now);
        requeue(x, job, 'format', x.now);
        return;
      }
    }
    finish(x, job, 'format', base);
  }

  function handle(x, ev) {
    const s = x.s;
    switch (ev.type) {
      case 'boot':
        for (const p of Object.values(s.panels)) p.connected = false;
        break;
      case 'hello': {
        if (ev.panelId == null) return;
        const panelId = upsertPanel(x, ev);
        for (const a of Array.isArray(ev.attempts) ? ev.attempts : []) {
          const att = s.attempts[a?.attemptId];
          if (att && att.panelId === panelId && a.started && att.startedAt == null) att.startedAt = x.now;
        }
        // Mitleser, die das Panel nicht mehr nennt, hat es selbst beendet.
        const requests = Array.isArray(ev.requests) ? ev.requests : [];
        const listed = new Set(requests.map((r) => String(r?.subId ?? '')));
        for (const job of jobsList(x)) job.subscribers = job.subscribers.filter((sub) => sub.panelId !== panelId || listed.has(sub.subId));
        for (const req of requests) submitRequest(x, panelId, req);
        break;
      }
      case 'submit':
        if (ev.panelId == null) return;
        submitRequest(x, upsertPanel(x, ev), ev.request);
        break;
      case 'cancel': {
        const hit = findSub(x, ev.panelId, String(ev.subId ?? ''));
        if (!hit) return;
        const [sub] = hit.job.subscribers.splice(hit.i, 1);
        x.cmds.push(deliverCmd(x, sub, 'aborted'));
        if (hit.job.state === 'queued' && !hit.job.subscribers.length) delete s.jobs[hit.job.id];
        break;
      }
      case 'started': {
        const att = s.attempts[ev.attemptId];
        if (att && att.panelId === ev.panelId && s.jobs[att.jobId]?.attemptId === att.attemptId && att.startedAt == null) att.startedAt = x.now;
        break;
      }
      case 'not_started': {
        const att = s.attempts[ev.attemptId];
        if (att && att.panelId === ev.panelId) notStarted(x, att, String(ev.reason ?? ''), 'not_started');
        break;
      }
      case 'result':
        onResult(x, ev);
        break;
      case 'disconnect':
        onDisconnect(x, ev.panelId);
        break;
      case 'tab_removed':
        for (const [id, p] of Object.entries(s.panels)) if (p.tabId === ev.tabId) onDisconnect(x, id);
        break;
      case 'visibility':
        if (s.panels[ev.panelId]) s.panels[ev.panelId].visible = !!ev.visible;
        break;
      case 'user_page': {
        const host = String(ev.host ?? '').toLowerCase();
        if (/^([a-z0-9-]+\.)*aliexpress\.com$/.test(host)) learnPv(x, host, ev.pageVersion);
        if (s.lock.state === 'stopped') toProbe(x);
        break;
      }
      case 'visible_challenge':
        if (s.lock.state !== 'stopped') {
          challengeStop(x, null);
          x.cmds.push({ type: 'alarm', kind: 'challenge', transport: null });
        }
        break;
      case 'config': {
        const cv = x.cfg.configVersion || '-';
        for (const t of Object.keys(s.offLatched)) if (s.offLatched[t]?.cv !== cv) delete s.offLatched[t];
        x.forceView = true;
        break;
      }
      default:
        break; // tick und Unbekanntes: nur Fristen und Freigabe
    }
  }

  function cleanup(x) {
    const s = x.s;
    const keep = x.now - KEEP_MS;
    s.starts = s.starts.filter((st) => st.at > x.now - DAY);
    s.formatSwitches = s.formatSwitches.filter((at) => at > x.now - HOUR);
    for (const [id, r] of Object.entries(s.runs)) if (!(r.at > keep)) delete s.runs[id];
    for (const [id, a] of Object.entries(s.recent)) if (!(a.endedAt > keep)) delete s.recent[id];
    for (const job of jobsList(x)) if (job.state === 'queued' && !job.subscribers.length) delete s.jobs[job.id];
    const used = new Set();
    for (const a of Object.values(s.attempts)) used.add(a.panelId);
    for (const job of Object.values(s.jobs)) for (const sub of job.subscribers) used.add(sub.panelId);
    for (const [id, p] of Object.entries(s.panels)) if (!p.connected && !used.has(id) && !((p.seenAt ?? 0) > keep)) delete s.panels[id];
  }

  function signature(s) {
    return JSON.stringify([
      s.epoch, s.lock, s.starts.length, Object.keys(s.attempts),
      Object.values(s.jobs).map((j) => [j.id, j.state, j.subscribers.length]), s.offLatched,
    ]);
  }

  function reduce(state, event, env) {
    const x = makeCtx(state, env, true);
    const before = signature(x.s);
    const ev = event && typeof event === 'object' ? event : { type: 'tick' };
    syncConfigStop(x);
    expire(x);
    handle(x, ev);
    expire(x);
    release(x);
    cleanup(x);
    x.s.at = x.now;
    if (x.forceView || signature(x.s) !== before) x.cmds.push({ type: 'view', panelId: null });
    return { state: x.s, commands: x.cmds };
  }

  // ------------------------------------------------------------ Wecker und Anzeige

  /** Frühester Zeitpunkt nach dem letzten reduce, an dem ein tick etwas ändert. */
  function nextWakeAt(state, env) {
    const x = makeCtx(state, env, false);
    const s = x.s;
    const since = Number(s.at) || 0;
    const times = [];
    const add = (t) => {
      if (Number.isFinite(t) && t > since) times.push(Math.max(t, x.now));
    };
    if (s.lock.state === 'stopped' && s.lock.until != null) add(s.lock.until);
    for (const latch of Object.values(s.offLatched)) add(Number(latch?.until));
    for (const a of Object.values(s.attempts)) add(a.endBy + x.P.attemptGraceMs + 1);
    for (const job of Object.values(s.jobs)) for (const sub of job.subscribers) add(sub.deadline);
    if (!stoppedNow(x) && activeCount(x) < x.P.maxParallel) {
      if (s.lock.state === 'probe') {
        const plan = probeActive(x) ? null : probePlan(x);
        const b = plan ? budgetFreeAt(x, plan.kind, plan.transport) : null;
        if (b != null) add(Math.max(gapAt(x, plan.kind), b));
      } else {
        const waiting = Object.values(s.jobs).filter((j) => j.state === 'queued' && connectedPanelIds(x, j).length);
        const held = extraHeld(waiting);
        for (const job of waiting) {
          if (held(job)) continue;
          const t = transportFor(x, job);
          if (!t) continue;
          const b = budgetFreeAt(x, job.kind, t);
          if (b == null) continue;
          add(Math.max(gapAt(x, job.kind), job.retry?.notBefore ?? 0, b));
        }
      }
    }
    return times.length ? Math.min(...times) : null;
  }

  /**
   * PanelView für ein Panel (panelId null: alle). waitMs: geschätzt bis zum
   * nächsten möglichen Start eines Auftrags dieses Panels (null = unbekannt,
   * z. B. Budget 0 oder Notstopp); waitReason gap | budget | busy | lock | ''.
   * budget-Grenzen mit dem kleinsten scale der eingeschalteten Transporte.
   */
  function view(state, env, panelId = null) {
    const x = makeCtx(state, env, false);
    const s = x.s;
    const mine = (j) => panelId == null || j.subscribers.some((sub) => sub.panelId === panelId);
    const jobs = Object.values(s.jobs).filter(mine);
    const queuedJobs = jobs.filter((j) => j.state === 'queued');
    const lock = x.cfg.stop
      ? { state: 'stopped', reason: 'config_stop', until: null }
      : { state: s.lock.state, reason: s.lock.reason, until: s.lock.state === 'stopped' ? s.lock.until : null };
    let waitMs = 0;
    let waitReason = '';
    if (queuedJobs.length) {
      if (lock.state === 'stopped') {
        waitReason = 'lock';
        waitMs = lock.until != null ? Math.max(0, lock.until - x.now) : null;
      } else if (probeActive(x)) {
        waitReason = 'lock';
        const pa = s.attempts[s.lock.probeAttemptId];
        waitMs = Math.max(0, pa.endBy + x.P.attemptGraceMs - x.now);
      } else {
        let best = null;
        for (const job of queuedJobs) {
          const t = transportFor(x, job);
          if (!t) continue;
          const b = budgetFreeAt(x, job.kind, t);
          const ready = Math.max(gapAt(x, job.kind), job.retry?.notBefore ?? 0);
          const c = b == null
            ? { at: Infinity, reason: 'budget' }
            : { at: Math.max(b, ready, x.now), reason: b > x.now && b >= ready ? 'budget' : ready > x.now ? 'gap' : '' };
          if (!best || c.at < best.at) best = c;
        }
        if (best) {
          waitMs = Number.isFinite(best.at) ? best.at - x.now : null;
          waitReason = best.reason || 'busy';
        }
      }
    }
    const on = C.TRANSPORTS.filter((t) => isOn(x, t));
    const scale = on.length ? Math.min(...on.map((t) => scaleOf(x, t))) : 1;
    const budget = {};
    for (const { ms, name, limit } of limitsAt(x, x.now, scale)) {
      const suffix = name.slice('budget'.length);
      budget[`used${suffix}`] = s.starts.filter((st) => st.at > x.now - ms && st.at <= x.now && st.kind !== 'bundle').length;
      budget[`limit${suffix}`] = limit;
    }
    return {
      lock,
      queued: queuedJobs.length,
      running: jobs.filter((j) => j.state === 'running').length,
      waitMs,
      waitReason,
      budget,
      transports: Object.fromEntries(C.TRANSPORTS.map((t) => [t, isOn(x, t)])),
    };
  }

  const api = Object.freeze({ initialState, reduce, nextWakeAt, view, MAX_GRANTS });
  root.NOCHBILLIGER_FETCH_PLAN = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
