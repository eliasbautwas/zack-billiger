// Angebotsdatensätze, rein. Gemeinsam für den lokalen Speicher der Erweiterung (IndexedDB)
// und die gemeinsame Datenbank des Suchdienstes (SQLite): dieselben Zeilen, Schlüssel,
// Fristfelder und Treffer auf beiden Seiten. Ohne Speicher, Netz, DOM oder chrome.*.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_OFFER_RECORDS), Node holt es per
// require. Braucht extension-contracts.js (NOCHBILLIGER_CONTRACTS) davor.

(function (root) {
  const contracts = root.NOCHBILLIGER_CONTRACTS || (typeof module === 'object' && typeof require === 'function' ? require('./extension-contracts.js') : null);
  if (!contracts) throw new Error('offer-records.js braucht extension-contracts.js davor (NOCHBILLIGER_CONTRACTS)');
  const {
    DEFAULT_SEARCH_PARAMS, SCHEMAS, validate, normalizeText, OFFER_RECORD_LIMITS, BUNDLE_PATH_PATTERN,
  } = contracts;

  // Schlüsselfeld jeder gespeicherten Zeile (IndexedDB keyPath, SQLite-Schlüssel).
  const KEY_PATH = 'storeKey';
  const HOUR = 60 * 60 * 1000;

  // Angebotsdatensatz (OFFER_RECORD) mit Werten für fehlende Felder.
  const BUNDLE_DEFAULTS = Object.freeze({
    key: null, id: null, kind: 'bundle', sku: null, title: null, price: null, currency: null, shipping: null,
    categoryPath: null, imageId: null, path: null, firstSeen: null, lastSeen: null, seenCount: null, gone: false,
  });
  const BUNDLE_FIELDS = Object.freeze(Object.keys(BUNDLE_DEFAULTS));
  // Nutzungsfelder: sie verraten, wann und wie oft jemand ein Angebot gesehen hat, und
  // gehören nie in den Sendevertrag.
  const USAGE_FIELDS = Object.freeze(['firstSeen', 'lastSeen', 'seenCount']);
  const ITEM_ID = /^\d{1,24}$/;
  const CURRENCY = /^[A-Z]{3}$/;
  const SHIP_TO = /^[A-Z]{2}$/;
  const IMAGE_ID = /^[A-Za-z0-9]{8,64}$/;
  const CONTROL = /[\u0000-\u001f\u007f-\u009f]/g;
  // Suchwörter behalten zusammenhängende Kennungen (2S, 60C, XT60).
  // normalizeText ist für Beleggleichheit gedacht und klebt über Leerraum;
  // die Suche muss dagegen die ursprünglichen Wortgrenzen erhalten.
  const EDGE_PUNCTUATION = /^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu;
  // Grenzen des Angebotsdatensatzes: eine Quelle mit dem Sendevertrag (OFFER_RECORD_LIMITS).
  const TITLE_MAX = OFFER_RECORD_LIMITS.titleMax;
  const PATH_MAX = OFFER_RECORD_LIMITS.pathMax;
  const TERM_MAX = OFFER_RECORD_LIMITS.termMax;
  const CATEGORY_MAX = OFFER_RECORD_LIMITS.categoryLevelsMax;
  const CATEGORY_NAME_MAX = OFFER_RECORD_LIMITS.categoryNameMax;
  const DAY = 24 * HOUR;

  // ---------------------------------------------------------------------------
  // Reine Funktionen, auf beiden Seiten mit derselben Bedeutung.

  const hourOf = (ms) => Math.floor(ms / HOUR) * HOUR;
  const finiteMs = (value) => (typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null);

  /** NFKC, Groß/Klein und Dezimalkomma normalisieren, Wortgrenzen erhalten. */
  function searchWords(text) {
    const normalized = String(text ?? '').normalize('NFKC').toLowerCase().replace(/(\p{N}),(?=\p{N})/gu, '$1.');
    return [...new Set(normalized.split(/\s+/u).map((word) => word.replace(EDGE_PUNCTUATION, '')).filter(Boolean))];
  }

  function cleanText(text, max) {
    if (typeof text !== 'string') return '';
    return text.replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max);
  }

  function cleanCategoryPath(path) {
    if (!Array.isArray(path)) return null;
    const out = path.slice(0, CATEGORY_MAX).map((name) => cleanText(name, CATEGORY_NAME_MAX)).filter(Boolean);
    return out.length ? out : null;
  }

  /**
   * Pfad einer Kombi-Knaller-Seite ohne Herkunft, Abfrage und Anker; null sonst.
   * Muster aus dem Sendevertrag (BUNDLE_PATH_PATTERN): kein "//" und kein "\" —
   * new URL(path, origin) bliebe sonst nicht auf origin.
   */
  function cleanPath(path) {
    if (typeof path !== 'string') return null;
    const bare = path.split(/[?#]/)[0];
    return BUNDLE_PATH_PATTERN.test(bare) && bare.length <= PATH_MAX ? bare : null;
  }

  /** Wie viele Ebenen zwei Kategoriepfade von oben gemeinsam haben. */
  function categoryPrefix(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b)) return 0;
    let n = 0;
    while (n < a.length && n < b.length && normalizeText(a[n]) === normalizeText(b[n])) n += 1;
    return n;
  }

  /**
   * Eingabe → gespeicherte Zeile eines Kombi-Knallers (ohne firstSeen/seenCount,
   * die setzt mergeBundle) oder null. Nur kind "bundle"; nur die Felder des
   * Angebotsdatensatzes plus Lieferland für den Schlüssel. seenAt (optional) = Zeitpunkt
   * des Sehens, gespeichert nur auf die Stunde genau.
   */
  function bundleRow(input, now = Date.now()) {
    if (!input || typeof input !== 'object' || input.kind !== 'bundle') return null;
    const id = String(input.id ?? '');
    if (!ITEM_ID.test(id)) return null;
    const title = cleanText(input.title, TITLE_MAX);
    if (!title) return null;
    if (typeof input.price !== 'number' || !Number.isFinite(input.price) || input.price < 0) return null;
    if (typeof input.currency !== 'string' || !CURRENCY.test(input.currency)) return null;
    const shipTo = typeof input.shipTo === 'string' && SHIP_TO.test(input.shipTo) ? input.shipTo : null;
    const sku = typeof input.sku === 'string' && /^[\w-]{1,64}$/.test(input.sku) ? input.sku : null;
    const shipping = typeof input.shipping === 'number' && Number.isFinite(input.shipping) && input.shipping >= 0 ? input.shipping : null;
    const seen = Math.min(finiteMs(input.seenAt) ?? now, now);
    const key = `${id}:bundle${sku ? `:${sku}` : ''}`;
    return {
      [KEY_PATH]: `${key}|${input.currency}|${shipTo || '-'}`,
      key,
      id,
      kind: 'bundle',
      sku,
      title,
      price: input.price,
      currency: input.currency,
      shipping,
      categoryPath: cleanCategoryPath(input.categoryPath),
      imageId: typeof input.imageId === 'string' && IMAGE_ID.test(input.imageId) ? input.imageId : null,
      path: cleanPath(input.path),
      shipTo,
      lastSeen: hourOf(seen),
      gone: input.gone === true,
    };
  }

  /** Neuer Stand eines Kombi-Knallers über dem gemerkten (Upsert). */
  function mergeBundle(old, row) {
    if (!old) return { ...row, firstSeen: row.lastSeen, seenCount: 1 };
    const newer = row.lastSeen >= old.lastSeen;
    const latest = newer ? row : old;
    return {
      ...old,
      title: latest.title,
      price: latest.price,
      shipping: latest.shipping,
      gone: latest.gone,
      sku: row.sku ?? old.sku,
      categoryPath: (newer ? row.categoryPath ?? old.categoryPath : old.categoryPath ?? row.categoryPath),
      imageId: (newer ? row.imageId ?? old.imageId : old.imageId ?? row.imageId),
      path: (newer ? row.path ?? old.path : old.path ?? row.path),
      firstSeen: Math.min(old.firstSeen, row.lastSeen),
      lastSeen: Math.max(old.lastSeen, row.lastSeen),
      // Je Stunde einmal gezählt: dieselbe Karte wird beim Blättern oft gemeldet.
      seenCount: old.seenCount + (row.lastSeen > old.lastSeen ? 1 : 0),
    };
  }

  /** Gespeicherte Zeile → Angebotsdatensatz (ohne storeKey, shipTo). */
  function publicBundle(row) {
    return Object.fromEntries(BUNDLE_FIELDS.map((field) => [field, row[field] ?? BUNDLE_DEFAULTS[field]]));
  }

  // Suchantwort der gemeinsamen Datenbank (CATALOG_OFFER): ohne die Felder, die
  // verraten, wann zuerst und wie oft andere Teilnehmer etwas gesehen haben.
  const CATALOG_FIELDS = Object.freeze(BUNDLE_FIELDS.filter((field) => field !== 'firstSeen' && field !== 'seenCount'));

  /**
   * Angebotsdatensatz → Datensatz für /offers/search (CATALOG_OFFER): lastSeen nur
   * auf den UTC-Tag, ohne firstSeen und seenCount. Der lokale Speicher behält seine Felder.
   */
  function catalogRecord(record) {
    const out = Object.fromEntries(CATALOG_FIELDS.map((field) => [field, record[field] ?? BUNDLE_DEFAULTS[field]]));
    out.lastSeen = Math.floor(out.lastSeen / DAY) * DAY;
    return out;
  }

  function clampLimit(limit, max) {
    const n = Number.isInteger(limit) ? limit : max;
    return Math.max(1, Math.min(n, max));
  }

  function toTerms(terms, max) {
    if (!Array.isArray(terms)) throw new TypeError('terms: Liste von Texten erwartet');
    return terms.slice(0, max).filter((t) => typeof t === 'string').map((t) => t.slice(0, TERM_MAX));
  }

  /**
   * Suchbegriffe → Wortlisten je Begriff, zusammen höchstens bundleSearchWordsMax
   * verschiedene Wörter (die ersten in Begriffsreihenfolge; spätere neue Wörter
   * fallen weg, ein Begriff ohne Wort fällt ganz weg). Eine Quelle für Erweiterung und
   * Suchdienst, damit beide dieselben Treffer liefern und eine Anfrage mit sehr vielen
   * Wörtern begrenzt bleibt.
   */
  function termWordsOf(terms, params = {}) {
    const p = { ...DEFAULT_SEARCH_PARAMS, ...params };
    const kept = new Set();
    const out = [];
    for (const term of toTerms(terms, p.localTermsMax)) {
      const words = searchWords(term).filter((word) => {
        if (kept.has(word)) return true;
        if (kept.size >= p.bundleSearchWordsMax) return false;
        kept.add(word);
        return true;
      });
      if (words.length) out.push(words);
    }
    return out;
  }

  /**
   * Wortbewertung eines Titels (Wortmenge own) zu Begriffen (termWordsOf): and = alle Wörter
   * mindestens eines Begriffs im Titel, matched = Zahl der getroffenen verschiedenen Wörter.
   * Eine Bewertung für jede Suche: Kombi-Knaller (lokal und im Suchdienst) und gespeicherte
   * Produkte.
   */
  function wordMatch(own, termWords) {
    const allWords = [...new Set(termWords.flat())];
    return {
      and: termWords.some((list) => list.every((w) => own.has(w))),
      matched: allWords.filter((w) => own.has(w)).length,
    };
  }

  /**
   * Kombi-Knaller zu Suchbegriffen und Kategorie, rein:
   * records = Kandidaten (frische, nicht weggefallene). Treffer sind alle
   * Datensätze mit gemeinsamem Kategorie-Präfix (unabhängig von der Sprache des
   * Titels) und alle mit Titelwörtern der Begriffe: je Begriff alle Wörter
   * (UND); sind es weniger als localBundleOrFallbackMin, auch einzelne Wörter
   * (ODER). Reihenfolge: UND vor dem Rest, längerer gemeinsamer Kategoriepfad,
   * mehr getroffene Wörter, niedrigerer Preis. Kein Preisfilter.
   * wordsOf(record) → Set der Titelwörter (zum Zwischenspeichern).
   */
  function matchBundles(records, { terms, categoryPath = null, limit } = {}, params = {}, wordsOf = null) {
    const p = { ...DEFAULT_SEARCH_PARAMS, ...params };
    const max = clampLimit(limit, p.localBundleSearchMax);
    const termWords = termWordsOf(terms, p);
    const category = cleanCategoryPath(categoryPath);
    if (!termWords.length && !category) return [];
    const words = wordsOf || ((record) => new Set(searchWords(record.title)));
    const scored = [];
    for (const record of records) {
      const { and, matched } = wordMatch(words(record), termWords);
      const prefix = categoryPrefix(category, record.categoryPath);
      if (!matched && !prefix) continue;
      scored.push({ record, and, matched, prefix });
    }
    const andHits = scored.filter((s) => s.and);
    // Kategorie-Treffer gehören immer dazu; nur ODER-Treffer ohne Präfix fallen
    // weg, wenn genug UND-Treffer da sind.
    const pool = andHits.length >= p.localBundleOrFallbackMin ? scored.filter((s) => s.and || s.prefix > 0) : scored;
    pool.sort((a, b) => (Number(b.and) - Number(a.and))
      || (b.prefix - a.prefix)
      || (b.matched - a.matched)
      || ((a.record.price ?? Infinity) - (b.record.price ?? Infinity))
      || String(a.record.key).localeCompare(String(b.record.key))
      || String(a.record.currency).localeCompare(String(b.record.currency)));
    return pool.slice(0, max).map((s) => s.record);
  }

  /** Angebotsstand → gespeicherte Zeile oder null (PROFILE geprüft, feste Felder). */
  function detailsRow(input, now = Date.now()) {
    if (!input || typeof input !== 'object') return null;
    const id = String(input.id ?? '');
    if (!ITEM_ID.test(id)) return null;
    if (typeof input.currency !== 'string' || !CURRENCY.test(input.currency)) return null;
    const shipTo = input.shipTo === null || input.shipTo === undefined ? null : input.shipTo;
    if (shipTo !== null && !(typeof shipTo === 'string' && SHIP_TO.test(shipTo))) return null;
    const seenAt = finiteMs(input.seenAt);
    if (seenAt === null) return null;
    if (!validate(SCHEMAS.PROFILE, input.profile).ok || input.profile.id !== id) return null;
    return {
      [KEY_PATH]: detailsKey(id, input.currency, shipTo),
      id,
      currency: input.currency,
      shipTo,
      profile: input.profile,
      seenAt: Math.min(Math.round(seenAt), now),
    };
  }

  const detailsKey = (id, currency, shipTo) => `${id}|${currency}|${shipTo || '-'}`;

  const api = Object.freeze({
    KEY_PATH, BUNDLE_FIELDS, USAGE_FIELDS, ITEM_ID, CURRENCY, SHIP_TO,
    hourOf, finiteMs, clampLimit, toTerms,
    searchWords, termWordsOf, categoryPrefix, cleanCategoryPath, bundleRow, mergeBundle, publicBundle, catalogRecord,
    wordMatch, matchBundles, detailsRow, detailsKey,
  });

  root.NOCHBILLIGER_OFFER_RECORDS = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
