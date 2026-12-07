// Verträge der Browser-Suche: Auftrag, Versuch, Ergebnisarten, Sperrzustand, Parameter mit
// eingebauten Bereichen, Konfiguration des Suchdienstes, Schlüssel der beiden Speicher und die
// Zuordnung Ergebnisart -> status für searchPage / readDetail. Reine Daten und Funktionen,
// kein Seiten-, Speicher- oder Netzwerkzugriff.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_FETCH_CONTRACTS); Node-Tests
// holen es per require.

(function (root) {
  // Speicher-Schema des Planerzustands und der beiden Speicher; nach einem
  // Wechsel gelten alte Einträge nicht mehr.
  const STATE_VERSION = 1;
  const STORE_SCHEMA = 1;
  // Schema der Konfiguration vom Suchdienst (GET /config); unbekannte werden verworfen.
  const CONFIG_SCHEMA = 1;

  // bundle: eine Seite einer Kombi-Knaller-Kategorie (campaign.data über die
  // Bibliothek der Seite). Läuft über denselben mtop-Weg wie detail und damit
  // über dessen Transport (Sperren, Zählung, Abschaltung durch den Suchdienst).
  const KINDS = Object.freeze(['search', 'detail', 'bundle']);
  const SORTS = Object.freeze(['default', 'price_asc']);
  const PRIORITIES = Object.freeze(['first', 'finalist', 'search', 'extra']);
  const TRANSPORTS = Object.freeze(['html_fetch', 'json_post', 'mtop_detail']);
  const SEARCH_TRANSPORTS = Object.freeze(['html_fetch', 'json_post']);
  const LOCK_STATES = Object.freeze(['open', 'stopped', 'probe']);
  const MAX_PAGE = 5;
  const MAX_BUNDLE_PAGE = 60;
  // Eigenes Budget der Kombi-Seiten (Seiten je Fenster). Sie zählen nicht gegen
  // das gemeinsame Budget, damit Nachladen im Hintergrund den Preisvergleich
  // nicht ausbremst. Fest in der Erweiterung, nicht vom Suchdienst einstellbar;
  // dessen Skalierung von mtop_detail, Sperren und der Not-Aus kombiFeed gelten trotzdem.
  // Ruhiges Tempo: ein Besuch lädt höchstens SWEEP_PAGES Seiten (bundle-deals.js), eine
  // Stunde höchstens zwei Besuche, ein Tag höchstens sechs. Schon ein frisches Profil sah
  // nach zwei Seitenaufrufen eine Sicherheitsabfrage; deshalb lieber zu wenig als zu viel.
  const BUNDLE_BUDGET = Object.freeze({ budget10m: 20, budget1h: 40, budget24h: 120 });
  // Abstand zwischen zwei Kombi-Seiten in ms (von–bis, zufällig dazwischen), länger als bei
  // der Suche: das Nachladen hat keine Eile und belastet die Seite nicht mehr als langsames Blättern.
  const BUNDLE_GAP_MS = Object.freeze([6000, 10000]);
  // Zeichen JSON: Parameter einer Kombi-Seite. Die Seite schickt je Kategorie
  // ihre vollständige reqExt (rund 8000 Zeichen) mit.
  const BUNDLE_PARAMS_MAX = 24576;
  const BUNDLE_PATH_RE = /^\/ssr\/\d{1,12}\/BundleDeals[A-Za-z0-9_-]{0,48}$/;
  const BUNDLE_RESOURCE_RE = /^[\w.:-]{1,64}$/;

  // Ergebnisarten. Jeder Auftrag endet für jeden Mitleser mit genau einer davon.
  const OUTCOMES = Object.freeze([
    'ok', 'empty', 'challenge', 'throttled', 'login', 'timeout', 'format', 'network',
    'stopped', 'skipped', 'aborted',
  ]);
  // Ergebnisarten, die ein Ausführer melden darf (die anderen vergibt der Planer).
  const EXECUTOR_OUTCOMES = Object.freeze(['ok', 'empty', 'challenge', 'throttled', 'login', 'timeout', 'format', 'network']);

  /** status für die Suche: ok | blocked | error. */
  function searchStatus(outcome) {
    if (outcome === 'ok' || outcome === 'empty') return 'ok';
    if (outcome === 'challenge' || outcome === 'stopped') return 'blocked';
    return 'error';
  }

  /**
   * status für readDetail: ok | gone | blocked | timeout | error.
   * gone kommt aus der Lesung selbst (outcome ok, items.status "gone").
   */
  function detailStatus(outcome, items) {
    if (outcome === 'ok') return items?.status === 'gone' ? 'gone' : items?.status === 'ok' ? 'ok' : 'error';
    if (outcome === 'challenge' || outcome === 'stopped') return 'blocked';
    if (outcome === 'timeout') return 'timeout';
    return 'error';
  }

  // ------------------------------------------------------------ Parameter

  // Vorgabe und eingebauter Bereich je Wert. Bereiche sind die Grenze, über die auch der
  // Suchdienst nicht hinaus darf; innerhalb davon kann er bremsen und auch beschleunigen (etwa
  // höhere Budgets oder kürzere Abstände bis zum Bereichsrand), darüber hinaus nicht.
  // [min, max] bei Zahlen; Paare ([von, bis]) haben je Ende denselben Bereich.
  // strict: welche Richtung strenger ist ('min' = kleiner, 'max' = größer) — nach Ablauf
  // einer Konfiguration des Suchdienstes bleibt bei diesen Werten der strengere.
  const MIN = 60 * 1000;
  const HOUR = 60 * MIN;
  const PARAMS = Object.freeze({
    // Zwei laufende Abrufe und Abstände am unteren Rand des Bereichs: feste Pausen bremsten jeden
    // Lauf um viele Sekunden. Gebremst wird nach tatsächlichen Signalen (throttled, Retry-After,
    // Sperrverdacht: doppelter Abstand bzw. Stopp); der Suchdienst kann die Werte jederzeit für
    // alle strenger setzen.
    maxParallel: { value: 2, range: [1, 2], strict: 'min' },
    searchGapMs: { value: [800, 1200], range: [800, 60000], strict: 'max' },
    detailGapMs: { value: [250, 500], range: [250, 60000], strict: 'max' },
    budget10m: { value: 30, range: [0, 60], strict: 'min' },
    budget1h: { value: 90, range: [0, 180], strict: 'min' },
    budget24h: { value: 400, range: [0, 800], strict: 'min' },
    searchTimeoutMs: { value: 8000, range: [3000, 20000] },
    // Nicht unter der festen Frist der Brücke (7,5 s): sonst liefe die Lesung über endBy hinaus weiter.
    detailTimeoutMs: { value: 7500, range: [7500, 20000] },
    grantTtlMs: { value: 3000, range: [1000, 10000] },
    attemptGraceMs: { value: 2000, range: [500, 10000] },
    formatSwitchPerHour: { value: 3, range: [0, 10], strict: 'min' },
    maxResponseBytes: { value: 3 * 1024 * 1024, range: [256 * 1024, 8 * 1024 * 1024] },
    panelTickMs: { value: 20000, range: [5000, 25000] },
    cooldownMs: { value: 30 * MIN, range: [5 * MIN, 24 * HOUR], strict: 'max' },
    cooldownMaxMs: { value: 4 * HOUR, range: [30 * MIN, 48 * HOUR], strict: 'max' },
    afterBlockHoldMs: { value: 60 * MIN, range: [0, 24 * HOUR], strict: 'max' },
    throttleHoldMs: { value: 10 * MIN, range: [0, 6 * HOUR], strict: 'max' },
    candidateTtlMs: { value: 24 * HOUR, range: [0, 72 * HOUR] },
    emptyTtlMs: { value: 1 * HOUR, range: [0, 24 * HOUR] },
    priceTtlMs: { value: 15 * MIN, range: [0, 60 * MIN] },
    configActiveMs: { value: 5 * MIN, range: [1 * MIN, 60 * MIN] },
    configIdleMs: { value: 6 * HOUR, range: [15 * MIN, 48 * HOUR] },
  });

  // Flottenwerte gelten nur im Suchdienst; sie stehen hier, damit die Grenzen der Browser-Suche
  // an einer Stelle liegen.
  const FLEET_PARAMS = Object.freeze({
    fleetWindowMs: 6 * HOUR,
    fleetMinSample: 2000,
    fleetMinDevices: 50,
    fleetCompareMinSample: 5000,
    // Anteile betroffener Geräte, nicht je 1000 Abrufe; Stufen nur mit eingeschalteter
    // Automatik (auto.scale in der Betriebskonfiguration, Vorgabe aus).
    fleetDeviceLimit: 0.02, // Alarm an den Betrieb
    fleetChallengeLimit: 0.05, // eine Stufe herunter
    fleetRecoverLimit: 0.02, // zwei Fenster darunter: eine Stufe hinauf
    fleetAlarmBurst: 20, // Alarme in fleetAlarmWindowMs
    fleetAlarmWindowMs: 10 * MIN,
    rolloutHoldMs: 24 * HOUR,
    rolloutStages: [1, 5, 25, 100],
    scaleStages: [1, 0.5, 0.25],
  });

  const DEFAULT_TRANSPORTS = Object.freeze({ html_fetch: true, json_post: false, mtop_detail: true });

  // ------------------------------------------------------------ Funktionen und Erkennungslisten

  // Funktionen der Seitenskripte (Namen wie bei ihrer Registrierung im Seitenskript).
  // Der Suchdienst kann jede einzeln pausieren (false); fehlt sie, gilt sie als frei.
  // compareSearch ist keine eigene Seitenfunktion: die Browsersuche des Preisvergleichs. Sie gilt
  // nur mit der Zusage des Suchdienstes (true); false ist sein Not-Aus (compare-run.js meldet sie
  // dann nicht an, der Suchdienst vergibt keine Aufgabe).
  const FEATURES = Object.freeze(['kombiHide', 'kombiBridge', 'readAlong', 'bundleShortcuts', 'userPage', 'popupBlocker', 'cleanMode', 'couponCodes', 'cartSelectAll', 'priceTotal', 'bundleBar', 'kombiFeed', 'compareSearch']);

  // Erkennungslisten vom Suchdienst: nur Daten, die die eingebauten Listen ergänzen (nie ersetzen;
  // ersetzt werden nur couponPage und importFees je Land).
  // Je Liste Höchstzahl und Form eines Eintrags; was nicht passt, fällt weg.
  // eslint-disable-next-line no-control-regex
  const LABEL_RE = /^[^\u0000-\u001f<>]{1,40}$/;
  const RULE_LISTS = Object.freeze({
    adLabels: { max: 100, re: LABEL_RE }, // Werbekennzeichnung, ganzer Text („Gesponsert“)
    bundleLabels: { max: 50, re: LABEL_RE }, // Kombi-Aufkleber, ganzer Text („Combo Blast“)
    // Pfad des Kombi-Kanals; nur /ssr/<Zahl>[/<Seite>], damit kein Eintrag normale Artikel trifft.
    bundlePaths: { max: 20, re: /^\/ssr\/\d{1,12}(?:\/[A-Za-z0-9_-]{1,48})?$/ },
    badgeImages: { max: 50, re: /^[A-Za-z0-9]{20,64}$/ }, // Bildkennung (/kf/<Kennung>) eines Werbe-Aufklebers
    quietPaths: { max: 50, re: /^\/[A-Za-z0-9_./-]{2,99}$/ }, // Pfadanfang, auf dem Pop-up-Blocker und Mitlesen ruhen
    // Teil des Steuerhinweises der Produktseite, der sagt: Einfuhrabgaben kommen an der Kasse hinzu.
    dutyDueLabels: { max: 20, re: LABEL_RE },
  });
  // Einfuhrabgabe je Lieferland ({ DE: { amount, currency } }); ersetzt den eingebauten Wert,
  // amount 0 schaltet das Land ab.
  const IMPORT_FEES_MAX = 40;
  const IMPORT_FEE_MAX = 50;
  const COUPON_PAGE_MAX = 500;

  /** { <Funktion>: true | false } — nur bekannte Namen mit echtem Wahrheitswert. */
  function readFeatures(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const name of FEATURES) if (typeof raw[name] === 'boolean') out[name] = raw[name];
    return out;
  }

  // Gutschein-Aktionsseite: nur die Shop-Seite selbst (www oder Länder-Subdomain wie de.),
  // nie Kurzlinks, Affiliate- oder Weiterleitungsdienste (s.click., star.), und nur eine
  // Aktionsseite /ssr/<Zahl>/<Name> bzw. /gcp/<Zahl>/<Name> wie die eingebaute Adresse.
  const COUPON_PAGE_HOST = /^(?:www|[a-z]{2})\.aliexpress\.com$/;
  const COUPON_PAGE_PATH = /^\/(?:ssr|gcp)\/\d{1,12}\/[A-Za-z0-9_-]{1,64}$/;
  // Nur die Darstellungsparameter der eingebauten Adresse, keine Partner- oder Tracking-Parameter
  // (aff_fcid, aff_platform, sk …).
  const COUPON_PAGE_PARAMS = Object.freeze(['disableNav', 'pha_manifest', '_immersiveMode']);
  const COUPON_PAGE_VALUE = /^[A-Za-z0-9_.-]{1,32}$/;

  /** Adresse der Gutschein-Aktionsseite (siehe oben) ohne Anker; sonst null. */
  function readCouponPage(raw) {
    if (typeof raw !== 'string' || !raw || raw.length > COUPON_PAGE_MAX) return null;
    try {
      const url = new URL(raw);
      if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
      if (!COUPON_PAGE_HOST.test(url.hostname) || !COUPON_PAGE_PATH.test(url.pathname)) return null;
      for (const [name, value] of url.searchParams) {
        if (!COUPON_PAGE_PARAMS.includes(name) || !COUPON_PAGE_VALUE.test(value)) return null;
      }
      url.hash = '';
      return url.href;
    } catch { return null; }
  }

  /**
   * Einfuhrabgaben je Lieferland: { <Land A–Z, 2>: { amount 0–50 (höchstens 2 Nachkommastellen),
   * currency ISO } }, nach Land sortiert, höchstens 40 Länder; Ungültiges fällt weg.
   */
  function readImportFees(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
    for (const country of Object.keys(raw).sort()) {
      const v = raw[country];
      const amount = v?.amount;
      const valid = /^[A-Z]{2}$/.test(country) && typeof amount === 'number' && amount >= 0 && amount <= IMPORT_FEE_MAX
        && Math.abs(amount * 100 - Math.round(amount * 100)) < 1e-6 && typeof v.currency === 'string' && /^[A-Z]{3}$/.test(v.currency);
      if (valid) out[country] = { amount, currency: v.currency };
      if (Object.keys(out).length >= IMPORT_FEES_MAX) break;
    }
    return out;
  }

  /**
   * Geprüfte Erkennungslisten: { adLabels, bundleLabels, bundlePaths, badgeImages, quietPaths,
   * dutyDueLabels: [Text], couponPage?: Adresse, importFees?: readImportFees }.
   * Leerraum zusammengefasst, Doppelte und ungültige Einträge weg, je Liste
   * höchstens max. Fehlt eine Liste, ist sie leer.
   */
  function readRules(raw) {
    const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
    const out = {};
    for (const [name, { max, re }] of Object.entries(RULE_LISTS)) {
      const list = Array.isArray(src[name]) ? src[name] : [];
      const seen = new Set();
      for (const item of list) {
        const text = typeof item === 'string' ? item.replace(/\s+/g, ' ').trim() : '';
        if (re.test(text) && !seen.has(text)) seen.add(text);
        if (seen.size >= max) break;
      }
      out[name] = [...seen];
    }
    const couponPage = readCouponPage(src.couponPage);
    if (couponPage) out.couponPage = couponPage;
    const importFees = readImportFees(src.importFees);
    if (Object.keys(importFees).length) out.importFees = importFees;
    return out;
  }

  const isPair = (v) => Array.isArray(v) && v.length === 2;
  const clampNum = (n, [lo, hi]) => Math.min(hi, Math.max(lo, n));

  /** Einen Wert auf seinen Bereich begrenzen; ungültig -> undefined. */
  function clampParam(name, raw) {
    const spec = PARAMS[name];
    if (!spec) return undefined;
    if (isPair(spec.value)) {
      if (!isPair(raw) || !raw.every((x) => Number.isFinite(Number(x)))) return undefined;
      const a = clampNum(Number(raw[0]), spec.range);
      const b = clampNum(Number(raw[1]), spec.range);
      return [Math.min(a, b), Math.max(a, b)];
    }
    const n = Number(raw);
    if (raw === null || raw === '' || typeof raw === 'boolean' || !Number.isFinite(n)) return undefined;
    return clampNum(n, spec.range);
  }

  /** Nur bekannte, gültige Werte, begrenzt. */
  function clampParams(raw) {
    const out = {};
    if (!raw || typeof raw !== 'object') return out;
    for (const name of Object.keys(PARAMS)) {
      if (!(name in raw)) continue;
      const v = clampParam(name, raw[name]);
      if (v !== undefined) out[name] = v;
    }
    return out;
  }

  const defaultParams = () => Object.fromEntries(Object.entries(PARAMS).map(([k, s]) => [k, isPair(s.value) ? [...s.value] : s.value]));

  /**
   * Geprüfte Konfiguration vom Suchdienst oder null, wenn unbrauchbar
   * (unbekanntes Schema, kein configVersion). Form:
   * { schemaVersion, configVersion, validUntil, stop, transports, params,
   *   rollout: { <transport>: Prozent 0–100 }, scale: { <transport>: 0.25–1 },
   *   trial: { percent 0–100, params } | null, features, rules }. trial: Versuchswerte (etwa
   *   höheres Budget) nur für die Einführungsgruppe (gestaffelte Einführung).
   *   features: readFeatures (Not-Aus je Funktion), rules: readRules (Erkennungslisten).
   */
  function readPiConfig(raw) {
    if (!raw || typeof raw !== 'object' || raw.schemaVersion !== CONFIG_SCHEMA) return null;
    const configVersion = typeof raw.configVersion === 'string' ? raw.configVersion.slice(0, 64) : '';
    if (!configVersion) return null;
    const transports = {};
    for (const t of TRANSPORTS) if (typeof raw.transports?.[t] === 'boolean') transports[t] = raw.transports[t];
    const rollout = {};
    const scale = {};
    for (const t of TRANSPORTS) {
      const r = Number(raw.rollout?.[t]);
      if (Number.isFinite(r)) rollout[t] = clampNum(r, [0, 100]);
      const s = Number(raw.scale?.[t]);
      if (Number.isFinite(s)) scale[t] = clampNum(s, [0.25, 1]);
    }
    const validUntil = Number(raw.validUntil);
    const percent = Number(raw.trial?.percent);
    const trial = raw.trial && typeof raw.trial === 'object' && Number.isFinite(percent)
      ? { percent: clampNum(percent, [0, 100]), params: clampParams(raw.trial.params) }
      : null;
    return {
      schemaVersion: CONFIG_SCHEMA,
      configVersion,
      validUntil: Number.isFinite(validUntil) ? validUntil : 0,
      stop: raw.stop === true,
      transports,
      params: clampParams(raw.params),
      rollout,
      scale,
      trial,
      features: readFeatures(raw.features),
      rules: readRules(raw.rules),
    };
  }

  /** Der strengere von zwei Werten (Paare je Ende). */
  function stricter(dir, a, b) {
    const pick = dir === 'min' ? Math.min : Math.max;
    if (isPair(a) && isPair(b)) return [pick(a[0], b[0]), pick(a[1], b[1])];
    return isPair(a) || isPair(b) ? a : pick(a, b);
  }

  /**
   * Wirksame Konfiguration, nach Vorrang: Notstopp und ausgeschaltete
   * Transporte > Werte des Suchdienstes > lokale Entwickler-Overrides > eingebaute
   * Vorgaben. pi: Ergebnis von readPiConfig (oder null). Abgelaufene Werte des Suchdienstes
   * (validUntil < now) lockern nichts mehr: je Wert mit Richtung
   * (PARAMS.strict) gilt der strengere aus letzter Konfiguration und Vorgabe,
   * ein dort ausgeschalteter Transport bleibt aus, scale nie über 1; Werte
   * ohne Richtung fallen auf die Vorgabe zurück. Ein gespeicherter Stopp
   * (stopLatched) gilt immer, lokal ausgeschaltete Transporte (offLatched) bis zu ihrem until.
   * bucket: Einführungsgruppe des Geräts 0–99 (rollout und trial gelten für
   * bucket < Prozent; trial.params nur aus gültiger Konfiguration, nach Ablauf nie).
   * Rückgabe: { params, transports, stop, scale, configVersion, rollout, trial }
   * (trial: dieses Gerät läuft mit den Versuchswerten).
   */
  function effectiveConfig({ pi = null, overrides = null, stopLatched = false, offLatched = {}, bucket = 0, now = Date.now() } = {}) {
    const params = { ...defaultParams(), ...clampParams(overrides) };
    const transports = { ...DEFAULT_TRANSPORTS };
    const scale = Object.fromEntries(TRANSPORTS.map((t) => [t, 1]));
    let stop = !!stopLatched;
    let configVersion = '';
    let trial = false;
    const fresh = pi && pi.validUntil >= now;
    if (fresh) {
      Object.assign(params, pi.params);
      if (pi.trial && bucket < pi.trial.percent) {
        Object.assign(params, pi.trial.params);
        trial = true;
      }
      Object.assign(scale, pi.scale);
      configVersion = pi.configVersion;
      for (const t of TRANSPORTS) {
        if (typeof pi.transports[t] === 'boolean') transports[t] = pi.transports[t];
        // Ein neuer Transport gilt nur für seine Einführungsgruppe.
        if (transports[t] && !DEFAULT_TRANSPORTS[t] && pi.rollout[t] !== undefined && !(bucket < pi.rollout[t])) transports[t] = false;
      }
      stop = stop || pi.stop;
    } else if (pi) {
      configVersion = pi.configVersion;
      for (const [name, v] of Object.entries(pi.params)) {
        const dir = PARAMS[name]?.strict;
        if (dir) params[name] = stricter(dir, params[name], v);
      }
      for (const t of TRANSPORTS) {
        if (pi.transports[t] === false) transports[t] = false;
        if (Number.isFinite(pi.scale[t])) scale[t] = Math.min(scale[t], pi.scale[t]);
      }
    }
    for (const t of TRANSPORTS) if (now < Number(offLatched?.[t]?.until)) transports[t] = false;
    return { params, transports, stop, scale, configVersion, rollout: fresh ? { ...pi.rollout } : {}, trial };
  }

  // ------------------------------------------------------------ Auftrag und Schlüssel

  /** Suchtext normalisiert (Schlüssel): NFC, klein, Leerraum zusammengefasst. */
  function normalizeQuery(text) {
    return String(text ?? '').normalize('NFC').toLowerCase().replace(/\s+/g, ' ').trim();
  }

  const CONTEXT_FIELDS = Object.freeze(['host', 'lang', 'currency', 'shipTo', 'account']);

  /** Kontext eines Abrufs: Host, Sprache, Währung, Lieferland, Kontomarke. */
  function readContext(raw) {
    const host = String(raw?.host ?? '').toLowerCase();
    if (!/^([a-z0-9-]+\.)*aliexpress\.com$/.test(host)) return null;
    const pick = (v, re, d) => (re.test(String(v ?? '')) ? String(v) : d);
    return {
      host,
      lang: pick(raw?.lang, /^[a-z]{2}(_[A-Z]{2})?$/, ''),
      currency: pick(raw?.currency, /^[A-Z]{3}$/, ''),
      shipTo: pick(raw?.shipTo, /^[A-Z]{2}$/, ''),
      account: pick(raw?.account, /^(guest|unknown|a[0-9a-f]{8,16})$/, 'unknown'),
    };
  }

  /**
   * Auftrag aus einer Anfrage des Panels prüfen. Rückgabe { job } oder
   * { error }. job: { kind, query?, page?, sort?, productId?, path?, resource?,
   * params?, context, priority }.
   * Suchtext: Text 1–300 Zeichen ohne Steuerzeichen; Seite 1–MAX_PAGE;
   * Sortierung aus SORTS; Artikelnummer 6–20 Ziffern. Kombi-Seite: path
   * /ssr/<zahl>/BundleDeals…, resource (Kategorie), Seite 1–MAX_BUNDLE_PAGE,
   * params = Parameter von campaign.data (Objekt, JSON höchstens BUNDLE_PARAMS_MAX).
   */
  function readJobRequest(raw) {
    if (!raw || typeof raw !== 'object') return { error: 'keine Anfrage' };
    const kind = raw.kind;
    if (!KINDS.includes(kind)) return { error: 'kind' };
    const context = readContext(raw.context);
    if (!context) return { error: 'context' };
    const priority = PRIORITIES.includes(raw.priority) ? raw.priority : kind === 'detail' ? 'finalist' : 'search';
    if (kind === 'search') {
      const query = typeof raw.query === 'string' ? raw.query.replace(/\s+/g, ' ').trim() : '';
      // eslint-disable-next-line no-control-regex
      if (!query || query.length > 300 || /[\u0000-\u001f\u007f]/.test(query)) return { error: 'query' };
      const page = raw.page === undefined ? 1 : Number(raw.page);
      if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) return { error: 'page' };
      const sort = raw.sort === undefined ? 'default' : raw.sort;
      if (!SORTS.includes(sort)) return { error: 'sort' };
      return { job: { kind, query, page, sort, context, priority } };
    }
    if (kind === 'bundle') {
      const path = String(raw.path ?? '');
      if (!BUNDLE_PATH_RE.test(path)) return { error: 'path' };
      const resource = String(raw.resource ?? '');
      if (!BUNDLE_RESOURCE_RE.test(resource)) return { error: 'resource' };
      const page = Number(raw.page);
      if (!Number.isInteger(page) || page < 1 || page > MAX_BUNDLE_PAGE) return { error: 'page' };
      let params;
      try { params = JSON.parse(JSON.stringify(raw.params)); } catch { params = null; }
      if (!params || typeof params !== 'object' || Array.isArray(params) || JSON.stringify(params).length > BUNDLE_PARAMS_MAX) return { error: 'params' };
      return { job: { kind, path, resource, page, params, context, priority } };
    }
    const productId = String(raw.productId ?? '');
    if (!/^\d{6,20}$/.test(productId)) return { error: 'productId' };
    return { job: { kind, productId, context, priority } };
  }

  const SEP = '\u0001';
  const ctxPart = (c, fields) => fields.map((f) => c?.[f] ?? '').join(SEP);

  /** Schlüssel eines Auftrags: gleiche Arbeit, gleicher Schlüssel. */
  function jobKey(job) {
    if (job.kind === 'search') return ['s', STORE_SCHEMA, normalizeQuery(job.query), job.page, job.sort, ctxPart(job.context, CONTEXT_FIELDS)].join(SEP);
    if (job.kind === 'bundle') return ['b', STORE_SCHEMA, job.path, job.resource, job.page, ctxPart(job.context, CONTEXT_FIELDS)].join(SEP);
    return ['d', STORE_SCHEMA, job.productId, ctxPart(job.context, CONTEXT_FIELDS)].join(SEP);
  }

  /**
   * Schlüssel im Kandidaten-Speicher: Suchtext normalisiert + Seite
   * + Sortierung + Host + Sprache + Währung + Lieferland (ohne Kontomarke),
   * mit Speicher-Schema und Parser-Version.
   */
  function candidateKey(job, parserVersion) {
    return ['c', STORE_SCHEMA, parserVersion, normalizeQuery(job.query), job.page, job.sort, ctxPart(job.context, ['host', 'lang', 'currency', 'shipTo'])].join(SEP);
  }

  /** Schlüssel im Preis-Speicher: Artikelnummer + Währung + Lieferland + Kontomarke. */
  function priceKey(job, parserVersion) {
    return ['p', STORE_SCHEMA, parserVersion, job.productId, ctxPart(job.context, ['currency', 'shipTo', 'account'])].join(SEP);
  }

  /** Einführungsgruppe 0–99 aus der Gerätekennung (stabil, FNV-1a). */
  function rolloutBucket(deviceId) {
    let h = 0x811c9dc5;
    for (const ch of String(deviceId)) {
      h ^= ch.codePointAt(0);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return h % 100;
  }

  const api = Object.freeze({
    STATE_VERSION, STORE_SCHEMA, CONFIG_SCHEMA,
    KINDS, SORTS, PRIORITIES, TRANSPORTS, SEARCH_TRANSPORTS, LOCK_STATES, MAX_PAGE, MAX_BUNDLE_PAGE, BUNDLE_BUDGET, BUNDLE_GAP_MS, BUNDLE_PARAMS_MAX,
    OUTCOMES, EXECUTOR_OUTCOMES, PARAMS, FLEET_PARAMS, DEFAULT_TRANSPORTS, CONTEXT_FIELDS, FEATURES, RULE_LISTS,
    searchStatus, detailStatus, readFeatures, readRules, readCouponPage, readImportFees,
    clampParam, clampParams, defaultParams, readPiConfig, effectiveConfig,
    normalizeQuery, readContext, readJobRequest, jobKey, candidateKey, priceKey, rolloutBucket,
  });
  root.NOCHBILLIGER_FETCH_CONTRACTS = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
