// Teilen mit der gemeinsamen Datenbank des Suchdienstes (dort abschaltbar).
//
// createShareHandlers({ store, fetchImpl, serviceUrl, sharing, paused, params, setTimer, clearTimer, now })
// → { handlers, flush, schedule, clear }:
// - handlers[V2_SHARED_BUNDLES]: Kombi-Knaller lesen (GET /offers/search).
// - handlers[V2_SIMILAR_BUNDLES]: bedeutungsähnliche Kombi-Knaller (GET /offers/similar).
// - flush(): Postausgang des OfferStore senden (POST /offers, POST /offers/products,
//   POST /offers/details),
//   je Art höchstens sharePacketSize Einträge und die Bytegrenze des Suchdiensts.
// - schedule(): flush höchstens alle shareIntervalMs (Zeitgeber). Ein Wecker
//   per chrome.alarms lohnt nicht: endet der Dienst vorher, holt die nächste
//   Nachricht nach einem Neustart es nach.
// - clear(): Postausgang leeren (Schalter aus: nichts Wartendes geht mehr hinaus).
//
// Alles nur mit dem Schalter „teilen“ (SETTINGS.sharing, nach der Installation aus): aus heißt
// kein Senden und kein Lesen — kein Netz zu /offers. Gesendet wird nur, was der
// Sendevertrag zulässt (SHARE_BUNDLE, SHARE_OFFER, SHARE_DETAILS: ohne Nutzungsfelder, ohne
// Absender, Zeit auf die Stunde); Antworten werden gegen die Verträge geprüft.
// paused() (Hauptschalter aus) ruht nur: kein Netz, aber der Postausgang bleibt erhalten.
// Ein abgeschalteter Katalog (404) oder ein Ausfall ist kein Fehler des Laufs:
// Antwort { ok: true, offers: [], reason }.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_SHARE_V2), vom Dienst per
// importScripts nach messages.js, extension-contracts.js und offer-store.js geladen.

