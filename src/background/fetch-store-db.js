// Kurzlebiger Abrufcache der Browser-Suche. Produktion hält die Einträge nur
// im Service Worker; persist:true bleibt für isolierte Speicherwerkzeuge verfügbar.
// Beim Umstieg werden alte Einträge in IndexedDB "nochbilliger-fetch" gelöscht.
// - candidates: wer bei welcher Suche auftaucht. Schlüssel candidateKey (Suchtext
//   normalisiert, Seite, Sortierung, Host, Sprache, Währung, Lieferland, mit
//   Speicher-Schema und Parser-Version). Wert { key, outcome, raw, cards, at,
//   transport }. ok gilt candidateTtlMs, empty nur emptyTtlMs, sonst nichts.
// - prices: was ein Artikel für dieses Konto kostet. Schlüssel priceKey
//   (Artikelnummer, Währung, Lieferland, Kontomarke). Wert { key, status,
//   profile, details, at }. Frisch bis priceTtlMs, danach bis 24 h nur als
//   „Stand vor …“. Mit Kontomarke "unknown" wird nichts geschrieben.
// Der gemeinsame Angebotskatalog und SKU-Cache liegen im Suchdienst.
//
// Parser-Version: aus globalThis.NOCHBILLIGER_FETCH_CLASSIFY.PARSER_VERSION
// (im Dienst per importScripts geladen) oder als Option. Fehlt sie, arbeitet
// der Speicher nicht (kein Treffer, nichts geschrieben) — ein Schlüssel ohne
// Version würde nach einem Parserwechsel alte Einträge weiter ausliefern.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_FETCH_STORE); Tests holen es per
// require und geben einen IndexedDB-Nachbau mit.

