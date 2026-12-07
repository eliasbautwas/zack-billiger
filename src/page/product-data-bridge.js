// Brücke im Seitenkontext (world: MAIN) auf AliExpress-Produktseiten. Kennt
// genau drei feste Operationen (docs/browsersuche-vertrag.md, Abschnitt 5):
//
// - op "detail" (auch ohne op): Produktdaten (Varianten, Preise, Versand) eines
//   anderen Artikels über die Bibliothek, mit der die Seite ihre eigenen Daten
//   lädt (window.lib.mtop, Abfrage mtop.aliexpress.pdp.pc.query). Antwort
//   { ok, ret, result?, error? }.
// - op "own": die Startmodule des eigenen Artikels, ohne Abruf. Seiten mit
//   _d_c_.isCSR betten sie nicht ein, sondern laden sie per Skript nach; die
//   Antwort hält die Seite unter window.__INIT_DATA_CALLBACK__ (beliebig oft
//   abfragbar). Wartet höchstens waitMs auf sie. Antwort { ok, result?, error? };
//   result nur mit den Modulen und Feldern, die das Profil braucht (ownSlice).
// - op "search": eine Suchseite als JSON über POST /fn/search-pc/index, wie die
//   Suchseite selbst beim Sortieren.
//   Läuft als XMLHttpRequest im Seitenkontext, damit die Seite ihre Kopfzeile
//   bx-v selbst anhängt; eigene Kopfzeile nur Content-Type. Antwort { ok,
//   status, finalUrl, text?, bytes, ms, retryAfter?, error? }; ok = Antwort erhalten (Status
//   bewertet der Ausführer), Text über maxBytes wird nicht übergeben
//   (error "too_large").
//
// AliExpress signiert die Abfragen selbst; die Erweiterung fälscht keine
// Kopfzeilen und umgeht keine Sicherheitsabfrage. Keine Adressen oder
// Schnittstellennamen von außen. Felder werden streng geprüft; ungültige
// Anfragen bekommen { ok: false, error: "invalid" }. Anfragen kommen per
// window.postMessage vom Skript der Erweiterung (fetch-client.js), die
// Antwort geht auf demselben Weg zurück — je Anfrage
// genau eine, mit derselben id. Die Nachrichtennamen stehen auch in
// src/shared/messages.js (PAGE_BRIDGE); tests/manifest.test.mjs prüft, dass sie
// gleich sind.
//
// Fristen detail: mtop bekommt 7 s (MTOP_TIMEOUT_MS). Nach einer
// Sicherheitsabfrage ruft mtop oft keinen der beiden Rückrufe auf; dann
// antwortet die Brücke nach 7,5 s (TIMEOUT_MS) selbst mit { ok: false, error:
// 'timeout', ret: [] }. Die Frist des Aufrufers liegt darüber und greift nur,
// wenn die Brücke gar nicht geladen ist.
// Fristen search: xhr.timeout = timeoutMs der Anfrage; zur Sicherheit antwortet
// die Brücke nach timeoutMs + 0,5 s selbst mit error "timeout".
//
// Daneben liest die Brücke die Seitendaten des eigenen Artikels für „Preis mit
// Versand“ (src/content/price-total.js) mit — selbst fragt sie
// dafür nichts ab. Die isolierte Welt sieht window._d_c_ nicht sicher, die Seite
// legt es per Skript ab. Gelesen werden die Startmodule (RENDER-Eintrag von
// _d_c_, sonst die nachgeladene Antwort der Seite über __INIT_DATA_CALLBACK__
// oder die erste beobachtete pdp.pc.query-Antwort für den eigenen Artikel;
// eigene Detail-Lesungen der Erweiterung sind gekennzeichnet und zählen nie, auch
// nicht für den eigenen Artikel — sie fragen ohne Lieferadresse und kennen etwa
// den Kombi-Preis nicht) und die Antworten auf
// mtop.aliexpress.pdp.pc.adjust, mit denen die Seite Preis und Versand nach einem
// Wechsel von Variante, Menge oder Lieferart neu holt. Dafür umhüllt sie
// lib.mtop.request: Argumente, this und Rückgabe bleiben unverändert, beobachtet
// wird nur das zurückgegebene Promise, eigene Fehler bleiben still.
//
// Jede adjust-Anfrage bekommt eine laufende Nummer (asked) und wird schon beim Absenden
// gemeldet: Ab da gilt der bisherige Stand nicht mehr. Angenommen wird nur die Antwort zur
// neuesten Anfrage; eine überholte oder fehlgeschlagene lässt den Stand offen. Weiter geht nur
// ein Ausschnitt (pdpSlice: Preise, Staffeln, Varianten, Versand der Lieferoptionen mit Versand-
// und Lieferland als Ländercode, Steuerhinweis, Menge; keine Adressen oder Sitzungsdaten)
// als { type: STATE, productId, start, asked, adjust, request: { seq, quantity, skuId,
// deliveryOption } } — nach jeder Änderung und auf Anfrage (STATE_REQUEST). Namen auch in messages.js (PDP_STATE).
//
// Auf Kombi-Knaller-Seiten (/ssr/<zahl>/BundleDeals…) ist der eigene Artikel der des
// Produkt-Pop-ups: Die Seite selbst fragt pdp.pc.query nie, das Pop-up fragt sie (mit
// ext minidetail) für seinen Artikel und danach pdp.pc.adjust wie die Produktseite. Jede
// solche Abfrage eines anderen Artikels beginnt einen neuen Stand; op "own" liefert die
// Startmodule des zuletzt geöffneten Pop-ups.

