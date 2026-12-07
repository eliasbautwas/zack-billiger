// Postausgang der Erweiterung (IndexedDB): Angebotsstände und Kombi-Knaller, die mit
// „Teilen“ an die gemeinsame Datenbank gehen und dort noch nicht angekommen sind. Nichts
// anderes wird auf dem Gerät aufbewahrt; ohne Teilen nimmt der Postausgang nichts an.
// Ein Upgrade auf DB_VERSION 5 löscht die Speicher früherer Fassungen (Angebote,
// Kombi-Knaller, Detailstände, Spuren).

(function (root) {
  const load = (name, path) => root[name] || (typeof module === 'object' && typeof require === 'function' ? require(path) : null);
  const contracts = load('NOCHBILLIGER_CONTRACTS', '../../../../shared/zack-billiger/extension-contracts.js');
  if (!contracts) throw new Error('offer-store.js braucht extension-contracts.js davor (NOCHBILLIGER_CONTRACTS)');
  const records = load('NOCHBILLIGER_OFFER_RECORDS', '../../../../shared/zack-billiger/offer-records.js');
  if (!records) throw new Error('offer-store.js braucht offer-records.js davor (NOCHBILLIGER_OFFER_RECORDS)');
  // normalizeDocumentText: Titel wie im Suchdokument des Katalogs bereinigen (dieselbe Regel wie dort).
  const { DEFAULT_SEARCH_PARAMS, SCHEMAS, validate, stripUnknown, catalogSchemas, normalizeDocumentText, MAX_DOCUMENT_CHARS } = contracts;
  const {
    KEY_PATH, BUNDLE_FIELDS, USAGE_FIELDS, SHIP_TO, hourOf, clampLimit,
    searchWords, termWordsOf, categoryPrefix, cleanCategoryPath, bundleRow, mergeBundle, publicBundle, catalogRecord,
    matchBundles, detailsRow,
  } = records;

  const DB_NAME = 'nochbilliger-v2';
  const DB_VERSION = 5;
  const STORES = Object.freeze({ OUTBOX: 'outbox' });
  // Speicher früherer Fassungen, die das Upgrade löscht.
  const DROPPED_STORES = Object.freeze(['searches', 'meta', 'offers', 'bundles', 'details', 'traces']);

  // Lieferangaben (SHIPPING.shipFrom, minDays, maxDays) werden nicht geteilt: ein Katalogdienst ohne
  // diese Felder lehnte das ganze Paket ab (HTTP 400, Postausgang verworfen).
  const DELIVERY_FIELDS = Object.freeze(['shipFrom', 'minDays', 'maxDays']);
  function withoutDelivery(profile) {
    if (!profile || typeof profile !== 'object' || !profile.shipping || typeof profile.shipping !== 'object') return profile;
    const shipping = Object.fromEntries(Object.entries(profile.shipping).filter(([key]) => !DELIVERY_FIELDS.includes(key)));
    return { ...profile, shipping };
  }

  // ---------------------------------------------------------------------------
  // Mitgelesene Angebote (STORE_OFFERS) → Einträge für den Postausgang

  /**
   * Angebot, wie offer-read.js es aus der Seite liest → Eingabe für bundleRow
   * oder null. Nur Kombi-Knaller (bundle: true bzw. kind "bundle"); alle
   * anderen bleiben weg. Adresse: nur Pfad und die SKU aus productIds=<id>:<sku>.
   */
  function fromPageOffer(row) {
    if (!row || typeof row !== 'object') return null;
    if (!(row.bundle === true || row.kind === 'bundle')) return null;
    const id = String(row.id ?? '');
    let path = null;
    let sku = null;
    try {
      const url = new URL(String(row.url || ''), 'https://aliexpress.com');
      path = url.pathname;
      const [productId, skuId] = String(url.searchParams.get('productIds') || '').split(':');
      if (productId === id && skuId) sku = skuId;
    } catch {
      path = null;
    }
    const images = Array.isArray(row.images) ? row.images : [];
    return {
      id,
      kind: 'bundle',
      sku,
      title: row.title,
      price: row.price,
      currency: row.currency,
      shipping: null, // Kombi-Knaller ohne Versand (architecture.md, zwei Abschnitte)
      categoryPath: null,
      imageId: typeof images[0] === 'string' ? images[0] : null,
      path,
      shipTo: null, // die Karte nennt kein Lieferland
      seenAt: row.seenAt,
    };
  }

  function fromPageCandidate(row) {
    if (!row || row.bundle === true || row.kind === 'bundle') return null;
    const id = String(row.id ?? '');
    const candidate = { id, kind: row.kind === 'superdeal' ? 'superdeal' : 'normal', title: row.title,
      price: typeof row.price === 'number' ? row.price : null, currency: row.currency || null, shipping: null,
      categoryPath: cleanCategoryPath(row.categoryPath), imageId: (Array.isArray(row.images) ? row.images : []).map((image) => contracts.imageId(image)).find(Boolean) || null,
      url: `https://www.aliexpress.com/item/${id}.html`, source: 'page_related', sources: ['page_related'], seller: null,
      rank: { categoryPrefix: 0, imageMatch: null, tokenOverlap: null, priceRatio: null } };
    return validate(SCHEMAS.CANDIDATE, candidate).ok ? candidate : null;
  }

  // ---------------------------------------------------------------------------
  // Dünne Schicht über IndexedDB: nur open, transaction, objectStore mit get,
  // getAll, put, delete, clear, count — keine Indizes, keine Cursor.

  function idbBackend(factory, name, version) {
    let opening = null;

    function open() {
      if (!opening) {
        opening = new Promise((resolve, reject) => {
          const req = factory.open(name, version);
          req.onupgradeneeded = () => {
            const db = req.result;
            // Nur der Postausgang bleibt; alles aus früheren Fassungen fällt weg.
            for (const store of DROPPED_STORES) {
              if (db.objectStoreNames.contains(store)) db.deleteObjectStore(store);
            }
            for (const store of Object.values(STORES)) {
              if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: KEY_PATH });
            }
          };
          req.onsuccess = () => {
            const db = req.result;
            // Eine neuere Version will die Datenbank umbauen: Verbindung freigeben.
            db.onversionchange = () => { db.close(); opening = null; };
            resolve(db);
          };
          req.onerror = () => { opening = null; reject(req.error || new Error(`${name} lässt sich nicht öffnen`)); };
        });
      }
      return opening;
    }

    // fn(stores) stellt alle Anfragen sofort und gibt eine Funktion zurück, die
    // nach Abschluss der Transaktion das Ergebnis liest.
    async function run(names, mode, fn) {
      const db = await open();
      return new Promise((resolve, reject) => {
        let tx;
        try {
          tx = db.transaction(names, mode);
        } catch (err) {
          reject(err);
          return;
        }
        let read = () => undefined;
        tx.oncomplete = () => resolve(read());
        tx.onerror = () => reject(tx.error || new Error('IndexedDB-Fehler'));
        tx.onabort = () => reject(tx.error || new Error('IndexedDB-Transaktion abgebrochen'));
        try {
          read = fn(Object.fromEntries(names.map((n) => [n, tx.objectStore(n)])));
        } catch (err) {
          try { tx.abort(); } catch { /* schon beendet */ }
          reject(err);
        }
      });
    }

    return {
      getAll: (store) => run([store], 'readonly', (s) => { const r = s[store].getAll(); return () => r.result || []; }),
      count: (store) => run([store], 'readonly', (s) => { const r = s[store].count(); return () => r.result || 0; }),
      // ops: [{ store, clear?, put?: [Zeile], delete?: [Schlüssel] }] in einer Transaktion.
      write: (ops) => {
        const list = ops.filter((op) => op.clear || op.put?.length || op.delete?.length);
        if (!list.length) return Promise.resolve();
        const names = [...new Set(list.map((op) => op.store))];
        return run(names, 'readwrite', (s) => {
          for (const op of list) {
            if (op.clear) s[op.store].clear();
            for (const key of op.delete || []) s[op.store].delete(key);
            for (const row of op.put || []) s[op.store].put(row);
          }
          return () => undefined;
        });
      },
    };
  }

  // ---------------------------------------------------------------------------
  // OfferStore (nur der Postausgang)

  class OfferStore {
    /**
     * indexedDB: Fabrik mit open(name, version) (im Dienst globalThis.indexedDB,
     * in Tests ein Nachbau). params: überschreibt DEFAULT_SEARCH_PARAMS. name nur für Tests.
     */
    constructor({ indexedDB, params = {}, name = DB_NAME } = {}) {
      if (!indexedDB || typeof indexedDB.open !== 'function') throw new TypeError('OfferStore braucht eine IndexedDB-Fabrik (indexedDB.open)');
      this.params = Object.freeze({ ...DEFAULT_SEARCH_PARAMS, ...params });
      this._db = idbBackend(indexedDB, name, DB_VERSION);
      this._queue = Promise.resolve(); // Schreibzugriffe nacheinander
    }

    _exclusive(fn) {
      const next = this._queue.then(fn, fn);
      this._queue = next.catch(() => {});
      return next;
    }

    setParams(overrides) { this.params = contracts.searchParams(overrides).params; }

    /** Angebot (CANDIDATE) → bereinigte Zeile oder null. */
    _offerRow(input, shipTo, at) {
      if (!input || input.kind === 'bundle' || (shipTo != null && !SHIP_TO.test(String(shipTo)))) return null;
      const candidate = stripUnknown(SCHEMAS.CANDIDATE, input);
      if (!validate(SCHEMAS.CANDIDATE, candidate).ok) return null;
      const title = normalizeDocumentText(candidate.title);
      if (!title || title.length > MAX_DOCUMENT_CHARS) return null;
      // Nur die feste Produktadresse, keine persönlichen Abfrageparameter oder Affiliate-ID.
      candidate.title = title;
      candidate.url = `https://www.aliexpress.com/item/${candidate.id}.html`;
      if (candidate.currency == null) { candidate.price = null; candidate.shipping = null; }
      return { [KEY_PATH]: `${candidate.id}|${candidate.currency || '-'}|${shipTo || '-'}`, ...candidate, shipTo: shipTo ?? null };
    }

    /**
     * Einträge zum späteren Teilen. Ohne share: true wird nichts
     * angenommen: der Aufrufer prüft den Schalter „teilen“ des Nutzers, ein
     * vergessenes share gibt also nie etwas frei. entries: [{ type: "bundle", record }]
     * (Sendevertrag 7.2: 7.3.1 ohne firstSeen/lastSeen/seenCount) oder
     * [{ type: "details", id, currency, shipTo, profile, seenAt }] (seenAt in der
     * Nutzlast auf die Stunde abgerundet). Rückgabe: Zahl.
     */
    putOutbox(entries, { share = false, allowed = () => true } = {}, now = Date.now()) {
      if (share !== true) return Promise.resolve(0);
      if (!Array.isArray(entries)) return Promise.reject(new TypeError('entries: Liste erwartet'));
      // Nur was der Suchdienst annähme: ein ungültiger Eintrag ließe sonst das ganze Paket
      // scheitern (etwa ein Preis unter sharePriceMin).
      const contract = catalogSchemas(this.params);
      return this._exclusive(async () => {
        if (!(await allowed())) return 0;
        const put = [];
        for (const entry of entries) {
          const search = entry?.searchTerm ? { searchTerm: entry.searchTerm } : {};
          const termKey = search.searchTerm ? `\n${search.searchTerm}` : '';
          if (entry?.type === 'offer') {
            const row = this._offerRow(entry.candidate, entry.shipTo, now);
            if (!row) continue;
            const payload = { id: row.id, title: row.title, price: row.price, currency: row.currency, shipTo: row.shipTo,
              seenAt: hourOf(now), categoryPath: row.categoryPath, imageId: row.imageId, ...search };
            if (!validate(contract.SHARE_OFFER, payload).ok) continue;
            put.push({ [KEY_PATH]: `offer|${row[KEY_PATH]}${termKey}`, type: 'offer', payload, at: now });
          } else if (entry?.type === 'bundle') {
            const row = bundleRow(entry.record, now);
            if (!row) continue;
            const payload = { ...publicBundle(mergeBundle(null, row)), ...search };
            for (const field of USAGE_FIELDS) delete payload[field];
            if (!validate(contract.SHARE_BUNDLE, payload).ok) continue;
            put.push({ [KEY_PATH]: `bundle|${row[KEY_PATH]}${termKey}`, type: 'bundle', payload, at: now });
          } else if (entry?.type === 'details') {
            const row = detailsRow(entry, now);
            if (!row) continue;
            // Nach außen nur auf die Stunde (wie lastSeen der Kombi-Knaller).
            const payload = { id: row.id, currency: row.currency, shipTo: row.shipTo, profile: withoutDelivery(row.profile), seenAt: hourOf(row.seenAt) };
            if (!validate(contract.SHARE_DETAILS, payload).ok) continue;
            put.push({ [KEY_PATH]: `details|${row[KEY_PATH]}`, type: 'details', payload, at: now });
          }
        }
        if (!put.length) return 0;
        await this._db.write([{ store: STORES.OUTBOX, put }]);
        const all = await this._db.getAll(STORES.OUTBOX);
        const excess = all.length - this.params.localOutboxMax;
        if (excess > 0) {
          const oldest = all.sort((a, b) => a.at - b.at).slice(0, excess).map((row) => row[KEY_PATH]);
          await this._db.write([{ store: STORES.OUTBOX, delete: oldest }]);
        }
        return put.length;
      });
    }

    /** Wartende Einträge, älteste zuerst: [{ key, type, payload, at }]. */
    async listOutbox(limit = this.params.sharePacketSize) {
      const rows = (await this._db.getAll(STORES.OUTBOX)).sort((a, b) => a.at - b.at);
      return rows.slice(0, clampLimit(limit, this.params.localOutboxMax))
        .map((row) => ({ key: row[KEY_PATH], type: row.type, payload: row.payload, at: row.at }));
    }

    /** Gesendete Einträge entfernen (Schlüssel aus listOutbox). */
    removeOutbox(keys) {
      if (!Array.isArray(keys)) return Promise.reject(new TypeError('keys: Liste erwartet'));
      return this._exclusive(() => this._db.write([{ store: STORES.OUTBOX, delete: keys.map(String) }]));
    }

    clearOutbox() {
      return this._exclusive(() => this._db.write([{ store: STORES.OUTBOX, clear: true }]));
    }

    /** Umfang: Zahl der wartenden Einträge. */
    async stats() {
      return { outbox: await this._db.count(STORES.OUTBOX) };
    }

    /** Postausgang leeren. */
    clear() {
      return this._exclusive(() => this._db.write([{ store: STORES.OUTBOX, clear: true }]));
    }

    /** Frist und Obergrenze des Postausgangs anwenden. Rückgabe: { outbox: gelöschte Zeilen }. */
    prune(now = Date.now()) {
      return this._exclusive(async () => {
        const p = this.params;
        const rows = (await this._db.getAll(STORES.OUTBOX)).sort((a, b) => a.at - b.at);
        const drop = new Set(rows.filter((row) => now - row.at > p.outboxTtlMs).map((row) => row[KEY_PATH]));
        const rest = rows.filter((row) => !drop.has(row[KEY_PATH]));
        for (const row of rest.slice(0, Math.max(0, rest.length - p.localOutboxMax))) drop.add(row[KEY_PATH]);
        await this._db.write([{ store: STORES.OUTBOX, delete: [...drop] }]);
        return { outbox: drop.size };
      });
    }

    /** Pflege für den Dienst (beim Start und regelmäßig). Rückgabe: { pruned }. */
    async maintain(now = Date.now()) {
      return { pruned: await this.prune(now) };
    }
  }

  const createOfferStore = (options) => new OfferStore(options);

  // Die Datensatzhelfer (offer-records.js) gibt es hier mit, damit Tests des Katalogs
  // denselben Weg wie der Postausgang nehmen.
  const api = Object.freeze({
    DB_NAME, DB_VERSION, STORES, DROPPED_STORES,
    BUNDLE_FIELDS, USAGE_FIELDS,
    OfferStore, createOfferStore,
    searchWords, termWordsOf, categoryPrefix, cleanCategoryPath, bundleRow, mergeBundle, publicBundle, catalogRecord,
    fromPageOffer, fromPageCandidate, matchBundles, detailsRow,
  });

  root.NOCHBILLIGER_OFFER_STORE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
