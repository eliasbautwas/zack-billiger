// Brückenlesung eines fremden Angebots: die Antwort
// von mtop.aliexpress.pdp.pc.query für eine Artikelnummer in dasselbe
// Produktprofil wie die eigene Seite umwandeln und den Zustand der Antwort
// bestimmen. Zustände sind getrennt, weil sie Verschiedenes beweisen:
//   "ok"       Artikel gelesen (Profil vorhanden)
//   "gone"     erfolgreiche Antwort, in der AliExpress mit einem belegten
//              Fehlercode meldet, dass der Artikel nicht existiert oder
//              gesperrt ist (GONE_CODES). Einziger Beleg für ein
//              verschwundenes Angebot.
//   "blocked"  Sicherheitsabfrage/Sperre (ret mit RGV587, FAIL_SYS_USER_VALIDATE …)
//   "timeout"  keine Antwort in der Frist (die Brücke antwortet dann selbst)
//   "error"    sonst: Fehlerantwort, unbekannter Fehlercode, fehlende oder
//              unvollständige Daten (auch: weder Varianten noch Preise),
//              oder die Antwort belegt nicht den angefragten Artikel
//              ("other_item": andere Nummer, "no_item_id": keine Nummer).
//              Daten von Artikel B bestätigen nie einen Preis für Artikel A.
// Frist, Sperre, unbekannte Codes und unvollständige Antworten sind nie ein
// Beleg für "gone".
//
// Reine Funktionen; klassisches Skript (globalThis.NOCHBILLIGER_OFFER_READING),
// braucht src/shared/page-profile.js (NOCHBILLIGER_PROFILE) davor.

(function (root) {
  const profileApi = root.NOCHBILLIGER_PROFILE || (typeof module === 'object' && typeof require === 'function' ? require('./page-profile.js') : null);

  // Fehlercodes in GLOBAL_DATA.globalData.errorCode, die ein verschwundenes
  // Angebot belegen (auf echten Seiten beobachtet): Artikel existiert
  // nicht, Artikel ohne verfügbare SKU gesperrt, Händler gesperrt. Andere Codes
  // sind unbekannt und damit "error".
  const GONE_CODES = Object.freeze(['SITEM_NOT_EXIST', 'SITEM_BAN_NO_AVAIL_SKU', 'SSELLER_BAN_DSA']);

  // Kennungen in ret, die AliExpress bei Sicherheitsabfrage oder Sperre schickt.
  const BLOCK_RET = /RGV587|FAIL_SYS_USER_VALIDATE|FAIL_SYS_ILLEGAL_ACCESS|FAIL_SYS_TRAFFIC_LIMIT|FAIL_SYS_SESSION_EXPIRED|punish|captcha|x5sec|baxia|deny/i;
  const SUCCESS_RET = /^SUCCESS/i;

  const retList = (ret) => (Array.isArray(ret) ? ret.map(String) : ret ? [String(ret)] : []);

  /**
   * Antwort in Zustand umwandeln. answer: was die Brücke per postMessage
   * zurückgibt ({ ok, ret, result, error }) oder die rohe mtop-Antwort
   * ({ ret, data: { result } }). requestedId: angefragte Artikelnummer.
   * Rückgabe { status, reason, ret, profile }.
   */
  function parseBridgeResponse(answer, { requestedId = null } = {}) {
    const ret = retList(answer?.ret);
    const result = answer?.result ?? answer?.data?.result ?? null;
    const base = { ret, profile: null };
    if (ret.some((r) => BLOCK_RET.test(r))) return { ...base, status: 'blocked', reason: ret.find((r) => BLOCK_RET.test(r)) };
    if (answer?.error === 'timeout') return { ...base, status: 'timeout', reason: 'timeout' };
    if (answer?.ok === false || answer?.error) return { ...base, status: 'error', reason: String(answer?.error || 'mtop') };
    if (!ret.some((r) => SUCCESS_RET.test(r))) return { ...base, status: 'error', reason: ret[0] || 'no-ret' };
    if (!result || typeof result !== 'object') return { ...base, status: 'error', reason: 'no-result' };
    const global = result.GLOBAL_DATA?.globalData;
    const errorCode = global && typeof global.errorCode === 'string' ? global.errorCode.trim() : '';
    if (errorCode) return { ...base, status: GONE_CODES.includes(errorCode) ? 'gone' : 'error', reason: errorCode };
    const hasSkus = Array.isArray(result.SKU?.skuPaths) && result.SKU.skuPaths.length > 0;
    const hasPrices = result.PRICE && typeof result.PRICE === 'object' && Object.keys(result.PRICE.skuIdStrPriceInfoMap || result.PRICE.skuPriceInfoMap || {}).length > 0;
    if (!global) return { ...base, status: 'error', reason: 'incomplete' };
    if (!hasSkus && !hasPrices) return { ...base, status: 'error', reason: 'no-sku-no-price' };
    const profile = profileApi.profileFromPdpResult(result, { source: 'bridge' });
    if (!profile) return { ...base, status: 'error', reason: 'unreadable' };
    // Artikelbindung: auch eine Weiterleitung auf einen anderen Artikel bleibt unbestätigt.
    if (requestedId) {
      if (!profile.id) return { ...base, status: 'error', reason: 'no_item_id' };
      if (String(requestedId) !== profile.id) return { ...base, status: 'error', reason: 'other_item' };
    }
    return { ...base, status: 'ok', reason: null, profile };
  }

  /**
   * Treffer einer Suchseite (window._dida_config_._init_data_) oder einer
   * Bildsuche (mtop…recommend, appId der Bildsuche) als Liste
   * readItemCard-Einträge mit Rang. source: "search_page" | "image_search" | ….
   */
  function readSearchItems(items, source) {
    const out = [];
    (Array.isArray(items) ? items : []).forEach((item, index) => {
      const card = profileApi.readItemCard(item, { module: source, rank: index + 1 });
      if (card) out.push(card);
    });
    return out;
  }

  // Eingebettete Suchdaten der Suchseite: window._dida_config_._init_data_ = { data: {…} }.
  const INIT_DATA_RE = /_init_data_\s*=\s*\{\s*data\s*:\s*/;

  /**
   * Eingebettete Suchdaten aus dem HTML einer Suchseite. Das Objekt wird ab dem
   * Einstieg mit gezählten Klammern gelesen (Zeichenketten beachtet), nicht bis
   * zu einer festen Endmarke. Rückgabe { data } oder { error: "no_init" |
   * "bad_json" }.
   */
  function readInitData(html) {
    const text = typeof html === 'string' ? html : '';
    const start = INIT_DATA_RE.exec(text);
    if (!start) return { error: 'no_init' };
    const json = profileApi.balancedJson(text, start.index + start[0].length);
    if (!json) return { error: 'bad_json' };
    try { return { data: JSON.parse(json) }; } catch { return { error: 'bad_json' }; }
  }

  /** Kartenliste aus Suchdaten finden (itemList.content in beliebiger Tiefe). */
  function findItemList(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (Array.isArray(node.itemList?.content)) return node.itemList.content;
    for (const value of Object.values(node)) {
      const found = findItemList(value, depth + 1);
      if (found) return found;
    }
    return null;
  }

  const api = { parseBridgeResponse, readSearchItems, findItemList, readInitData, BLOCK_RET, GONE_CODES };
  root.NOCHBILLIGER_OFFER_READING = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