(function () {
  const REQUEST = 'nochbilliger-product-data-request';
  const ANSWER = 'nochbilliger-product-data-answer';
  const API = 'mtop.aliexpress.pdp.pc.query';
  const MTOP_TIMEOUT_MS = 7000;
  const TIMEOUT_MS = 7500; // eigene Frist der Brücke, etwas länger als die von mtop
  const SEARCH_PATH = '/fn/search-pc/index';
  const SORTS = ['default', 'price_asc'];
  const MAX_PAGE = 5;
  const SEARCH_TIMEOUT_RANGE = [1000, 30000];
  const MAX_BYTES_DEFAULT = 3 * 1024 * 1024;
  const MAX_BYTES_RANGE = [64 * 1024, 8 * 1024 * 1024];
  // Anfrageobjekte der eigenen Detail-Lesungen: die Mitlese-Hülle um mtop überspringt sie.
  const ownRequests = new WeakSet();

  function cookieValue(name, key) {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    if (!match) return '';
    return new URLSearchParams(decodeURIComponent(match[1])).get(key) || '';
  }

  const inRange = (n, [lo, hi]) => Number.isInteger(n) && n >= lo && n <= hi;

  /** Geprüfte Felder einer Suchanfrage oder null. */
  function searchFields(data) {
    if (typeof data.query !== 'string') return null;
    const query = data.query.replace(/\s+/g, ' ').trim();
    // eslint-disable-next-line no-control-regex
    if (!query || query.length > 300 || /[\u0000-\u001f\u007f]/.test(query)) return null;
    const page = data.page === undefined ? 1 : data.page;
    if (!inRange(page, [1, MAX_PAGE])) return null;
    const sort = data.sort === undefined ? 'default' : data.sort;
    if (!SORTS.includes(sort)) return null;
    if (typeof data.pageVersion !== 'string' || !/^[\w.:-]{1,128}$/.test(data.pageVersion)) return null;
    if (!inRange(data.timeoutMs, SEARCH_TIMEOUT_RANGE)) return null;
    const maxBytes = data.maxBytes === undefined ? MAX_BYTES_DEFAULT : data.maxBytes;
    if (!inRange(maxBytes, MAX_BYTES_RANGE)) return null;
    return { query, page, sort, pageVersion: data.pageVersion, timeoutMs: data.timeoutMs, maxBytes };
  }

  function detail(productId, reply) {
    const request = window.lib?.mtop?.request;
    if (typeof request !== 'function') {
      reply({ ok: false, error: 'no-mtop' });
      return;
    }
    // Sprache, Währung und Land wie die Seite selbst.
    const locale = cookieValue('aep_usuc_f', 'b_locale');
    const country = cookieValue('aep_usuc_f', 'region') || 'DE';
    const data = {
      productId: String(productId),
      _lang: `${(locale.split('_')[0] || 'en')}_${country}`,
      _currency: cookieValue('aep_usuc_f', 'c_tp') || 'EUR',
      country,
      province: '',
      city: '',
      channel: '',
      pdp_ext_f: '',
      pdpNPI: '',
      sourceType: '',
      clientType: 'pc',
      ext: '{}',
    };
    reply.timer(TIMEOUT_MS, { ok: false, error: 'timeout', ret: [] });
    const options = { api: API, v: '1.0', type: 'GET', dataType: 'originaljsonp', timeout: MTOP_TIMEOUT_MS, data };
    ownRequests.add(options);
    try {
      request(options,
        (res) => reply({ ok: true, ret: res?.ret || [], result: res?.data?.result || null }),
        (err) => reply({ ok: false, ret: err?.ret || [], error: 'mtop' }));
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
    }
  }

  function search(fields, reply) {
    const t0 = Date.now();
    const base = () => ({ status: 0, finalUrl: '', bytes: 0, ms: Date.now() - t0 });
    let xhr = null;
    const fail = (error, extra = {}) => reply({ ok: false, ...base(), ...extra, error });
    // Rückfall, falls der XMLHttpRequest keines seiner Ereignisse liefert.
    // Erst antworten, dann abbrechen: abort() löst onabort sofort aus.
    reply.timer(fields.timeoutMs + 500, null, () => {
      fail('timeout');
      try { xhr?.abort(); } catch { /* schon beendet */ }
    });
    try {
      xhr = new XMLHttpRequest();
      xhr.open('POST', SEARCH_PATH);
      xhr.timeout = fields.timeoutMs;
      xhr.setRequestHeader('Content-Type', 'application/json;charset=UTF-8');
      const tooLarge = (bytes) => {
        fail('too_large', { status: xhr.status || 0, finalUrl: xhr.responseURL || '', bytes });
        try { xhr.abort(); } catch { /* schon beendet */ }
      };
      xhr.onreadystatechange = () => {
        if (xhr.readyState !== 2) return; // HEADERS_RECEIVED
        const length = Number(xhr.getResponseHeader('Content-Length'));
        if (length > fields.maxBytes) tooLarge(length);
      };
      xhr.onprogress = (event) => {
        if (event.loaded > fields.maxBytes) tooLarge(event.loaded);
      };
      xhr.ontimeout = () => fail('timeout');
      xhr.onerror = () => fail('network');
      xhr.onabort = () => fail('aborted');
      xhr.onload = () => {
        const text = String(xhr.responseText || '');
        const extra = { status: xhr.status, finalUrl: xhr.responseURL || '', bytes: text.length };
        const retryAfter = String(xhr.getResponseHeader('Retry-After') || '').slice(0, 64);
        if (retryAfter) extra.retryAfter = retryAfter;
        if (text.length > fields.maxBytes) fail('too_large', extra);
        else reply({ ok: true, ...base(), ...extra, text });
      };
      const data = { g: 'y', SearchText: fields.query };
      if (fields.page > 1) data.page = fields.page;
      if (fields.sort === 'price_asc') data.sortType = 'price_asc';
      data.origin = 'y';
      data.streamId = crypto.randomUUID();
      xhr.send(JSON.stringify({ pageVersion: fields.pageVersion, target: 'root', data, eventName: 'onChange', dependency: [] }));
    } catch (err) {
      fail(`exception:${String(err?.message || err).slice(0, 80)}`);
    }
  }

  // ------------------------------------------------------------ Seitendaten für „Preis mit Versand“

  const STATE_REQUEST = 'nochbilliger-pdp-state-request';
  const STATE = 'nochbilliger-pdp-state';
  const ADJUST_API = 'mtop.aliexpress.pdp.pc.adjust';
  const WRAPPED = 'nochbilligerWatched'; // Kennzeichen am Umhüller: nie doppelt umhüllen
  const START_TRIES = 15; // Startdaten und lib.mtop erscheinen nach dem Laden: so oft je 1 s nachsehen
  const BIZ_KEYS = ['deliveryOptionCode', 'deliveryProviderCode', 'deliveryProviderName', 'company', 'shippingFee',
    'displayAmount', 'displayCurrency', 'logisticsComposeThreshold', 'deliveryDayMin', 'deliveryDayMax', 'quantity'];
  // Kombi-Seite: der eigene Artikel wechselt mit dem Pop-up (popupQuery).
  const KOMBI = /^\/ssr\/\d{1,12}\/BundleDeals/.test(String(location.pathname || ''));
  let ownId = (String(location.pathname || '').match(/\/item\/(\d{1,24})\.html/) || [])[1] || null;
  let popupStart = null; // Kombi: Startmodule des Pop-ups für op "own" (ownSlice)
  let popupSeq = 0; // Kombi: Antworten zu einem älteren Pop-up zählen nicht
  const popupWaiters = new Set(); // op "own", bevor das Pop-up seine Daten hat
  let start = null; // Ausschnitt der Startmodule
  let adjustSeq = 0; // laufende Nummer aller adjust-Anfragen
  let asked = 0; // Nummer der neuesten adjust-Anfrage des eigenen Artikels (0: keine)
  let adjust = null; // Ausschnitt der Antwort auf genau diese Anfrage, sonst null
  let adjustRequest = null; // { seq, quantity, skuId, deliveryOption } dieser Anfrage

  const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const list = (v) => (Array.isArray(v) ? v : []);
  function pick(obj, keys) {
    const out = {};
    if (isObj(obj)) for (const key of keys) if (obj[key] !== undefined && obj[key] !== null) out[key] = obj[key];
    return out;
  }
  function parseJson(text) {
    try { return JSON.parse(text); } catch { return null; }
  }

  /** Nur die Module und Felder, die Preis, Versand und Auswahl brauchen; sonst null. */
  function pdpSlice(result) {
    if (!isObj(result)) return null;
    const { PRICE, LADDER_PRICE, SKU, SHIPPING, QUANTITY_PC, GLOBAL_DATA, PRICE_EXTEND } = result;
    const out = {};
    if (isObj(PRICE)) {
      const map = {};
      for (const [id, info] of Object.entries(isObj(PRICE.skuIdStrPriceInfoMap) ? PRICE.skuIdStrPriceInfoMap : {})) {
        map[id] = pick(info, ['salePriceLocal', 'salePriceString']);
      }
      out.PRICE = { ...pick(PRICE, ['productId', 'selectedSkuId', 'priceLocalConfig']), skuIdStrPriceInfoMap: map };
    }
    if (isObj(LADDER_PRICE) && isObj(LADDER_PRICE.ladderPriceViewMap)) {
      const map = {};
      for (const [id, steps] of Object.entries(LADDER_PRICE.ladderPriceViewMap)) {
        map[id] = list(steps).map((s) => pick(s, ['bulkQuantity', 'bulkPrice', 'formattedBulkPrice']));
      }
      out.LADDER_PRICE = { ladderPriceViewMap: map };
    }
    if (isObj(SKU)) {
      out.SKU = {
        ...pick(SKU, ['selectedSkuIdStr', 'selectedSkuId']),
        skuPaths: list(SKU.skuPaths).map((p) => pick(p, ['skuIdStr', 'skuId', 'skuAttr', 'salable'])),
        skuProperties: list(SKU.skuProperties).map((p) => ({
          ...pick(p, ['skuPropertyId', 'skuPropertyName']),
          skuPropertyValues: list(p?.skuPropertyValues).map((v) => pick(v, ['propertyValueIdLong', 'propertyValueId',
            'propertyValueDisplayName', 'propertyValueDefinitionName', 'propertyValueName'])),
        })),
      };
    }
    if (isObj(SHIPPING)) {
      out.SHIPPING = {
        ...pick(SHIPPING, ['selectedDeliveryOptionCode']),
        // Versand- und Lieferland nur als Ländercode (Einfuhrabgabe), keine Orte.
        deliveryLayoutInfo: list(SHIPPING.deliveryLayoutInfo).map((l) => ({ bizData: pick(l?.bizData, [...BIZ_KEYS, 'shipFromCode', 'shipToCode']) })),
      };
    }
    // Steuerhinweis („Zölle werden an der Kasse berechnet“) für die Einfuhrabgabe.
    const tax = PRICE_EXTEND?.taxInfo?.content;
    if (typeof tax === 'string') out.PRICE_EXTEND = { taxInfo: { content: tax.slice(0, 300) } };
    if (isObj(QUANTITY_PC)) out.QUANTITY_PC = { currentSkuQuantityView: pick(QUANTITY_PC.currentSkuQuantityView, ['currentCount']) };
    const productId = GLOBAL_DATA?.globalData?.productId ?? PRICE?.productId;
    if (productId != null) out.GLOBAL_DATA = { globalData: { productId: String(productId) } };
    return Object.keys(out).length ? out : null;
  }

  function postState() {
    // Kombi-Seite: auch ohne Startdaten, sobald das Pop-up einen Artikel nennt (Wechsel sichtbar).
    if (!start && !adjust && !(KOMBI && ownId)) return;
    window.postMessage({ type: STATE, productId: ownId, start, asked, adjust, request: adjustRequest }, location.origin);
  }

  // ------------------------------------------------------------ Startmodule des eigenen Artikels

  const OWN_WAIT_RANGE = [0, 20000];
  const OWN_MODULES = ['PRODUCT_TITLE', 'HEADER_IMAGE_PC', 'PRODUCT_PROP_PC', 'SKU', 'PRICE', 'LADDER_PRICE', 'PRICE_BANNER', 'PRICE_EXTEND'];
  let initAsked = false; // __INIT_DATA_CALLBACK__ für die Startdaten nur einmal fragen

  /** Gehören die Module zum eigenen Artikel? Ohne Artikelnummer in den Daten: ja (wie bisher). */
  function forOwn(result) {
    if (!isObj(result)) return false;
    const id = result.GLOBAL_DATA?.globalData?.productId ?? result.PRICE?.productId;
    return id == null || String(id) === ownId;
  }

  /** Eingebettete Startmodule (RENDER-Eintrag von _d_c_) oder null; CSR-Seiten lassen ihn leer. */
  function renderData() {
    const events = window._d_c_?.lifeCycleEventList;
    const render = Array.isArray(events) ? events.find((e) => e?.type === 'RENDER' && isObj(e.data)) : null;
    return render && Object.keys(render.data).length ? render.data : null;
  }

  /** Nachgeladene Startmodule der Seite (Promise auf result oder null); null, wenn die Seite keine anbietet. */
  function initData() {
    const callback = window.__INIT_DATA_CALLBACK__;
    if (typeof callback !== 'function') return null;
    return new Promise(callback).then((res) => (isObj(res?.data?.result) ? res.data.result : null), () => null);
  }

  /** Startmodule des eigenen Artikels (Promise auf result oder null). */
  function ownStart() {
    const render = renderData();
    if (render) return Promise.resolve(forOwn(render) ? render : null);
    return (initData() || Promise.resolve(null)).then((result) => (forOwn(result) ? result : null));
  }

  /** Nur Module und Felder fürs Profil (page-profile.js, profileFromPdpResult); keine Adressen. */
  function ownSlice(result) {
    const out = {};
    for (const key of OWN_MODULES) if (isObj(result[key])) out[key] = result[key];
    const g = result.GLOBAL_DATA?.globalData;
    if (isObj(g)) {
      const clc = g.eventInfo?.clcEvent;
      out.GLOBAL_DATA = { globalData: pick(g, ['productId', 'subject', 'categoryPath', 'storeName']) };
      if (isObj(clc)) {
        out.GLOBAL_DATA.globalData.eventInfo = { clcEvent: { ...pick(clc, ['promotions']), categoryInfo: pick(clc.categoryInfo, ['categoryIds']) } };
      }
    }
    if (isObj(result.SHIPPING)) {
      out.SHIPPING = {
        ...pick(result.SHIPPING, ['selectedDeliveryOptionCode']),
        deliveryLayoutInfo: list(result.SHIPPING.deliveryLayoutInfo).map((l) => ({ bizData: pick(l?.bizData, [...BIZ_KEYS, 'shipToCode', 'shipFromCode']) })),
      };
    }
    if (isObj(result.DESC)) out.DESC = pick(result.DESC, ['text', 'content']);
    if (isObj(result.SHOP_CARD_PC)) out.SHOP_CARD_PC = pick(result.SHOP_CARD_PC, ['storeName']);
    return out;
  }

  function own(waitMs, reply) {
    if (KOMBI) {
      reply.timer(waitMs, { ok: false, error: 'timeout' });
      if (popupStart) { reply({ ok: true, result: popupStart }); return; }
      popupWaiters.add(reply);
      return;
    }
    if (!ownId) {
      reply({ ok: false, error: 'none' });
      return;
    }
    reply.timer(waitMs, { ok: false, error: 'timeout' });
    ownStart().then((result) => reply(result ? { ok: true, result: ownSlice(result) } : { ok: false, error: 'none' }),
      () => reply({ ok: false, error: 'none' }));
  }

  function readStart() {
    if (start || !ownId || KOMBI) return;
    const render = renderData();
    if (render) {
      const slice = forOwn(render) ? pdpSlice(render) : null;
      if (!slice) return;
      start = slice;
      postState();
      return;
    }
    const pending = initAsked ? null : initData();
    if (!pending) return;
    initAsked = true;
    pending.then((result) => {
      if (start || !forOwn(result)) return;
      const slice = pdpSlice(result);
      if (!slice) return;
      start = slice;
      postState();
    }, () => {});
  }

  /** Daten einer mtop-Anfrage (Objekt, JSON-Text oder mit params als JSON-Text). */
  function requestData(options) {
    let data = options?.data;
    if (typeof data === 'string') data = parseJson(data);
    if (isObj(data) && typeof data.params === 'string') data = { ...data, ...(parseJson(data.params) || {}) };
    return isObj(data) ? data : {};
  }

  /**
   * Kombi-Seite: Das Pop-up fragt pdp.pc.query für seinen Artikel. Jedes Öffnen beginnt einen
   * neuen Stand (das Pop-up stellt Variante und Menge zurück); frühere adjust-Antworten zählen nicht.
   */
  function popupQuery(productId, result) {
    if (!/^\d{6,24}$/.test(productId)) return;
    const seq = (popupSeq += 1);
    ownId = productId;
    asked = 0;
    adjust = null;
    adjustRequest = null;
    start = null;
    popupStart = null;
    // Sofort melden: sonst stünden Knopf und Preiszeile des vorigen Artikels im neuen Pop-up.
    postState();
    result.then((res) => {
      try {
        const full = res?.data?.result;
        const slice = seq === popupSeq && forOwn(full) ? pdpSlice(full) : null;
        if (!slice) return;
        start = slice;
        popupStart = ownSlice(full);
        for (const waiter of popupWaiters) waiter({ ok: true, result: popupStart });
        popupWaiters.clear();
        postState();
      } catch { /* nur Beobachtung */ }
    }, () => {});
  }

  function observe(options, result) {
    if (isObj(options) && ownRequests.has(options)) return;
    const api = String(options?.api || '').toLowerCase();
    if ((api !== ADJUST_API && api !== API) || typeof result?.then !== 'function') return;
    const data = requestData(options);
    const productId = data.productId == null ? '' : String(data.productId);
    if (KOMBI && api === API) { popupQuery(productId, result); return; }
    // Startdaten nur einmal: spätere Abfragen (anderer Skripte) ersetzen sie nicht.
    if (api === API && start) return;
    // adjust fragt nur die Seite selbst; Abfragen anderer Artikel zählen nicht.
    if (api === API ? productId !== ownId : productId && productId !== ownId) return;
    let request = null;
    if (api === ADJUST_API) {
      const quantity = Number(data.quantity);
      const option = data.selectedDeliveryOptionCode ?? data.deliveryOptionCode;
      request = {
        seq: (adjustSeq += 1),
        quantity: Number.isInteger(quantity) && quantity >= 1 && quantity <= 100000 ? quantity : null,
        skuId: (String(data.selectedSkuIds ?? data.skuId ?? '').match(/\d{6,25}/) || [null])[0],
        deliveryOption: typeof option === 'string' && /^[\w.-]{1,64}$/.test(option) ? option : null,
      };
      // Ab jetzt rechnet die Seite neu: der bisherige Stand gilt nicht mehr.
      asked = request.seq;
      adjust = null;
      adjustRequest = null;
      postState();
    }
    const popup = popupSeq;
    result.then((res) => {
      try {
        // Kombi: Antwort zu einem inzwischen anderen Pop-up.
        if (popup !== popupSeq) return;
        // Nur die Antwort zur neuesten Anfrage zählt (schnelle Klicks).
        if (request && request.seq !== asked) return;
        const slice = pdpSlice(res?.data?.result);
        if (!slice) return;
        if (!request) {
          if (start) return;
          start = slice;
        } else {
          adjust = slice;
          adjustRequest = request;
        }
        postState();
      } catch { /* nur Beobachtung */ }
    }, () => {});
  }

  /** lib.mtop.request umhüllen; true, sobald das (einmal) geschehen ist. */
  function watchMtop() {
    const mtop = window.lib?.mtop;
    const original = mtop?.request;
    if (typeof original !== 'function') return false;
    if (original[WRAPPED]) return true;
    const watched = function (options) {
      const result = original.apply(this, arguments);
      try { observe(options, result); } catch { /* nur Beobachtung */ }
      return result;
    };
    watched[WRAPPED] = true;
    try {
      mtop.request = watched;
    } catch {
      return false;
    }
    return mtop.request === watched;
  }

  if (ownId || KOMBI) {
    let tries = 0;
    let watching = false;
    const poll = () => {
      try {
        readStart();
        watching = watching || watchMtop();
      } catch { /* Seite noch im Aufbau */ }
      tries += 1;
      if (((!start && !KOMBI) || !watching) && tries < START_TRIES) setTimeout(poll, 1000);
    };
    poll();
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    if (event.data?.type === STATE_REQUEST) {
      try { readStart(); } catch { /* Seite noch im Aufbau */ }
      postState();
      return;
    }
    if (event.data?.type !== REQUEST) return;
    const data = event.data;
    const id = data.id;
    // Ohne gültige Kennung kann keine Antwort zugeordnet werden.
    if (typeof id !== 'string' || !/^[\w.:-]{1,128}$/.test(id)) return;
    let answered = false;
    let timer = null;
    // Nur die erste Antwort zählt (Rückruf, Ereignis oder eigene Frist).
    const reply = (answer) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      window.postMessage({ type: ANSWER, id, ...answer }, location.origin);
    };
    reply.timer = (ms, answer, onFire) => {
      timer = setTimeout(() => (onFire ? onFire() : reply(answer)), ms);
    };
    const op = data.op === undefined ? 'detail' : data.op;
    if (op === 'detail') {
      if (!/^\d{6,20}$/.test(String(data.productId ?? ''))) reply({ ok: false, error: 'invalid' });
      else detail(data.productId, reply);
      return;
    }
    if (op === 'search') {
      const fields = searchFields(data);
      if (!fields) reply({ ok: false, error: 'invalid' });
      else search(fields, reply);
      return;
    }
    if (op === 'own') {
      if (!inRange(data.waitMs, OWN_WAIT_RANGE)) reply({ ok: false, error: 'invalid' });
      else own(data.waitMs, reply);
      return;
    }
    reply({ ok: false, error: 'invalid' });
  });
})();
