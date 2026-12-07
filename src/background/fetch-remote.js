// Konfiguration vom Suchdienst und Meldungen an den Suchdienst für den Abrufplaner
// (Bauvertrag der Browser-Suche, Abschnitt 6). Spricht nur mit SEARCH_SERVICE_URL:
// - GET /config?v=<Version> mit If-None-Match (gespeicherter ETag).
//   304 → nichts; 200 → readPiConfig; ungültig → verworfen, alte Werte bleiben.
//   Gleiche configVersion → verworfen (keine Rückschritte). Stopp-Riegel:
//   fetchStopLatched = true, sobald eine Konfiguration stop: true bringt;
//   aufgehoben nur durch eine andere (neuere) configVersion mit stop: false.
//   Neue configVersion → onConfig() (der Planer reiht Ereignis config ein).
//   Not-Aus je Funktion (features) und Erkennungslisten (rules) liegen getrennt unter
//   KEYS.FEATURES ({ configVersion, features, rules }) für die Seitenskripte (feature.js);
//   sie gelten, bis eine neuere Konfiguration sie ändert, auch nach validUntil.
// - Abholen: mit offenen Aufträgen alle configActiveMs (±20 %), im Leerlauf
//   configIdleMs (Alarm fetch-config), beim ersten Auftrag nach mehr als
//   configActiveMs ohne Versuch. Frist 5 s; nach Fehlern wachsend 5 min → 1 h → 6 h
//   (±20 %), damit ein ausgefallener Suchdienst nicht von allen Geräten im Takt gefragt wird.
// - allowed(): Hauptschalter der Erweiterung. Aus = weder Abruf noch Meldung.
// - reportAllowed(): Zustimmung (Teilen an). Zählungen und Alarme beschreiben besuchte Seiten:
//   ohne sie geht kein /signal hinaus (die Konfiguration schon).
// - POST /signal: je Stunde eine Zählung (beim ersten Ereignis der neuen
//   Stunde; bei Fehler einmal später erneut, dann verworfen) und sofort ein
//   Alarm. Nur täglich wechselnde Zufallskennung (fetchSignalId, 24 h), Version,
//   configVersion, Kontoart (angemeldet ja/nein), Host, Transporte und Ergebnisarten —
//   keine dauerhafte Gerätekennung, Suchtexte, Titel, Artikelnummern oder Adressen.
//
// Alle Lese-Ändern-Schreiben-Schritte in chrome.storage.local laufen über eine
// eigene Kette; Netzwerk läuft außerhalb, damit sie nie 5 s blockiert.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_FETCH_REMOTE); Tests holen es per require.