(function (root) {
  const shared = root.NOCHBILLIGER_SHARED || (typeof module === 'object' && typeof require === 'function' ? require('../shared/messages.js') : null);
  const contracts = root.NOCHBILLIGER_CONTRACTS || (typeof module === 'object' && typeof require === 'function' ? require('../../../../shared/zack-billiger/extension-contracts.js') : null);
  if (!shared || !contracts) throw new Error('share-v2.js braucht messages.js und extension-contracts.js davor');
  const { MESSAGES } = shared;
  const {
    DEFAULT_SEARCH_PARAMS, CATALOG_PATHS, OFFER_RECORD_LIMITS, validate, catalogSchemas, catalogSearchString, catalogSimilarString,
  } = contracts;

  const REASON_MAX = 200;
  const reasonOf = (err) => String(err?.message || err || 'unbekannt').slice(0, REASON_MAX);
  const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
  // Ergebnis eines Versands: gesendet, verworfen, wartend (und Grund, falls nicht alles ging).
  const tally = (sent, dropped, kept, reason = null) => ({ sent, dropped, kept, ...(reason ? { reason } : {}) });
  const byteLength = (text) => (typeof TextEncoder === 'function' ? new TextEncoder().encode(text).length : Buffer.byteLength(text));

  function createShareHandlers({
    store, fetchImpl, serviceUrl, sharing, paused = () => false, params = () => ({}),
    // unref: in Node (Tests) hält der Zeitgeber den Prozess nicht offen; in Chrome ohne Wirkung.
    setTimer = (fn, ms) => { const t = setTimeout(fn, ms); t?.unref?.(); return t; }, clearTimer = (t) => clearTimeout(t), now = () => Date.now(),
  } = {}) {
    if (!store) throw new TypeError('createShareHandlers braucht einen OfferStore');
    if (typeof fetchImpl !== 'function') throw new TypeError('createShareHandlers braucht fetchImpl');
    if (typeof sharing !== 'function') throw new TypeError('createShareHandlers braucht sharing (Schalter teilen)');
    const base = String(serviceUrl || '').replace(/\/+$/, '');
    // 'on' | 'paused' (ruhen, Postausgang behalten) | 'off' (Teilen aus, Postausgang verwerfen)
    const gate = async () => ((await paused()) === true ? 'paused' : (await sharing()) === true ? 'on' : 'off');
    const on = async () => (await gate()) === 'on';
    const offReason = (g) => (g === 'paused' ? 'main_off' : 'sharing_off');
    const paramsNow = async () => ({ ...DEFAULT_SEARCH_PARAMS, ...((await params()) || {}) });
    const activeRequests = new Set();

    async function call(path, { method = 'GET', body = null, timeoutMs }) {
      if (!base) return { kind: 'error', reason: 'kein KI-Suchdienst eingetragen' };
      const controller = typeof AbortController === 'function' ? new AbortController() : null;
      if (controller) activeRequests.add(controller);
      let timer = null;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => { controller?.abort(); resolve({ kind: 'timeout' }); }, Math.max(1, timeoutMs));
      });
      const request = (async () => {
        const response = await fetchImpl(`${base}${path}`, {
          method,
          ...(body === null ? {} : { headers: { 'content-type': 'application/json' }, body }),
          credentials: 'omit',
          signal: controller?.signal,
        });
        let data = null;
        try { data = await response.json(); } catch { data = null; }
        return { kind: 'http', status: response.status, data };
      })().catch((err) => ({ kind: 'error', reason: reasonOf(err) }));
      try {
        return await Promise.race([request, timeout]);
      } finally {
        clearTimeout(timer);
        activeRequests.delete(controller);
      }
    }

    /** Antwort einer Leseanfrage → { ok: true, data } | { ok: true, empty: true, reason } | { ok: false, reason }. */
    function interpretRead(result, schema) {
      if (result.kind === 'timeout') return { ok: false, reason: 'timeout' };
      if (result.kind === 'error') return { ok: false, reason: result.reason };
      const { status, data } = result;
      // Katalog im Suchdienst aus (CATALOG=0): Routen antworten 404 — kein Fehler des Laufs.
      if (status === 404) return { ok: true, empty: true, reason: 'catalog_off' };
      if (status === 429) return { ok: true, empty: true, reason: 'rate_limited' };
      if (status === 200 && isObject(data) && data.live === false) return { ok: true, empty: true, reason: 'catalog_unavailable' };
      if (status !== 200) return { ok: false, reason: `HTTP ${status}` };
      const check = validate(schema, data);
      if (!check.ok) return { ok: false, reason: `Antwort ungültig: ${check.errors.slice(0, 2).join('; ')}`.slice(0, REASON_MAX) };
      return { ok: true, data };
    }

    // ------------------------------------------------------------ Lesen

    async function sharedBundles({ terms, categoryPath = null, currency = null, limit = null }) {
      if (!(await on())) return { ok: true, offers: [], reason: 'sharing_off' };
      const p = await paramsNow();
      const schemas = catalogSchemas(p);
      const query = {
        terms: (Array.isArray(terms) ? terms : [])
          .filter((t) => typeof t === 'string' && t.trim())
          .map((t) => t.trim().slice(0, OFFER_RECORD_LIMITS.termMax))
          .slice(0, p.localTermsMax),
        categoryPath: Array.isArray(categoryPath) && categoryPath.length
          ? categoryPath.slice(0, OFFER_RECORD_LIMITS.categoryLevelsMax).map((c) => String(c).slice(0, OFFER_RECORD_LIMITS.categoryNameMax))
          : null,
        currency: /^[A-Z]{3}$/.test(String(currency || '')) ? currency : null,
        limit: Number.isInteger(limit) ? Math.min(Math.max(1, limit), p.localBundleSearchMax) : null,
      };
      const check = validate(schemas.CATALOG_SEARCH_QUERY, query);
      if (!check.ok) return { ok: false, reason: `Anfrage ungültig: ${check.errors.slice(0, 2).join('; ')}`.slice(0, REASON_MAX) };
      // Widerruf während der Vorbereitung: unmittelbar vor dem Netz erneut prüfen.
      if (!(await on())) return { ok: true, offers: [], reason: 'sharing_off' };
      const r = interpretRead(await call(`${CATALOG_PATHS.SEARCH}?${catalogSearchString(query)}`, { timeoutMs: p.catalogReadTimeoutMs }), schemas.CATALOG_SEARCH_RESPONSE);
      if (!r.ok) return r;
      return r.empty ? { ok: true, offers: [], reason: r.reason } : { ok: true, offers: r.data.offers };
    }

    // Ein alter Dienst ohne diesen Pfad antwortet 404 und zählt wie ein abgeschalteter Katalog.
    async function similarBundles({ q, currency, limit }) {
      if (!(await on())) return { ok: true, offers: [], reason: 'sharing_off' };
      const p = await paramsNow();
      const schemas = catalogSchemas(p);
      const query = {
        q: typeof q === 'string' ? q.trim() : q,
        currency,
        limit: Number.isInteger(limit) ? Math.min(Math.max(1, limit), OFFER_RECORD_LIMITS.similarMax) : OFFER_RECORD_LIMITS.similarMax,
      };
      const check = validate(schemas.CATALOG_SIMILAR_QUERY, query);
      if (!check.ok) return { ok: false, reason: `Anfrage ungültig: ${check.errors.slice(0, 2).join('; ')}`.slice(0, REASON_MAX) };
      if (!(await on())) return { ok: true, offers: [], reason: 'sharing_off' };
      const r = interpretRead(await call(`${CATALOG_PATHS.SIMILAR}?${catalogSimilarString(query)}`, { timeoutMs: p.catalogReadTimeoutMs }), schemas.CATALOG_SIMILAR_RESPONSE);
      if (!r.ok) return r;
      return r.empty ? { ok: true, offers: [], reason: r.reason } : { ok: true, offers: r.data.offers };
    }

    // ------------------------------------------------------------ Senden

    let timer = null;
    let lastFlush = 0; // 0 = seit dem Start des Dienstes nicht gesendet
    let pausedUntil = 0; // nach 404 (Katalog aus) bis dahin kein Versand
    let flushing = null;

    /**
     * Ein Paket je Art senden. Rückgabe { sent, dropped, kept, reason? }:
     * angenommen (200 live) oder vom Suchdienst abgewiesen (400: nie annehmbar) wird
     * entfernt, alles andere (Katalog aus, Drosselung, Ausfall) wartet bis zur
     * Frist outboxTtlMs.
     */
    async function sendPacket(path, field, rows, p, schema, maxBytes) {
      const packet = [];
      const drop = [];
      let bytes = byteLength(`{"${field}":[]}`);
      for (const row of rows) {
        if (packet.length >= p.sharePacketSize) break;
        const size = byteLength(JSON.stringify(row.payload)) + 1;
        if (size + byteLength(`{"${field}":[]}`) > maxBytes) { drop.push(row.key); continue; } // passt nie
        if (bytes + size > maxBytes) continue; // passt in ein späteres Paket
        bytes += size;
        packet.push(row);
      }
      if (drop.length) await store.removeOutbox(drop);
      if (!packet.length) return tally(0, drop.length, 0);
      const body = { [field]: packet.map((row) => row.payload) };
      const check = validate(schema, body);
      if (!check.ok) {
        // Einzeln prüfen: was den Vertrag verletzt, fällt; der Rest geht beim nächsten Mal.
        const single = catalogSchemas(p)[path === CATALOG_PATHS.PRODUCTS ? 'SHARE_OFFER' : field === 'offers' ? 'SHARE_BUNDLE' : 'SHARE_DETAILS'];
        const bad = packet.filter((row) => !validate(single, row.payload).ok).map((row) => row.key);
        await store.removeOutbox(bad);
        return tally(0, drop.length + bad.length, packet.length - bad.length, 'Vertrag');
      }
      // Direkt vor dem Senden erneut: wer gerade abschaltet, schickt nichts mehr.
      const g = await gate();
      if (g !== 'on') return tally(0, drop.length, packet.length, offReason(g));
      const post = (entries) => call(path, { method: 'POST', body: JSON.stringify({ [field]: entries }), timeoutMs: p.catalogReadTimeoutMs });
      let r = await post(body[field]);
      // Ältere Dienste lehnen das neue Feld ab. Angebotsdaten können dort weiterhin ankommen.
      if (r.kind === 'http' && r.status === 400 && body[field].some((row) => row.searchTerm)) {
        const after = await gate();
        if (after !== 'on') return tally(0, drop.length, packet.length, offReason(after));
        r = await post(body[field].map(({ searchTerm, ...row }) => row));
      }
      const keys = packet.map((row) => row.key);
      if (r.kind === 'http' && r.status === 200 && isObject(r.data) && r.data.live === true) {
        await store.removeOutbox(keys);
        return tally(keys.length, drop.length, 0);
      }
      if (r.kind === 'http' && r.status === 400) {
        await store.removeOutbox(keys);
        return tally(0, drop.length + keys.length, 0, 'HTTP 400');
      }
      const reason = r.kind === 'http' ? (r.status === 200 ? 'catalog_unavailable' : `HTTP ${r.status}`) : r.kind === 'timeout' ? 'timeout' : r.reason;
      return tally(0, drop.length, keys.length, reason);
    }

    async function flushNow() {
      const g = await gate();
      if (g === 'paused') return tally(0, 0, 0, 'main_off');
      if (g === 'off') {
        await clearNow();
        return tally(0, 0, 0, 'sharing_off');
      }
      const p = await paramsNow();
      const schemas = catalogSchemas(p);
      lastFlush = now();
      if (lastFlush < pausedUntil) return tally(0, 0, 0, 'paused');
      const rows = await store.listOutbox(p.localOutboxMax);
      const bundles = rows.filter((row) => row.type === 'bundle');
      const details = rows.filter((row) => row.type === 'details');
      const products = rows.filter((row) => row.type === 'offer');
      const total = tally(0, 0, 0);
      const results = [];
      if (bundles.length) results.push(await sendPacket(CATALOG_PATHS.OFFERS, 'offers', bundles, p, schemas.OFFERS_PUT_REQUEST, p.shareMaxBytes));
      if (products.length) results.push(await sendPacket(CATALOG_PATHS.PRODUCTS, 'offers', products, p, schemas.PRODUCTS_PUT_REQUEST, p.shareMaxBytes));
      if (details.length) results.push(await sendPacket(CATALOG_PATHS.DETAILS, 'details', details, p, schemas.OFFERS_DETAILS_PUT_REQUEST, p.shareDetailsMaxBytes));
      for (const r of results) for (const k of Object.keys(total)) total[k] += r[k];
      const reason = results.map((r) => r.reason).find(Boolean);
      if (reason === 'sharing_off') await clearNow();
      // Katalog im Suchdienst aus: nicht alle shareIntervalMs volle Pakete schicken.
      if (results.some((r) => r.reason === 'HTTP 404')) pausedUntil = now() + p.shareOffPauseMs;
      return reason ? { ...total, reason } : total;
    }

    /** Postausgang jetzt senden (einer zur Zeit); danach, falls noch etwas wartet, neu planen. */
    async function flush() {
      if (flushing) return flushing;
      flushing = (async () => {
        try {
          return await flushNow();
        } catch (err) {
          return tally(0, 0, 0, reasonOf(err));
        } finally {
          flushing = null;
        }
      })();
      const result = await flushing;
      // Aus oder ruhend: nichts neu planen; wieder an plant der Dienst selbst (maintainV2).
      if (result.reason !== 'sharing_off' && result.reason !== 'main_off') {
        const left = await store.listOutbox(1).catch(() => []);
        if (left.length) await schedule();
      }
      return result;
    }

    /**
     * flush höchstens alle shareIntervalMs; ein geplanter Zeitgeber genügt. Nach dem Start
     * des Dienstes sofort: Chrome beendet ihn nach etwa 30 s Leerlauf, ein Zeitgeber hält
     * ihn nicht wach — Wartendes ginge sonst erst bei der übernächsten Aktivität hinaus.
     * Nach 404 erst nach der Pause.
     */
    async function schedule() {
      if (timer) return;
      const p = await paramsNow();
      if (timer) return;
      const t = now();
      const wait = Math.max(0, lastFlush ? lastFlush + p.shareIntervalMs - t : 0, pausedUntil - t);
      timer = setTimer(() => { timer = null; flush().catch(() => {}); }, wait);
    }

    async function clearNow() {
      if (timer) { clearTimer(timer); timer = null; }
      if (store.clearOutbox) return store.clearOutbox();
      const p = await paramsNow();
      // localOutboxMax ist die Obergrenze des Postausgangs: eine Runde leert ihn.
      const rows = await store.listOutbox(p.localOutboxMax);
      if (rows.length) await store.removeOutbox(rows.map((row) => row.key));
    }

    /** Widerruf: laufende Anfragen abbrechen und den Postausgang leeren. */
    async function clear() {
      for (const controller of activeRequests) controller.abort();
      if (flushing) await flushing.catch(() => {});
      await clearNow();
    }

    const guarded = (fn) => async (message) => {
      try {
        return await fn(isObject(message) ? message : {});
      } catch (err) {
        return { ok: false, reason: reasonOf(err) };
      }
    };

    return {
      handlers: {
        [MESSAGES.V2_SHARED_BUNDLES]: guarded(sharedBundles),
        [MESSAGES.V2_SIMILAR_BUNDLES]: guarded(similarBundles),
      },
      flush, schedule, clear,
    };
  }

  const api = Object.freeze({ createShareHandlers });
  root.NOCHBILLIGER_SHARE_V2 = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