(function (root) {
  const DB_NAME = 'nochbilliger-fetch';
  const DB_VERSION = 1;
  const CANDIDATES = 'candidates';
  const PRICES = 'prices';
  const HOUR = 60 * 60 * 1000;
  // So lange bleibt ein Preis als „Stand vor …“ lesbar (Vertrag 6).
  const PRICE_KEEP_MS = 24 * HOUR;
  const CANDIDATE_OUTCOMES = Object.freeze(['ok', 'empty']);
  const PRICE_STATUSES = Object.freeze(['ok', 'gone']);
  const KNOWN_ACCOUNT = /^(guest|a[0-9a-f]{8,16})$/;

  const loadContracts = () => root.NOCHBILLIGER_FETCH_CONTRACTS
    || (typeof module === 'object' && typeof require === 'function' ? require('../../../../shared/zack-billiger/fetch-contracts.js') : null);

  /**
   * indexedDB: Fabrik mit open(name, version) (im Dienst globalThis.indexedDB).
   * parserVersion: Text oder () => Text; ohne Angabe aus NOCHBILLIGER_FETCH_CLASSIFY.
   */
  function createFetchStore({ indexedDB, contracts = loadContracts(), parserVersion, name = DB_NAME, persist = true } = {}) {
    if (!indexedDB || typeof indexedDB.open !== 'function') throw new TypeError('createFetchStore braucht eine IndexedDB-Fabrik (indexedDB.open)');
    if (!contracts) throw new TypeError('createFetchStore braucht fetch-contracts.js');
    let opening = null;
    const memoryCandidates = new Map();
    const memoryPrices = new Map();
    let clearingPersistent = null;

    const version = () => {
      const v = typeof parserVersion === 'function' ? parserVersion()
        : parserVersion ?? root.NOCHBILLIGER_FETCH_CLASSIFY?.PARSER_VERSION;
      return typeof v === 'string' && v ? v : null;
    };
    const params = (p) => ({ ...contracts.defaultParams(), ...(p || {}) });

    function open() {
      if (!opening) {
        opening = new Promise((resolve, reject) => {
          const req = indexedDB.open(name, DB_VERSION);
          req.onupgradeneeded = () => {
            const db = req.result;
            if (!db.objectStoreNames.contains(CANDIDATES)) db.createObjectStore(CANDIDATES, { keyPath: 'key' }).createIndex('at', 'at');
            if (!db.objectStoreNames.contains(PRICES)) db.createObjectStore(PRICES, { keyPath: 'key' }).createIndex('at', 'at');
          };
          req.onsuccess = () => {
            const db = req.result;
            // Schließt der Browser die Verbindung, beim nächsten Zugriff neu öffnen.
            db.onclose = () => { opening = null; };
            resolve(db);
          };
          req.onerror = () => { opening = null; reject(req.error || new Error('IndexedDB nicht verfügbar')); };
        });
      }
      return opening;
    }

    // Production keeps only a worker-lifetime cache. Clear legacy IndexedDB
    // offer/price rows once so an upgrade cannot leave a hidden local catalog.
    function clearLegacyOnce() {
      if (persist) return Promise.resolve();
      if (!clearingPersistent) {
        clearingPersistent = (async () => {
          for (const storeName of [CANDIDATES, PRICES]) {
            await run(storeName, 'readwrite', (store) => done(store.clear()));
          }
        })().catch(() => {
          // Retry on next access; the worker cache remains usable without IndexedDB.
          clearingPersistent = null;
        });
      }
      return clearingPersistent;
    }

    const done = (req) => new Promise((resolve, reject) => {
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });

    // Eine Transaktion; Abschluss wird vor den Anfragen abonniert.
    async function run(storeName, mode, fn) {
      const db = await open();
      const tx = db.transaction(storeName, mode);
      const complete = new Promise((resolve, reject) => {
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Transaktion fehlgeschlagen'));
        tx.onabort = () => reject(tx.error || new Error('Transaktion abgebrochen'));
      });
      let result;
      try {
        result = await fn(tx.objectStore(storeName));
      } catch (err) {
        try { tx.abort(); } catch { /* schon beendet */ }
        await complete.catch(() => {});
        throw err;
      }
      await complete;
      return result;
    }

    if (!persist) clearLegacyOnce();

    const ageOk = (at, now, ttl) => Number.isFinite(at) && now - at >= 0 && now - at < ttl;

    function candidateKeyOf(job) {
      const pv = version();
      if (!pv || job?.kind !== 'search' || !job.context) return null;
      return contracts.candidateKey(job, pv);
    }

    function priceKeyOf(job) {
      const pv = version();
      if (!pv || job?.kind !== 'detail' || !KNOWN_ACCOUNT.test(String(job.context?.account ?? ''))) return null;
      return contracts.priceKey(job, pv);
    }

    /** Gültiger Kandidaten-Eintrag oder null (ok bis candidateTtlMs, empty bis emptyTtlMs). */
    async function getCandidate(job, now = Date.now(), p = null) {
      const key = candidateKeyOf(job);
      if (!key) return null;
      await clearLegacyOnce();
      const row = persist ? await run(CANDIDATES, 'readonly', (store) => done(store.get(key))) : memoryCandidates.get(key);
      if (!row) return null;
      const { candidateTtlMs, emptyTtlMs } = params(p);
      if (row.outcome === 'ok' && ageOk(row.at, now, candidateTtlMs)) return row;
      if (row.outcome === 'empty' && ageOk(row.at, now, emptyTtlMs)) return row;
      return null;
    }

    /**
     * Suchseite merken (nur ok mit Karten oder empty). items: { raw, cards }.
     * Rückgabe: true, wenn geschrieben.
     */
    async function putCandidate(job, outcome, items, transport, at = Date.now()) {
      const key = candidateKeyOf(job);
      if (!key || !CANDIDATE_OUTCOMES.includes(outcome) || !Number.isFinite(at)) return false;
      const cards = Array.isArray(items?.cards) ? items.cards : [];
      const raw = Array.isArray(items?.raw) ? items.raw : [];
      // ok ohne Karten ist kein Beleg für Treffer — nicht als Treffer merken.
      if (outcome === 'ok' && !cards.length) return false;
      const row = {
        key,
        outcome,
        raw: outcome === 'ok' ? raw : [],
        cards: outcome === 'ok' ? cards : [],
        at,
        transport: typeof transport === 'string' ? transport : null,
      };
      await clearLegacyOnce();
      if (persist) await run(CANDIDATES, 'readwrite', (store) => done(store.put(row))); else memoryCandidates.set(key, row);
      return true;
    }

    /**
     * Preis-Eintrag: { entry, fresh } oder null. fresh = jünger als priceTtlMs;
     * ältere bis 24 h kommen mit fresh: false („Stand vor …“).
     */
    async function getPrice(job, now = Date.now(), p = null) {
      const key = priceKeyOf(job);
      if (!key) return null;
      await clearLegacyOnce();
      const row = persist ? await run(PRICES, 'readonly', (store) => done(store.get(key))) : memoryPrices.get(key);
      if (!row) return null;
      if (ageOk(row.at, now, params(p).priceTtlMs)) return { entry: row, fresh: true };
      if (ageOk(row.at, now, PRICE_KEEP_MS)) return { entry: row, fresh: false };
      return null;
    }

    /** Detail-Lesung merken. items: { status: ok | gone, profile, details }. */
    async function putPrice(job, items, at = Date.now()) {
      const key = priceKeyOf(job);
      if (!key || !PRICE_STATUSES.includes(items?.status) || !Number.isFinite(at)) return false;
      const row = { key, status: items.status, profile: items.profile ?? null, details: items.details ?? null, at };
      await clearLegacyOnce();
      if (persist) await run(PRICES, 'readwrite', (store) => done(store.put(row))); else memoryPrices.set(key, row);
      return true;
    }

    // Einträge eines Speichers aufsteigend nach at durchgehen, bis at >= until;
    // expired(row) entscheidet über das Löschen. Rückgabe: Zahl gelöschter.
    function sweep(store, until, expired) {
      return new Promise((resolve, reject) => {
        let removed = 0;
        const req = store.index('at').openCursor();
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor || !(cursor.value.at < until)) return resolve(removed);
          if (expired(cursor.value)) {
            cursor.delete();
            removed += 1;
          }
          cursor.continue();
        };
        req.onerror = () => reject(req.error);
      });
    }

    /** Abgelaufenes löschen (stündlich vom Planer). Rückgabe: Zahl gelöschter Einträge. */
    async function prune(now = Date.now(), p = null) {
      await clearLegacyOnce();
      if (!persist) {
        for (const [key, row] of memoryCandidates) if (!ageOk(row.at, now, row.outcome === 'ok' ? params(p).candidateTtlMs : params(p).emptyTtlMs)) memoryCandidates.delete(key);
        for (const [key, row] of memoryPrices) if (!ageOk(row.at, now, PRICE_KEEP_MS)) memoryPrices.delete(key);
        return 0;
      }
      const { candidateTtlMs, emptyTtlMs } = params(p);
      const until = now - Math.min(candidateTtlMs, emptyTtlMs);
      const candidates = await run(CANDIDATES, 'readwrite', (store) => sweep(store, until, (row) => {
        if (row.outcome === 'ok') return !(now - row.at < candidateTtlMs);
        if (row.outcome === 'empty') return !(now - row.at < emptyTtlMs);
        return true;
      }));
      const prices = await run(PRICES, 'readwrite', (store) => sweep(store, now - PRICE_KEEP_MS, () => true));
      return candidates + prices;
    }

    /** Zahl der Einträge beider Speicher (abgelaufene eingeschlossen, bis prune sie löscht). */
    async function count() {
      await clearLegacyOnce();
      if (!persist) return memoryCandidates.size + memoryPrices.size;
      const candidates = await run(CANDIDATES, 'readonly', (store) => done(store.count()));
      const prices = await run(PRICES, 'readonly', (store) => done(store.count()));
      return candidates + prices;
    }

    /** Beide Speicher leeren. */
    async function clear() {
      await clearLegacyOnce();
      memoryCandidates.clear(); memoryPrices.clear();
      if (!persist) return;
      await run(CANDIDATES, 'readwrite', (store) => done(store.clear()));
      await run(PRICES, 'readwrite', (store) => done(store.clear()));
    }

    return { getCandidate, putCandidate, getPrice, putPrice, prune, count, clear, DB_NAME: name };
  }

  const api = Object.freeze({ createFetchStore, DB_NAME, PRICE_KEEP_MS });
  root.NOCHBILLIGER_FETCH_STORE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