(function (root) {
  const KEYS = Object.freeze({
    CONFIG: 'fetchPiConfig', // readPiConfig-Ergebnis der zuletzt angenommenen Konfiguration
    META: 'fetchConfigMeta', // { etag, attemptAt, okAt, failed, mode, nextAt }
    STOP: 'fetchStopLatched', // true = Notstopp gespeichert
    DEVICE: 'fetchDeviceId', // lokale Zufallskennung für rolloutBucket (verlässt das Gerät nicht)
    SIGNAL_ID: 'fetchSignalId', // { id, until } täglich wechselnde Zufallskennung für POST /signal
    COUNTERS: 'fetchCounters', // { hour, host, loggedIn, configVersion, trial, transports, runs? }
    PENDING: 'fetchCountPending', // [{ payload, tries, dueAt }] noch nicht zugestellte Zählungen
    FEATURES: 'featureConfig', // { configVersion, features, rules } für die Seitenskripte
  });
  const MIN = 60 * 1000;
  const FAILURE_STEPS = Object.freeze([5 * MIN, 60 * MIN, 6 * 60 * MIN]); // Abstand nach 1., 2., 3.+ Fehler
  const CONFIG_ALARM = 'fetch-config';
  const HOUR = 60 * 60 * 1000;
  const SIGNAL_ID_TTL_MS = 24 * HOUR; // reicht für das 6-h-Flottenfenster, wechselt an einer Stundengrenze
  const PENDING_VERSION = 2; // verwirft ältere Einträge (vor 0.2.130), die noch fetchDeviceId trugen
  const TIMEOUT_MS = 5000;
  const COUNT_RETRY_MS = 10 * 60 * 1000;
  const COUNT_TRIES = 2; // erster Versuch + einmal später
  const PENDING_MAX = 3;
  const ALARM_KINDS = Object.freeze(['challenge', 'format']);
  const RUN_FAILURES = Object.freeze(['blocked', 'budget', 'error']); // gescheiterte Suchläufe
  const DEVICE_ID = /^[A-Za-z0-9-]{8,64}$/;
  const LOGGED_IN = /^a[0-9a-f]{8,16}$/;

  const loadContracts = () => root.NOCHBILLIGER_FETCH_CONTRACTS
    || (typeof module === 'object' && typeof require === 'function' ? require('../../../../shared/zack-billiger/fetch-contracts.js') : null);

  const hourOf = (t) => Math.floor(t / HOUR) * HOUR;

  function timeoutSignal(ms) {
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms);
    const controller = new AbortController();
    setTimeout(() => controller.abort(), ms);
    return controller.signal;
  }

  function defaultUUID() {
    if (root.crypto?.randomUUID) return root.crypto.randomUUID();
    const bytes = new Uint8Array(16);
    root.crypto.getRandomValues(bytes);
    // Gleiche Form wie randomUUID (Version 4): der Suchdienst nimmt nur UUIDs an.
    bytes[6] = (bytes[6] & 0x0f) | 0x40;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    const hex = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
    return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  }

  /**
   * chrome: storage.local, alarms (optional), runtime.getManifest.
   * fetch: Netzwerkfunktion; serviceUrl: SEARCH_SERVICE_URL (leer = nichts senden).
   */
  function createFetchRemote({
    chrome, contracts = loadContracts(), fetch: fetchFn, serviceUrl = '', now = Date.now, random = Math.random,
    randomUUID = defaultUUID, version = null, onConfig = null, timeoutMs = TIMEOUT_MS, log = (...a) => console.warn(...a),
    allowed = () => true, reportAllowed = allowed,
  } = {}) {
    if (!chrome?.storage?.local) throw new TypeError('createFetchRemote braucht chrome.storage.local');
    if (!contracts) throw new TypeError('createFetchRemote braucht fetch-contracts.js');
    const T = new Set(contracts.TRANSPORTS);
    const O = new Set(contracts.OUTCOMES);
    let configListener = typeof onConfig === 'function' ? onConfig : null;
    let params = contracts.defaultParams();
    let chain = Promise.resolve();
    let inflight = null;
    let alarmAt = null;
    const sending = new Set(); // Stunden, deren Zählung gerade unterwegs ist

    const serial = (fn) => {
      const run = chain.then(fn);
      chain = run.catch(() => {});
      return run;
    };
    const get = (keys) => chrome.storage.local.get(keys);
    const set = (values) => chrome.storage.local.set(values);
    const remove = (keys) => (typeof chrome.storage.local.remove === 'function' ? chrome.storage.local.remove(keys) : Promise.resolve());
    const appVersion = () => String(version ?? chrome.runtime?.getManifest?.()?.version ?? '');

    // ------------------------------------------------------------ Gerät und Eingaben

    async function deviceIdLocked() {
      const s = await get([KEYS.DEVICE]);
      let id = s[KEYS.DEVICE];
      if (typeof id !== 'string' || !DEVICE_ID.test(id)) {
        id = String(randomUUID());
        await set({ [KEYS.DEVICE]: id });
      }
      return id;
    }

    /** Zufällige Kennung für /signal (wechselt an einer Stundengrenze nach 24 h); die lokale Gerätekennung geht nie hinaus. */
    async function signalIdLocked(at = now()) {
      const h = hourOf(at);
      const s = await get([KEYS.SIGNAL_ID]);
      const cur = s[KEYS.SIGNAL_ID];
      if (cur && typeof cur === 'object' && typeof cur.id === 'string' && DEVICE_ID.test(cur.id)
        && Number.isFinite(cur.until) && cur.until > h && cur.until <= h + SIGNAL_ID_TTL_MS) {
        return cur.id;
      }
      const next = { id: String(randomUUID()), until: h + SIGNAL_ID_TTL_MS };
      await set({ [KEYS.SIGNAL_ID]: next });
      return next.id;
    }

    /** Eingaben für effectiveConfig: { pi, stopLatched, deviceId, bucket }. */
    function inputs() {
      return serial(async () => {
        const deviceId = await deviceIdLocked();
        const s = await get([KEYS.CONFIG, KEYS.STOP]);
        return {
          pi: contracts.readPiConfig(s[KEYS.CONFIG]),
          stopLatched: s[KEYS.STOP] === true,
          deviceId,
          bucket: contracts.rolloutBucket(deviceId),
        };
      });
    }

    // ------------------------------------------------------------ Konfiguration

    async function readMeta() {
      const meta = (await get([KEYS.META]))[KEYS.META];
      return meta && typeof meta === 'object' ? { ...meta } : {};
    }

    const jitter = (ms) => Math.round(ms * (0.8 + 0.4 * random()));
    function interval(meta) {
      if (meta.failed) return jitter(FAILURE_STEPS[Math.min(Math.max(1, meta.failures || 1), FAILURE_STEPS.length) - 1]);
      if (meta.mode === 'active') return jitter(params.configActiveMs);
      return params.configIdleMs;
    }

    const isAllowed = async () => {
      try { return (await allowed()) !== false; } catch { return false; }
    };
    const featureConfig = (cfg) => ({ configVersion: cfg.configVersion, features: cfg.features || {}, rules: cfg.rules || {} });

    function setAlarm(when) {
      if (!Number.isFinite(when) || !chrome.alarms?.create) return;
      const at = Math.max(when, now() + 1000);
      if (alarmAt === at) return;
      alarmAt = at;
      Promise.resolve(chrome.alarms.create(CONFIG_ALARM, { when: at })).catch((err) => log('[Zack billiger] Alarm fetch-config:', err));
    }

    const isReportAllowed = async () => {
      try { return (await allowed()) !== false && (await reportAllowed()) !== false; } catch { return false; }
    };

    async function post(path, body) {
      if (!serviceUrl || typeof fetchFn !== 'function' || !(await isReportAllowed())) return false;
      try {
        const res = await fetchFn(`${serviceUrl}${path}`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'omit',
          signal: timeoutSignal(timeoutMs),
        });
        return !!res?.ok;
      } catch {
        return false;
      }
    }

    // Neue gültige Konfiguration übernehmen. Rückgabe: 'updated' | 'unchanged' | 'stale' (ältere Version).
    function apply(cfg, etag) {
      return serial(async () => {
        const s = await get([KEYS.CONFIG, KEYS.STOP, KEYS.FEATURES]);
        const prev = contracts.readPiConfig(s[KEYS.CONFIG]);
        const meta = await readMeta();
        // Gültigkeitsdauer merken: eine spätere 304-Antwort bestätigt die Werte und verlängert sie um so viel.
        meta.validFor = Math.max(0, cfg.validUntil - now());
        // Keine Rückschritte: eine ältere Version wird verworfen — nur ein
        // Stopp darin gilt trotzdem (bremsen ja, lockern nie). configVersion des
        // Suchdienst: "<ms der Änderung, 13 Stellen>-<Hash>", als Text der Zeit nach sortierbar.
        if (prev && cfg.configVersion < prev.configVersion) {
          if (cfg.stop && !s[KEYS.STOP]) await set({ [KEYS.STOP]: true });
          return 'stale';
        }
        // Dieselbe Version ändert nichts (auch nicht den Stopp), sie verlängert nur die Gültigkeit.
        // Ausnahme: Freigaben und Listen dieser Version fehlen noch (gespeichert von einer Fassung,
        // die sie nicht kannte).
        if (prev && prev.configVersion === cfg.configVersion) {
          const values = { [KEYS.CONFIG]: { ...s[KEYS.CONFIG], validUntil: Math.max(prev.validUntil, cfg.validUntil) }, [KEYS.META]: meta };
          if (s[KEYS.FEATURES]?.configVersion !== cfg.configVersion) values[KEYS.FEATURES] = featureConfig(cfg);
          await set(values);
          return 'unchanged';
        }
        meta.etag = typeof etag === 'string' && etag ? etag.slice(0, 200) : cfg.configVersion;
        // Der Riegel fällt nur mit einer anderen Version, die selbst kein stop hat.
        await set({ [KEYS.CONFIG]: cfg, [KEYS.STOP]: cfg.stop === true, [KEYS.META]: meta, [KEYS.FEATURES]: featureConfig(cfg) });
        return 'updated';
      });
    }

    /**
     * 304: die gespeicherten Werte gelten weiter — Gültigkeit ab jetzt um die
     * zuletzt gemeldete Dauer verlängern (sonst fielen unveränderte Werte des Suchdiensts
     * nach validUntil auf die Vorgaben zurück, obwohl der Suchdienst sie bestätigt).
     */
    function revalidate(at) {
      return serial(async () => {
        const s = await get([KEYS.CONFIG]);
        const meta = await readMeta();
        const stored = s[KEYS.CONFIG];
        if (stored && Number.isFinite(meta.validFor) && meta.validFor > 0) {
          await set({ [KEYS.CONFIG]: { ...stored, validUntil: Math.max(Number(stored.validUntil) || 0, at + meta.validFor) } });
        }
        return 'unchanged';
      });
    }

    /**
     * Konfiguration jetzt holen (höchstens eine Abholung gleichzeitig).
     * Rückgabe: 'updated' | 'unchanged' | 'stale' | 'invalid' | 'error' | 'off'.
     */
    function fetchConfig() {
      if (!serviceUrl || typeof fetchFn !== 'function') return Promise.resolve('off');
      if (inflight) return inflight;
      inflight = (async () => {
        if (!(await isAllowed())) return 'off';
        const startedAt = now();
        const before = await serial(async () => {
          const s = await get([KEYS.CONFIG, KEYS.FEATURES]);
          const meta = await readMeta();
          meta.attemptAt = startedAt;
          await set({ [KEYS.META]: meta });
          const pi = contracts.readPiConfig(s[KEYS.CONFIG]);
          // Ohne Freigaben und Listen zur gespeicherten Version hilft 304 nicht: neu holen.
          return { pi, etag: pi && s[KEYS.FEATURES]?.configVersion === pi.configVersion ? meta.etag : null };
        });
        let outcome = 'error';
        try {
          const version = appVersion();
          const url = version ? `${serviceUrl}/config?v=${encodeURIComponent(version)}` : `${serviceUrl}/config`;
          // ETag nur zusammen mit einer gespeicherten Konfiguration: ohne sie hilft 304 nicht.
          const headers = before.pi && before.etag ? { 'If-None-Match': before.etag } : {};
          const res = await fetchFn(url, { headers, credentials: 'omit', cache: 'no-store', signal: timeoutSignal(timeoutMs) });
          if (res?.status === 304) outcome = before.pi ? await revalidate(startedAt) : 'error';
          else if (res?.ok) {
            const cfg = contracts.readPiConfig(await res.json());
            outcome = cfg ? await apply(cfg, res.headers?.get?.('etag')) : 'invalid';
          }
        } catch {
          outcome = 'error';
        }
        await serial(async () => {
          const meta = await readMeta();
          meta.failed = outcome === 'error' || outcome === 'invalid';
          meta.failures = meta.failed ? (meta.failures || 0) + 1 : 0;
          if (!meta.failed) meta.okAt = startedAt;
          meta.nextAt = (meta.attemptAt || startedAt) + interval(meta);
          await set({ [KEYS.META]: meta });
          setAlarm(meta.nextAt);
        });
        if ((outcome === 'updated' || outcome === 'stale') && configListener) {
          try { configListener(); } catch (err) { log('[Zack billiger] onConfig:', err); }
        }
        return outcome;
      })().finally(() => { inflight = null; });
      return inflight;
    }

    /**
     * Nach jedem Ereignis: Abholtakt nach Zustand (active = Aufträge offen).
     * Ist der nächste Termin schon vorbei, wird sofort geholt.
     */
    function schedule({ active = false, params: p = null } = {}) {
      if (p) params = p;
      const mode = active ? 'active' : 'idle';
      return serial(async () => {
        const meta = await readMeta();
        if (meta.mode !== mode || !Number.isFinite(meta.nextAt)) {
          meta.mode = mode;
          meta.nextAt = (meta.attemptAt || 0) + interval(meta);
          await set({ [KEYS.META]: meta });
        }
        return meta.nextAt;
      }).then((nextAt) => {
        if (nextAt <= now()) return fetchConfig();
        setAlarm(nextAt);
        return null;
      });
    }

    /** Beim Auftrag: länger als configActiveMs kein Versuch → jetzt holen (nicht abwarten); nach Fehlern erst zum Termin. */
    function maybeFetch(p = null) {
      if (p) params = p;
      return serial(readMeta).then((meta) => {
        const due = meta.failed ? now() >= (meta.nextAt || 0) : now() - (meta.attemptAt || 0) > params.configActiveMs;
        return due ? fetchConfig() : null;
      });
    }

    function onAlarm(alarm) {
      if (alarm?.name !== CONFIG_ALARM) return Promise.resolve(null);
      alarmAt = null;
      return fetchConfig();
    }

    // ------------------------------------------------------------ Stundenzählung

    const emptyCounters = (t, signalId = '') => ({ hour: hourOf(t), signalId, host: '', loggedIn: null, configVersion: '', transports: {} });
    const hasSignalId = (counters) => typeof counters?.signalId === 'string' && DEVICE_ID.test(counters.signalId);

    // Zähler der laufenden Stunde; ohne Einwilligung oder bei pausiertem Hauptschalter wird nichts
    // erfasst oder eingereiht (gelöscht wird nur explizit beim Widerruf über clearSignals).
    // Eine abgelaufene Stunde mit eigener Signal-Kennung wandert in PENDING; Alt-Zähler ohne
    // gültige signalId (vor 0.2.130) werden verworfen.
    async function currentCountersLocked(t) {
      if (!(await isReportAllowed())) return null;
      const s = await get([KEYS.COUNTERS, KEYS.PENDING]);
      const counters = s[KEYS.COUNTERS];
      if (counters && typeof counters === 'object' && counters.hour === hourOf(t) && hasSignalId(counters)) {
        return counters;
      }
      const fresh = emptyCounters(t, await signalIdLocked(t));
      const values = { [KEYS.COUNTERS]: fresh };
      const hasRuns = counters?.runs?.total > 0;
      const existing = Array.isArray(s[KEYS.PENDING]) ? s[KEYS.PENDING] : [];
      const pending = existing.filter((e) => e?.v === PENDING_VERSION);
      if (pending.length !== existing.length) values[KEYS.PENDING] = pending;
      if (counters && typeof counters === 'object' && hasSignalId(counters)
        && (Object.keys(counters.transports || {}).length || hasRuns) && counters.hour < hourOf(t)) {
        const payload = {
          kind: 'count',
          deviceId: counters.signalId,
          hour: counters.hour,
          version: appVersion(),
          configVersion: String(counters.configVersion || ''),
          trial: counters.trial === true,
          loggedIn: typeof counters.loggedIn === 'boolean' ? counters.loggedIn : null,
          host: String(counters.host || ''),
          transports: counters.transports || {},
        };
        if (hasRuns) payload.runs = counters.runs;
        values[KEYS.PENDING] = [...pending, { v: PENDING_VERSION, payload, tries: 0, dueAt: t }].slice(-PENDING_MAX);
      }
      await set(values);
      return fresh;
    }

    async function flushPending(t) {
      const due = await serial(async () => {
        const raw = (await get([KEYS.PENDING]))[KEYS.PENDING];
        const list = Array.isArray(raw) ? raw : [];
        // Einträge aus Fassungen vor PENDING_VERSION (trugen fetchDeviceId) still verwerfen.
        const valid = list.filter((e) => e?.v === PENDING_VERSION);
        if (valid.length !== list.length) await set({ [KEYS.PENDING]: valid });
        if (!(await isReportAllowed())) return [];
        return valid.filter((e) => e.dueAt <= t && !sending.has(e.payload.hour));
      });
      await Promise.all(due.map(async (entry) => {
        const hour = entry.payload.hour;
        sending.add(hour);
        try {
          const ok = await post('/signal', entry.payload);
          await serial(async () => {
            const list = (await get([KEYS.PENDING]))[KEYS.PENDING];
            const next = [];
            for (const e of Array.isArray(list) ? list : []) {
              if (e?.v !== PENDING_VERSION) continue;
              if (e.payload.hour !== hour) { next.push(e); continue; }
              if (ok) continue; // zugestellt
              const tries = (e.tries || 0) + 1;
              if (tries < COUNT_TRIES) next.push({ ...e, tries, dueAt: now() + COUNT_RETRY_MS }); // sonst verworfen
            }
            await set({ [KEYS.PENDING]: next });
          });
        } finally {
          sending.delete(hour);
        }
      }));
    }

    /** Bei jedem Ereignis des Planers: Stundenwechsel erkennen und fällige Zählungen senden. */
    function onEvent(t = now()) {
      return serial(() => currentCountersLocked(t)).then(() => flushPending(t));
    }

    /** Kontext des letzten Auftrags (Host, angemeldet ja/nein) für die Zählung. */
    function noteContext(context) {
      const t = now();
      return serial(async () => {
        const counters = await currentCountersLocked(t);
        if (!counters) return false;
        counters.host = String(context?.host || '').slice(0, 100);
        // Kontoart: angemeldet (true), Gast (false), unbekannt (null).
        const account = String(context?.account || '');
        counters.loggedIn = LOGGED_IN.test(account) ? true : account === 'guest' ? false : null;
        await set({ [KEYS.COUNTERS]: counters });
        return true;
      });
    }

    /**
     * count-Befehl des Planers: ein Abruf über transport mit Ergebnisart outcome;
     * trial: mit Versuchswerten der gestaffelten Einführung.
     */
    function count(transport, outcome, configVersion = '', trial = false) {
      if (!T.has(transport) || !O.has(outcome)) return Promise.resolve(false);
      const t = now();
      return serial(async () => {
        const counters = await currentCountersLocked(t);
        if (!counters) return false;
        const entry = counters.transports[transport] || { fetches: 0, outcomes: {} };
        entry.fetches += 1;
        entry.outcomes[outcome] = (entry.outcomes[outcome] || 0) + 1;
        counters.transports[transport] = entry;
        counters.configVersion = String(configVersion || '').slice(0, 64);
        if (trial === true) counters.trial = true;
        await set({ [KEYS.COUNTERS]: counters });
        return true;
      });
    }

    /**
     * Ende eines Suchlaufs (Klick) für die Stundenzählung (Suchläufe
     * gesamt und gescheitert). failed: null (gelungen) | 'blocked' | 'budget' | 'error'.
     */
    function countRun(failed = null) {
      if (failed !== null && !RUN_FAILURES.includes(failed)) return Promise.resolve(false);
      const t = now();
      return serial(async () => {
        const counters = await currentCountersLocked(t);
        if (!counters) return false;
        const runs = counters.runs || { total: 0, failed: { blocked: 0, budget: 0, error: 0 } };
        runs.total += 1;
        if (failed) runs.failed[failed] += 1;
        counters.runs = runs;
        await set({ [KEYS.COUNTERS]: counters });
        return true;
      });
    }

    /**
     * alarm-Befehl: sofort melden. transport null = sichtbare Abfrage auf der
     * Seite, keinem Transport zuzuordnen. Rückgabe: true, wenn zugestellt.
     */
    async function sendAlarm({ kind, transport = null } = {}) {
      if (!ALARM_KINDS.includes(kind) || (transport !== null && !T.has(transport))) return false;
      if (!serviceUrl || typeof fetchFn !== 'function' || !(await isReportAllowed())) return false;
      const deviceId = await serial(async () => {
        if (!(await isReportAllowed())) return null;
        return signalIdLocked(now());
      });
      if (!deviceId) return false;
      return post('/signal', { kind: 'alarm', deviceId, version: appVersion(), transport, alarm: kind });
    }

    /** Teilen aus: wartende Zählungen und die laufende Signal-Kennung verwerfen. */
    function clearSignals() {
      return serial(() => remove([KEYS.PENDING, KEYS.COUNTERS, KEYS.SIGNAL_ID]));
    }

    return {
      CONFIG_ALARM,
      KEYS,
      inputs,
      fetchConfig,
      schedule,
      maybeFetch,
      onAlarm,
      onEvent,
      noteContext,
      count,
      countRun,
      sendAlarm,
      clearSignals,
      setOnConfig(fn) { configListener = typeof fn === 'function' ? fn : null; },
    };
  }

  const api = Object.freeze({ createFetchRemote, KEYS, CONFIG_ALARM, hourOf });
  root.NOCHBILLIGER_FETCH_REMOTE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
