// Kombi-Knaller-Seiten (/ssr/<zahl>/BundleDeals…): reine Funktionen für die
// Kombi-Leiste (src/content/bundle-bar.js), das Merken der
// Abkürzungen (content-script.js) und das Popup. Kein Seiten-, Speicher- oder
// Netzwerkzugriff.
//
// Treffer der Leiste kommen aus drei Quellen in derselben Form (Item): Karten der
// offenen Seite, wie offer-read.js sie liest (fromPageCard), die selbst nachgeladenen
// Kategorien der Seite (normalizeItem; Kombi-Feed, apps/zack-billiger/src/content/kombi-feed.js)
// und Datensätze der gemeinsamen Datenbank (fromRecord).
//
// Seitenbild (Recherche ohne Anmeldung): Die erste Seite steckt in
// window.__INIT_DATA__ (Module mit compName, fields.data = Kategorie-Tabs; nur
// der erste Tab trägt products). Weitere Seiten liefert
// mtop.aliexpress.fc.gateway.campaign.data mit page, pageSize, streamId und
// resources [{ id, reqExt }]. Zwei Feldvarianten der Artikel: BundleDeals2
// (id, title, imageUrl "//…", localizedAssignToolMinPriceInfo "1,99€|1|99",
// skuList als JSON-Text, detailUrl mit pdp_ext_f sku_id) und
// BundleDealsDutyCovered (itemId, minPrice, …). Mit anderem Konto, Land oder
// anderer Währung können Namen und Felder abweichen — deshalb wird nach
// Listen mit products gesucht statt nach festen Modulnamen, und Unbekanntes
// bleibt leer statt geraten.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_BUNDLE); Node-Tests holen es per require.

(function (root) {
  const DAY_MS = 24 * 60 * 60 * 1000;
  // Abkürzungen: diese beiden gibt es immer; BundleDeals ohne Zahl ist eine
  // Fehlerseite, BundleDeals3 nur ein Warenkorb ohne Artikelliste.
  const DEFAULT_PATHS = Object.freeze(['/ssr/300000512/BundleDeals2', '/ssr/300000512/BundleDealsDutyCovered']);
  const NO_LIST_NAMES = Object.freeze(['BundleDeals', 'BundleDeals3']);
  const NAMES = Object.freeze({ BundleDeals2: 'Kombi-Knaller', BundleDealsDutyCovered: 'Kombi ohne Zoll' });
  const SHORTCUTS_KEY = 'bundleShortcuts';
  const SHORTCUT_TTL_MS = 30 * DAY_MS; // lange nicht mehr verlinkt: verschwindet
  const SHORTCUT_TOUCH_MS = DAY_MS; // lastSeen höchstens einmal am Tag schreiben
  const SHORTCUTS_MAX = 6;
  const SHORTCUTS_STORED_MAX = 30;
  const BRIDGE_QUERY_MAX = 80;
  const BRIDGE_ITEMS_MAX = 60;
  const PATH_RE = /^\/ssr\/(\d{1,12})\/(BundleDeals[A-Za-z0-9_-]{0,48})$/;
  // Kombi-Brücke öffnet nur Kanäle unter /ssr/300000512/, wo die Seitenbrücken im Manifest laufen.
  const BRIDGE_PATH_RE = /^\/ssr\/300000512\/(BundleDeals[A-Za-z0-9_-]{0,48})$/;
  const ID_RE = /^\d{6,20}$/;
  const SKU_RE = /^\d{1,24}$/;
  const CURRENCY_RE = /^[A-Z]{3}$/;

  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const clean = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

  function idOf(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
    return typeof value === 'string' && ID_RE.test(value.trim()) ? value.trim() : null;
  }

  function skuOf(value) {
    if (typeof value === 'number' && Number.isSafeInteger(value)) value = String(value);
    return typeof value === 'string' && SKU_RE.test(value.trim()) ? value.trim() : null;
  }

  function aliUrl(href, base = 'https://www.aliexpress.com') {
    try {
      const text = String(href ?? '').trim();
      if (!text) return null;
      const url = new URL(text.startsWith('//') ? `https:${text}` : text, base);
      return url.protocol === 'https:' && /(^|\.)aliexpress\.com$/i.test(url.hostname) ? url : null;
    } catch {
      return null;
    }
  }

  // ------------------------------------------------------------ Pfade und Abkürzungen

  /** Pfad einer Kombi-Knaller-Seite (/ssr/<zahl>/BundleDeals…) aus einer Adresse, sonst null. */
  function bundlePath(href) {
    const url = aliUrl(href);
    if (!url) return null;
    const path = url.pathname.replace(/\/+$/, '');
    return PATH_RE.test(path) ? path : null;
  }

  const lastPart = (path) => String(path).split('/').pop();
  const hasNoList = (path, entry) => NO_LIST_NAMES.includes(lastPart(path)) || entry?.noList === true;

  /** Lesbarer Name: bekannte Seiten fest, sonst aus dem Pfad („BundleDealsSummer“ → „Kombi Summer“). */
  function shortcutName(path) {
    const name = lastPart(path);
    if (NAMES[name]) return NAMES[name];
    const rest = name.replace(/^BundleDeals/, '').replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z0-9])/g, '$1 $2').trim();
    return rest ? `Kombi ${rest}` : 'Kombi';
  }

  function readStored(stored) {
    const out = {};
    if (!isObject(stored)) return out;
    for (const [path, entry] of Object.entries(stored)) {
      if (!PATH_RE.test(path) || !isObject(entry)) continue;
      const lastSeen = Number(entry.lastSeen);
      out[path] = { lastSeen: Number.isFinite(lastSeen) ? lastSeen : 0, ...(entry.noList === true ? { noList: true } : {}) };
    }
    return out;
  }

  /**
   * Gesehene Pfade eintragen (lastSeen). Rückgabe: neuer Stand oder null, wenn
   * sich nichts Merkenswertes geändert hat (spart Schreibzugriffe).
   * Abgelaufene Einträge fallen dabei weg; höchstens SHORTCUTS_STORED_MAX bleiben.
   */
  function mergeShortcuts(stored, paths, now) {
    const next = readStored(stored);
    let changed = false;
    for (const [path, entry] of Object.entries(next)) {
      if (!(entry.lastSeen > now - SHORTCUT_TTL_MS)) { delete next[path]; changed = true; }
    }
    for (const raw of paths || []) {
      const path = PATH_RE.test(String(raw)) ? String(raw) : bundlePath(raw);
      if (!path) continue;
      const old = next[path];
      if (old && old.lastSeen > now - SHORTCUT_TOUCH_MS) continue;
      next[path] = { ...(old || {}), lastSeen: now };
      changed = true;
    }
    const entries = Object.entries(next).sort((a, b) => b[1].lastSeen - a[1].lastSeen).slice(0, SHORTCUTS_STORED_MAX);
    if (entries.length !== Object.keys(next).length) changed = true;
    return changed ? Object.fromEntries(entries) : null;
  }

  /** Beim Besuch festgestellt, ob die Seite eine Artikelliste hat. Rückgabe wie mergeShortcuts. */
  function markList(stored, path, hasList, now) {
    if (!PATH_RE.test(String(path))) return null;
    const next = readStored(stored);
    const old = next[path];
    // Die festen Seiten bleiben immer angeboten: eine leere Antwort (Land, Konto,
    // Störung) soll sie nicht dauerhaft ausblenden.
    const noList = !hasList && !DEFAULT_PATHS.includes(path);
    if (old && (old.noList === true) === noList && old.lastSeen > now - SHORTCUT_TOUCH_MS) return null;
    next[path] = { lastSeen: Math.max(old?.lastSeen || 0, now) };
    if (noList) next[path].noList = true;
    return next;
  }

  /**
   * Abkürzungen zum Anzeigen: die beiden festen zuerst, dann gesehene nach
   * lastSeen; ohne Artikelliste und abgelaufene nicht. [{ path, name }].
   */
  function shortcutList(stored, now) {
    const known = readStored(stored);
    const out = [...DEFAULT_PATHS];
    const seen = Object.entries(known)
      .filter(([path, entry]) => !DEFAULT_PATHS.includes(path) && !hasNoList(path, entry) && entry.lastSeen > now - SHORTCUT_TTL_MS)
      .sort((a, b) => b[1].lastSeen - a[1].lastSeen)
      .map(([path]) => path);
    return [...out, ...seen].slice(0, SHORTCUTS_MAX).map((path) => ({ path, name: shortcutName(path) }));
  }

  /** Seite ohne Zoll-Aufschlag an der Kasse (DutyCovered): der Kombi-Preis enthält die Abgaben. */
  const dutyIncluded = (path) => /DutyCovered/i.test(String(path ?? ''));

  // ------------------------------------------------------------ Brücke aus der normalen Suche

  function decodeSlug(raw) {
    let text = String(raw ?? '');
    try { text = decodeURIComponent(text); } catch { /* roher Teil bleibt */ }
    return clean(text.replace(/[-_+]+/g, ' '));
  }

  /**
   * Aktueller Suchbegriff einer normalen AliExpress-Suchseite, sonst "".
   * Reihenfolge: ?SearchText=, sonst Suchfeld der Seite nur wenn es zum URL-Slug passt
   * (erhält Bindestriche/Großschreibung, übernimmt keinen ungesendeten Entwurf), sonst Slug.
   */
  function searchQueryFromUrl(href, inputValue = '') {
    const url = aliUrl(href);
    if (!url) return '';
    const path = url.pathname;
    if (/^\/(?:item|ssr|p|store)\//i.test(path)) return '';
    const wholesaleSlug = path.match(/^\/w\/wholesale-([^/]+?)(?:\.html)?$/i)?.[1] || '';
    const afSlug = path.match(/^\/af\/([^/]+?)(?:\.html)?$/i)?.[1] || '';
    const isSearchRoute = Boolean(wholesaleSlug || afSlug)
      || /^\/wholesale(?:\/|$|\.)/i.test(path)
      || /^\/category(?:\/|$)/i.test(path);
    if (!isSearchRoute) return '';
    const param = clean(url.searchParams.get('SearchText')).slice(0, BRIDGE_QUERY_MAX);
    if (param) return queryWords(param).length ? param : '';
    const slug = wholesaleSlug || afSlug;
    if (!slug) return '';
    const fromSlug = decodeSlug(slug).slice(0, BRIDGE_QUERY_MAX);
    const fromInput = clean(inputValue).slice(0, BRIDGE_QUERY_MAX);
    const chosen = fromInput && fromSlug && fold(fromInput) === fold(fromSlug) ? fromInput : fromSlug;
    return queryWords(chosen).length ? chosen : '';
  }

  /** Zulässiger Kombi-Pfad mit Artikelliste für die Brücken-Übergabe oder null. */
  function bridgeBundlePath(raw) {
    const text = String(raw ?? '').trim();
    const path = PATH_RE.test(text) ? text : bundlePath(text);
    return path && BRIDGE_PATH_RE.test(path) && !hasNoList(path) ? path : null;
  }

  /**
   * Ziel-Kombi-Seite für die Brücke: der häufigste unterstützte Kombi-Pfad (/ssr/300000512/…)
   * unter den ausgeblendeten Karten (Gleichstand: DutyCovered vor anderen), sonst DEFAULT_PATHS[0].
   */
  function preferredBundlePath(pathsOrUrls) {
    const counts = new Map();
    for (const raw of pathsOrUrls || []) {
      const path = bridgeBundlePath(raw);
      if (!path) continue;
      counts.set(path, (counts.get(path) || 0) + 1);
    }
    let best = null;
    let bestCount = 0;
    for (const [path, count] of counts) {
      if (count > bestCount || (count === bestCount && dutyIncluded(path) && !dutyIncluded(best))) {
        best = path;
        bestCount = count;
      }
    }
    return best || DEFAULT_PATHS[0];
  }

  /**
   * Übernommene Kombi-Karte aus der Brücken-Marke → Item in derselben Form wie fromPageCard
   * oder null.
   */
  function fromBridgeItem(raw, origin) {
    if (!isObject(raw) || !origin) return null;
    const id = idOf(raw.id);
    const title = clean(raw.title);
    const value = Number(raw.price);
    const path = PATH_RE.test(String(raw.path ?? '')) ? String(raw.path) : null;
    if (!id || !title || !(value > 0) || !Number.isFinite(value) || !path) return null;
    const sku = skuOf(raw.sku);
    return {
      id, sku, title, price: Math.round(value * 100) / 100, currency: currencyCode(raw.currency), priceFrom: false,
      image: imageOf(raw.image), url: bundleItemUrl(origin, path, id, sku), itemUrl: itemUrl(origin, id, sku), path,
    };
  }

  function productIdFromUrl(rawUrl, origin) {
    const url = aliUrl(rawUrl, origin);
    const id = url?.searchParams.get('productIds')?.split(':')[0];
    return idOf(id);
  }

  /**
   * Felder für MESSAGES.OPEN_BUNDLE_SEARCH aus der Suchseite: Zielseite, Suchbegriff und
   * die dort ausgeblendeten Kombi-Karten (kompakt, dedupliziert, begrenzt), sonst null.
   * Jede ausgeblendete Kachel bzw. Artikelnummer zählt für die Zielwahl genau einmal;
   * ungültige Kanäle blockieren keine gültige Stimme derselben Artikelnummer.
   */
  function bridgeRequest(origin, query, hiddenCards = [], hiddenUrls = []) {
    const base = aliUrl(origin);
    const text = clean(query).slice(0, BRIDGE_QUERY_MAX);
    if (!base || !queryWords(text).length) return null;
    const items = [];
    const seen = new Set();
    const voteByKey = new Map();
    for (const rawUrl of hiddenUrls || []) {
      const p = bridgeBundlePath(rawUrl);
      if (!p) continue;
      const pid = productIdFromUrl(rawUrl, base.origin);
      const parsed = aliUrl(rawUrl, base.origin);
      const key = pid ? `id:${pid}` : `url:${parsed ? `${parsed.origin}${parsed.pathname}${parsed.search}` : p}`;
      if (!voteByKey.has(key)) voteByKey.set(key, p);
    }
    const cardsWithPath = [];
    const badgeOnlyCards = [];
    for (const card of hiddenCards || []) {
      const p = bridgeBundlePath(card?.url);
      if (p) {
        const item = fromPageCard(card, base.origin, p);
        if (!item || seen.has(item.id)) continue;
        seen.add(item.id);
        if (!voteByKey.has(`id:${item.id}`)) voteByKey.set(`id:${item.id}`, item.path);
        cardsWithPath.push(item);
      } else if (card?.badgeOnly === true && card?.bundle === true) {
        badgeOnlyCards.push(card);
      }
    }
    const path = preferredBundlePath([...voteByKey.values()]);
    for (const item of cardsWithPath) {
      if (items.length >= BRIDGE_ITEMS_MAX) break;
      items.push({
        id: item.id, sku: item.sku, title: item.title, price: item.price,
        currency: item.currency, image: item.image, path: item.path,
      });
    }
    for (const card of badgeOnlyCards) {
      if (items.length >= BRIDGE_ITEMS_MAX) break;
      const item = fromPageCard(card, base.origin, path);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      items.push({
        id: item.id, sku: item.sku, title: item.title, price: item.price,
        currency: item.currency, image: item.image, path: item.path,
      });
    }
    return { url: `${base.origin}${path}`, path, query: text, items };
  }

  // ------------------------------------------------------------ Artikel

  function imageOf(raw) {
    const text = String(raw ?? '').trim();
    if (!text) return null;
    try {
      const url = new URL(text.startsWith('//') ? `https:${text}` : text);
      return url.protocol === 'https:' && /(^|\.)(alicdn|aliexpress-media)\.com$/i.test(url.hostname) ? url.href : null;
    } catch {
      return null;
    }
  }

  /** Bildadresse aus einer Bildkennung (wie im Produktpanel). */
  function imageFromId(imageId) {
    return typeof imageId === 'string' && /^[A-Za-z0-9]{8,64}$/.test(imageId) ? `https://ae01.alicdn.com/kf/${imageId}.jpg_220x220.jpg` : null;
  }

  /** Kombi-Seite mit angeheftetem Artikel (gleiche Form wie bundleUrl in page-profile.js). */
  function bundleItemUrl(origin, path, id, sku) {
    return `${origin}${path}?businessCode=guide&productIds=${id}${sku ? `:${sku}` : ''}`;
  }

  /** Artikelseite ohne Spuren-Parameter; die Variante bleibt über pdp_ext_f gewählt. */
  function itemUrl(origin, id, sku) {
    const base = `${origin}/item/${id}.html`;
    return sku ? `${base}?pdp_ext_f=${encodeURIComponent(JSON.stringify({ sku_id: sku }))}` : base;
  }

  // Nur ein Währungscode zählt; ein Zeichen, das offer-read.js nicht kennt, bleibt offen
  // statt geraten (sonst stünde ein Preis in Złoty als Euro da).
  const currencyCode = (value) => (typeof value === 'string' && CURRENCY_RE.test(value) ? value : null);

  /**
   * Karte der offenen Kombi-Seite (offer-read.js, bundle: true) → Item { id, sku,
   * title, price, currency (Code oder null), priceFrom, image, url (Kombi-Seite mit
   * productIds), itemUrl (Artikelseite), path } oder null. path = Pfad der offenen Seite.
   */
  function fromPageCard(card, origin, path) {
    if (!isObject(card) || card.bundle !== true || !origin || !PATH_RE.test(String(path ?? ''))) return null;
    const id = idOf(card.id);
    const title = clean(card.title);
    const value = Number(card.price);
    if (!id || !title || !(value > 0)) return null;
    let sku = null;
    try {
      const [productId, skuId] = String(new URL(String(card.url ?? ''), origin).searchParams.get('productIds') || '').split(':');
      if (productId === id) sku = skuOf(skuId);
    } catch { /* keine lesbare Adresse: ohne Variante */ }
    const images = Array.isArray(card.images) ? card.images : [];
    return {
      id, sku, title, price: Math.round(value * 100) / 100, currency: currencyCode(card.currency), priceFrom: false,
      image: imageOf(card.thumb) || imageFromId(images[0]), url: bundleItemUrl(origin, path, id, sku), itemUrl: itemUrl(origin, id, sku), path,
    };
  }

  /**
   * Kombi-Knaller der gemeinsamen Datenbank (Angebotsdatensatz) in derselben Form
   * wie fromPageCard, mit remembered: true.
   */
  function fromRecord(record, origin) {
    if (!isObject(record) || !origin) return null;
    const id = idOf(record.id);
    const title = clean(record.title);
    const path = PATH_RE.test(String(record.path ?? '').split(/[?#]/)[0]) ? String(record.path).split(/[?#]/)[0] : DEFAULT_PATHS[0];
    const value = Number(record.price);
    // gone: in der gemeinsamen Datenbank als weggefallen gemeldet — nicht mehr anbieten.
    if (!id || !title || !(value > 0) || record.gone === true) return null;
    const sku = skuOf(record.sku);
    return {
      id, sku, title, price: value, currency: currencyCode(record.currency), priceFrom: false,
      image: imageFromId(record.imageId), url: bundleItemUrl(origin, path, id, sku), itemUrl: itemUrl(origin, id, sku), path,
      remembered: true,
    };
  }

  /**
   * Felder für MESSAGES.OPEN_COMPARE („Billiger finden“): Vergleichspreis und
   * Variante gehören zusammen, sonst Preis ohne Variante.
   */
  function compareRequest(item) {
    return {
      productId: item.id, skuId: item.sku || null, url: item.itemUrl,
      refPrice: item.price, currency: item.currency || null, dutyIncluded: dutyIncluded(item.path),
    };
  }

  // ------------------------------------------------------------ Kombi-Feed (eigenes Nachladen)

  const MAX_PAGE = 60; // wie MAX_BUNDLE_PAGE im Planer-Vertrag (fetch-contracts.js)
  // „$“ allein ist nur ohne Buchstaben davor US-Dollar: R$, C$, A$, MX$, HK$ sind andere Währungen.
  const CURRENCY_SYMBOLS = [[/US\s?\$/, 'USD'], [/€/, 'EUR'], [/£/, 'GBP'], [/zł/, 'PLN'], [/Kč/, 'CZK'], [/(?<![A-Za-z]\s?)\$/, 'USD']];

  /** Währung aus einem Preistext: { code } bei ausgeschriebenem Code („EUR 1,99“), { symbol } bei Zeichen („1,99€“). */
  function currencyOf(text) {
    const t = String(text ?? '');
    const code = t.match(/\b([A-Z]{3})\b/);
    if (code) return { code: code[1], symbol: null };
    const hit = CURRENCY_SYMBOLS.find(([re]) => re.test(t));
    return { code: null, symbol: hit ? hit[1] : null };
  }

  /** Preistext „1,99€“, „US $1.99“, „1.234,56 €“ → Zahl oder null. */
  function priceNumber(text) {
    const m = String(text ?? '').replace(/\s/g, '').match(/\d[\d.,]*/);
    if (!m) return null;
    let s = m[0];
    const lastComma = s.lastIndexOf(',');
    const lastDot = s.lastIndexOf('.');
    const decimal = Math.max(lastComma, lastDot);
    if (decimal >= 0 && s.length - decimal - 1 <= 2) s = `${s.slice(0, decimal).replace(/[.,]/g, '')}.${s.slice(decimal + 1)}`;
    else s = s.replace(/[.,]/g, '');
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  /**
   * „1,99€|1|99“ (localizedAssignToolMinPriceInfo) → { value, code, symbol } oder
   * null. code: ausgeschriebener Währungscode, symbol: aus dem Zeichen gedeutet.
   */
  function priceFromInfo(info) {
    const [display, whole, fraction] = String(info ?? '').split('|');
    let value = null;
    if (/^\d+$/.test(whole ?? '') && /^\d{1,2}$/.test(fraction ?? '')) value = Number(`${whole}.${fraction}`);
    if (!(value > 0)) value = priceNumber(display);
    return value > 0 ? { value, ...currencyOf(display) } : null;
  }

  /** minPrice und Verwandte in jeder bekannten Form (Zahl, Text, Objekt) → { value, code, symbol } oder null. */
  function priceFromAny(raw) {
    if (typeof raw === 'number') return raw > 0 ? { value: raw, code: null, symbol: null } : null;
    if (typeof raw === 'string') {
      if (raw.includes('|')) return priceFromInfo(raw);
      const value = priceNumber(raw);
      return value ? { value, ...currencyOf(raw) } : null;
    }
    if (!isObject(raw)) return null;
    const own = [raw.currencyCode, raw.currency].find((c) => typeof c === 'string' && /^[A-Z]{3}$/.test(c)) || null;
    for (const key of ['value', 'amount', 'minAmount', 'minPrice', 'price']) {
      const inner = raw[key];
      const p = typeof inner === 'number' || typeof inner === 'string' || isObject(inner) ? priceFromAny(inner) : null;
      if (!p) continue;
      const shown = priceFromAny(raw.formattedPrice);
      return { value: p.value, code: own || p.code || shown?.code || null, symbol: p.symbol || shown?.symbol || null };
    }
    for (const key of ['formattedPrice', 'formatted', 'text', 'display']) {
      const p = priceFromAny(raw[key]);
      if (p) return p;
    }
    return null;
  }

  function parseJson(text) {
    if (Array.isArray(text) || isObject(text)) return text;
    try { return JSON.parse(String(text)); } catch { return null; }
  }

  /** SKU aus detailUrl (pdp_ext_f {"sku_id": …} oder skuId=…), sonst null. */
  function skuFromUrl(url) {
    if (!url) return null;
    const ext = parseJson(url.searchParams.get('pdp_ext_f'));
    return skuOf(ext?.sku_id) || skuOf(url.searchParams.get('skuId')) || skuOf(url.searchParams.get('sku_id'));
  }

  /** Varianten aus skuList (JSON-Text oder Liste): [{ sku, price }]. */
  function skuEntries(skuList) {
    const list = parseJson(skuList);
    if (!Array.isArray(list)) return [];
    return list.filter(isObject).map((s) => ({
      sku: skuOf(s.skuId ?? s.sku_id ?? s.id),
      price: priceFromAny(s.price ?? s.salePrice ?? s.minPrice ?? s.skuPrice)?.value ?? null,
    })).filter((s) => s.sku);
  }

  /**
   * Ein Artikel der Kombi-Seite in beiden Feldvarianten → { id, sku, title,
   * price, currency, priceFrom, image, url (Kombi-Seite mit productIds),
   * itemUrl (Artikelseite), path } oder null ohne Nummer, Titel oder Preis.
   * sku gehört immer zu price: bei „ab“-Preisen nur die Variante, die bekannt
   * genau so viel kostet, sonst keine. ctx: { origin, path, currency? } der Seite.
   */
  function normalizeItem(raw, ctx) {
    if (!isObject(raw) || !ctx?.origin || !ctx?.path) return null;
    const id = idOf(raw.id ?? raw.itemId ?? raw.productId);
    const title = clean(raw.title ?? raw.productTitle ?? raw.subject ?? raw.itemTitle);
    if (!id || !title) return null;
    const price = priceFromInfo(raw.localizedAssignToolMinPriceInfo)
      || priceFromAny(raw.minPrice) || priceFromAny(raw.salePrice) || priceFromAny(raw.price) || priceFromAny(raw.prices?.salePrice);
    if (!price) return null;
    const value = Math.round(price.value * 100) / 100;
    const detail = aliUrl(raw.detailUrl ?? raw.productDetailUrl ?? raw.itemUrl);
    const skus = skuEntries(raw.skuList);
    const prices = new Set(skus.map((s) => s.price).filter((p) => p > 0));
    // „ab“: mehrere Varianten mit verschiedenen Preisen (oder Preise unbekannt).
    const priceFrom = skus.length > 1 && prices.size !== 1;
    // Der Preisvergleich misst an price; eine Variante mit anderem Preis verfälscht ihn.
    const same = (p) => p > 0 && Math.abs(p - value) < 0.005;
    const fits = (s) => {
      const known = skus.find((x) => x.sku === s)?.price;
      return known > 0 ? same(known) : !priceFrom;
    };
    const named = skuFromUrl(detail) || skuOf(raw.skuId) || (skus.length === 1 ? skus[0].sku : null);
    const sku = named && fits(named) ? named : skus.find((s) => same(s.price))?.sku || null;
    // Währung: ausgeschriebener Code, dann die der Seite, zuletzt das Zeichen im Preistext.
    const currency = [raw.currencyCode, price.code, ctx.currency, price.symbol].find((c) => typeof c === 'string' && /^[A-Z]{3}$/.test(c)) || null;
    return {
      id,
      sku,
      title,
      price: value,
      currency,
      priceFrom,
      image: imageOf(raw.imageUrl ?? raw.image ?? raw.img ?? raw.productImage ?? raw.mainImage),
      url: bundleItemUrl(ctx.origin, ctx.path, id, sku),
      itemUrl: itemUrl(ctx.origin, id, sku),
      path: ctx.path,
    };
  }

  /** Viele Artikel, je Nummer einer (der erste gewinnt). */
  function normalizeItems(list, ctx) {
    const out = [];
    const seen = new Set();
    for (const raw of Array.isArray(list) ? list : []) {
      const item = normalizeItem(raw, ctx);
      if (!item || seen.has(item.id)) continue;
      seen.add(item.id);
      out.push(item);
    }
    return out;
  }


  /** Angebot in der Form der gelesenen Seitenkarten (STORE_OFFERS, wie Mitlesen). */
  function toPageOffer(item) {
    const images = [];
    const m = String(item.image ?? '').match(/\/kf\/([A-Za-z0-9]{8,64})[./_]/);
    if (m) images.push(m[1]);
    return {
      id: item.id, bundle: true, kind: 'bundle', title: item.title, price: item.price, currency: item.currency,
      url: item.url, images, thumb: item.image || '',
    };
  }

  // ------------------------------------------------------------ Kategorien

  const textOrNull = (v) => (typeof v === 'string' && v.trim() ? v.trim() : typeof v === 'number' && Number.isFinite(v) ? String(v) : null);
  const objectOf = (v) => { const o = parseJson(v); return isObject(o) ? o : null; };
  const KEY_RE = /^[\w.:-]{1,64}$/; // wie BUNDLE_RESOURCE_RE im Planer-Vertrag

  // So viele Artikel liefert campaign.data höchstens je Seite; mehr verlangt, bleibt es bei 40.
  const PAGE_SIZE = 40;

  /**
   * Kategorie-Tab der Seite. Die Seite fragt mit der Artikel-Ressource ihres
   * Bausteins (itemResourceId, für alle Kategorien gleich) und nennt die
   * Kategorie in reqExt (datasetId). key („<Ressource>:<Kategorie>“) trennt die
   * Kategorien im Planer; ältere Seitenformen ohne itemResourceId behalten ihre
   * Kennung.
   */
  function tabOf(raw, index) {
    const products = Array.isArray(raw.products) ? raw.products : [];
    const resource = [raw.itemResourceId, raw.resourceId, raw.resource_id, raw.dataset_id, raw.datasetId, raw.gbrainId, raw.id]
      .map(textOrNull).find((v) => v && v !== 'null') || null;
    const dataset = [raw.datasetId, raw.dataset_id, raw.gbrainId].map(textOrNull).find(Boolean) || null;
    const key = resource && dataset && dataset !== resource ? `${resource}:${dataset}` : resource;
    const name = clean(raw.tabName ?? raw.pc_cw ?? raw.name ?? raw.title ?? raw.tabTitle) || `Kategorie ${index + 1}`;
    const reqExt = typeof raw.reqExt === 'string' ? raw.reqExt : isObject(raw.reqExt) ? JSON.stringify(raw.reqExt) : null;
    const streamId = textOrNull(objectOf(raw.extraInfo)?.streamId ?? raw.streamId);
    return { index, resource, key: key && KEY_RE.test(key) ? key : null, name: name.slice(0, 40), reqExt, streamId, products };
  }

  /**
   * Kategorie-Tabs aus window.__INIT_DATA__: die erste Liste (Tiefensuche, ohne
   * feste Modulnamen), deren Einträge Objekte sind und von denen mindestens
   * einer products trägt. Ohne solche Liste: Artikel-Listen (Objekte mit
   * Nummer und Titel) als ein Tab ohne Nachladen. Rückgabe [Tab] (leer = keine Liste).
   */
  function readTabs(initData) {
    let tabs = null;
    let loose = null;
    const looksLikeItem = (o) => isObject(o) && idOf(o.id ?? o.itemId ?? o.productId) && clean(o.title ?? o.productTitle ?? o.subject);
    const walk = (node, depth) => {
      if (tabs || depth > 10 || !node || typeof node !== 'object') return;
      if (Array.isArray(node)) {
        const objects = node.filter(isObject);
        if (objects.length && objects.some((o) => Array.isArray(o.products) && o.products.length)) {
          tabs = objects.map((o, i) => tabOf(o, i));
          return;
        }
        if (!loose && objects.length >= 2 && objects.filter(looksLikeItem).length >= 2) loose = objects;
        for (const child of node.slice(0, 200)) walk(child, depth + 1);
        return;
      }
      for (const key of Object.keys(node).slice(0, 400)) walk(node[key], depth + 1);
    };
    walk(initData, 0);
    if (tabs) return tabs;
    return loose ? [{ index: 0, resource: null, key: null, name: 'Kombi-Knaller', reqExt: null, streamId: null, products: loose }] : [];
  }

  /**
   * Parameter für campaign.data (Seite page eines Tabs) wie die Seite selbst
   * beim Blättern, aber mit PAGE_SIZE Artikeln. ctx: { url (Adresse der
   * Kombi-Seite des Tabs), lang, currency, shipTo, scene }. null ohne Ressource.
   */
  function campaignParams(tab, page, ctx) {
    if (!tab?.resource || !Number.isInteger(page) || page < 1) return null;
    const resource = { id: /^\d{1,15}$/.test(tab.resource) ? Number(tab.resource) : tab.resource };
    if (tab.reqExt) resource.reqExt = tab.reqExt;
    const params = {
      aeCurrency: ctx?.currency || 'EUR',
      aeLocale: ctx?.lang || 'en_US',
      aeRegion: ctx?.shipTo || 'DE',
      aeDevice: 'pc',
      device: 'pc',
      platform: 'pc',
      businessCode: 'guide',
      url: String(ctx?.url || ''),
      childSceneId: String(ctx?.scene || '300000512'),
      childSceneType: '3',
      page,
      pageSize: PAGE_SIZE,
      // Wie die Seite: die Ressourcen als JSON-Text.
      resources: JSON.stringify([resource]),
    };
    if (tab.streamId) params.streamId = tab.streamId;
    return params;
  }

  // ------------------------------------------------------------ Nachladen im Hintergrund

  // Alle Kategorien der offenen Kombi-Seite reihum: erst Seite 1 von jeder, dann
  // Seite 2 … Die Kategorien sind lange Empfehlungslisten ohne verlässliches Ende;
  // Schluss je Kategorie bei leerer Seite, nach DRY_PAGES Seiten ohne neuen Artikel
  // oder bei MAX_PAGE. Ein Besuch lädt höchstens SWEEP_PAGES Seiten; der nächste
  // macht dort weiter (Fortschritt im Feed-Speicher). Jede Seite gibt der Abrufplaner
  // frei (eigenes Budget, eigener Abstand). Jede andere Antwort als eine Liste beendet
  // das ganze Nachladen: lieber nichts nachladen als eine Sicherheitsabfrage reizen.
  const DRY_PAGES = 2;
  const SWEEP_PAGES = 20;

  /** Stand einer Kategorie beim Nachladen. tab mit path (Kombi-Seite der Kategorie). */
  function sweepEntry(tab) {
    return { tab, path: tab?.path || null, next: 1, pages: 0, dry: 0, finished: !tab?.resource || !tab?.key || !tab?.path };
  }

  /** Nächste Kategorie: die mit den wenigsten geladenen Seiten, bei Gleichstand die frühere. null = fertig. */
  function nextEntry(entries, loaded) {
    if (loaded >= SWEEP_PAGES) return null;
    let best = null;
    for (const e of entries || []) if (!e.finished && e.next <= MAX_PAGE && (!best || e.pages < best.pages)) best = e;
    return best;
  }

  /**
   * Ergebnis einer nachgeladenen Seite (fetch-client bundlePage) übernehmen.
   * seen: Artikelnummern aller Kategorien. Rückgabe { items (nur neue), stop }:
   * stop "blocked" (Sicherheitsabfrage, Sperre), "paused" (Planer gab die Seite
   * nicht frei, z. B. Budget) oder "failed" (jede andere Störung) beendet das
   * ganze Nachladen, sonst null.
   */
  function takePage(entry, result, ctx, seen) {
    if (result?.status === 'blocked') return { items: [], stop: 'blocked' };
    if (['skipped', 'aborted', 'expired'].includes(result?.outcome)) return { items: [], stop: 'paused' };
    if (result?.status !== 'ok') return { items: [], stop: 'failed' };
    entry.next += 1;
    entry.pages += 1;
    const list = Array.isArray(result.list) ? result.list : [];
    const items = normalizeItems(list, ctx).filter((item) => !seen.has(item.id));
    for (const item of items) seen.add(item.id);
    entry.dry = items.length ? 0 : entry.dry + 1;
    if (!list.length || entry.dry >= DRY_PAGES || entry.next > MAX_PAGE) entry.finished = true;
    return { items, stop: null };
  }

  /** Fortschritt der Kategorien für den Feed-Speicher: { <key>: { next, pages, finished } }. */
  function sweepProgress(entries) {
    const out = {};
    for (const e of entries || []) if (e.tab?.key) out[e.tab.key] = { next: e.next, pages: e.pages, finished: e.finished === true };
    return out;
  }

  /** Gespeicherten Fortschritt (sweepProgress) auf frische Einträge übertragen; Unbekanntes bleibt am Anfang. */
  function resumeSweep(entries, progress) {
    if (!isObject(progress)) return entries;
    for (const e of entries || []) {
      const p = progress[e.tab?.key];
      if (!isObject(p) || !Number.isInteger(p.next) || p.next < 1 || !Number.isInteger(p.pages) || p.pages < 0) continue;
      e.next = Math.min(p.next, MAX_PAGE + 1);
      e.pages = p.pages;
      e.finished = e.finished || p.finished === true || e.next > MAX_PAGE;
    }
    return entries;
  }

  // ------------------------------------------------------------ Lokaler Feed-Speicher

  // Nachgeladene Kombi-Knaller je Kombi-Seite in chrome.storage.local, damit der nächste
  // Besuch sofort sucht und das Nachladen dort weitermacht, statt neu anzufangen. Nur auf
  // dem Gerät. Kombi-Preise wechseln: ein Durchgang beginnt nach FEED_FRESH_MS neu, nach
  // FEED_TTL_MS wird in ihm nicht mehr gesucht und er wird gelöscht (pruneFeed). Ein
  // Durchgang gilt nur für seinen Markt (Shop, Währung, Lieferland): Preise eines anderen
  // Markts zeigt die Leiste nicht.
  const FEED_KEY = 'kombiFeed';
  const FEED_FRESH_MS = 12 * 60 * 60 * 1000;
  const FEED_TTL_MS = DAY_MS;
  const FEED_ITEMS_MAX = 3000; // je Kombi-Seite, mit kurzen Feldern gut 1 MB

  /** Markt eines Seitenkontexts (fetch-client context()) als Text; null ohne Währung. */
  function feedMarket(ctx) {
    const currency = currencyCode(ctx?.currency);
    if (!currency) return null;
    return [String(ctx.host || '').toLowerCase(), currency, String(ctx.shipTo || '').toUpperCase()].join('|').slice(0, 120);
  }

  const feedRow = (item) => ({
    id: item.id, sku: item.sku || null, title: String(item.title).slice(0, 300), price: item.price,
    currency: item.currency || null, priceFrom: item.priceFrom === true, image: item.image && item.image.length <= 300 ? item.image : null,
  });

  function readFeedStore(stored, now) {
    const out = {};
    if (!isObject(stored)) return out;
    for (const [path, entry] of Object.entries(stored)) {
      const started = Number(isObject(entry) ? entry.startedAt : NaN);
      if (PATH_RE.test(path) && Array.isArray(entry?.items) && started > now - FEED_TTL_MS && started <= now) out[path] = entry;
    }
    return out;
  }

  /** Speicherstand ohne Abgelaufenes; null, wenn nichts zu löschen ist. */
  function pruneFeed(stored, now) {
    if (!isObject(stored)) return null;
    const next = readFeedStore(stored, now);
    return Object.keys(next).length === Object.keys(stored).length ? null : next;
  }

  /**
   * Gespeicherter Feed der Kombi-Seite path im Markt market (feedMarket) → { items
   * (Item wie normalizeItem), startedAt, fresh, complete, progress } oder null, wenn
   * keiner da, er abgelaufen ist oder zu einem anderen Markt gehört. fresh: der Durchgang
   * ist jünger als FEED_FRESH_MS und darf weiterlaufen; complete: alle Kategorien sind durch.
   */
  function readFeed(stored, path, origin, now, market) {
    const entry = readFeedStore(stored, now)[path];
    if (!entry || !origin || !market || entry.market !== market) return null;
    const items = [];
    for (const row of entry.items.slice(0, FEED_ITEMS_MAX)) {
      const id = isObject(row) ? idOf(row.id) : null;
      const title = id ? clean(row.title) : '';
      const price = id ? Number(row.price) : 0;
      if (!id || !title || !(price > 0)) continue;
      const sku = skuOf(row.sku);
      items.push({
        id, sku, title, price, currency: currencyCode(row.currency), priceFrom: row.priceFrom === true, image: imageOf(row.image),
        url: bundleItemUrl(origin, path, id, sku), itemUrl: itemUrl(origin, id, sku), path,
      });
    }
    const startedAt = Number(entry.startedAt);
    return {
      items, startedAt, fresh: startedAt > now - FEED_FRESH_MS, complete: entry.complete === true,
      progress: isObject(entry.progress) ? entry.progress : {},
    };
  }

  /**
   * Neuer Speicherstand mit dem Feed der Kombi-Seite path: { startedAt, market, items,
   * progress, complete }. Gehört der gespeicherte zum selben Durchgang (anderer Tab), werden
   * beide zusammengeführt: Artikel vereinigt (die neuen gewinnen), Fortschritt je Kategorie
   * der weitere. Sonst ersetzt der neue den alten. Abgelaufene Seiten fallen weg.
   * null bei unbekanntem Pfad oder Markt.
   */
  function mergeFeed(stored, path, { startedAt, market, items, progress, complete = false } = {}, now) {
    if (!PATH_RE.test(String(path)) || !(startedAt > 0) || !market) return null;
    const next = readFeedStore(stored, now);
    const old = next[path];
    const same = old && old.startedAt === startedAt && old.market === market;
    const rows = new Map((same ? old.items : []).filter((row) => isObject(row) && idOf(row.id)).map((row) => [row.id, row]));
    for (const item of items || []) rows.set(item.id, feedRow(item));
    const merged = { ...(same && isObject(old.progress) ? old.progress : {}) };
    for (const [key, p] of Object.entries(isObject(progress) ? progress : {})) {
      const known = merged[key];
      if (!isObject(known) || !(known.pages >= p.pages)) merged[key] = p;
      else if (p.finished) merged[key] = { ...known, finished: true };
    }
    next[path] = {
      startedAt, market, savedAt: now, complete: complete === true || (same && old.complete === true), progress: merged,
      items: [...rows.values()].slice(-FEED_ITEMS_MAX),
    };
    return next;
  }

  // ------------------------------------------------------------ Wortsuche

  /** Gefaltet: klein, ohne Akzente (ä → a), ß → ss, nur Buchstaben und Ziffern (jeder Schrift) mit Leerzeichen. */
  function fold(text) {
    return String(text ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
      .replace(/ß/g, 'ss').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  }

  // Plural grob: eine gängige Endung ab, wenn danach noch drei Zeichen bleiben
  // („batteries“ → „batter“ passt zu battery und Batterie).
  const ENDINGS = ['ies', 'en', 'er', 'es', 'e', 'n', 's'];
  function stem(word) {
    if (/\d/.test(word)) return word;
    for (const end of ENDINGS) {
      if (word.length - end.length >= 3 && word.endsWith(end)) return word.slice(0, -end.length);
    }
    return word;
  }

  // Ein kurzes Kürzel vor einer Zahl gehört zusammen: „XT 60“, „XT-60“ und
  // „XT60“ sind dasselbe, ebenso „USB 3“ und „USB3“.
  const glue = (folded) => folded.replace(/\b([a-z]{2,3}) (\d+)\b/g, '$1$2');

  /** Suchwörter (gefaltet, zusammengezogen, gekürzt) aus der Eingabe; höchstens acht. */
  function queryWords(query) {
    return [...new Set(glue(fold(query)).split(' ').filter(Boolean).map(stem))].slice(0, 8);
  }

  /** Wörter eines Titels mit Stelle; zusammengezogene Kürzel zusätzlich an der Stelle ihres ersten Teils. */
  function titleTokens(title) {
    const words = fold(title).split(' ').filter(Boolean);
    const tokens = words.map((t, i) => ({ t, i }));
    for (let i = 0; i + 1 < words.length; i++) {
      if (/^[a-z]{2,3}$/.test(words[i]) && /^\d+$/.test(words[i + 1])) tokens.push({ t: words[i] + words[i + 1], i });
    }
    return tokens;
  }

  // Treffer eines Suchworts in einem Titelwort: 3 genau (auch Mehrzahl), 2 am
  // Wortanfang („kabel“ in „kabelbinder“, „60“ in „60w“), 1 mitten im Wort
  // („kabel“ in „ladekabel“) nur ab vier Zeichen, damit „xt“ nicht in „next“
  // und „60“ nicht in „1600“ trifft.
  function wordScore(token, word) {
    if (token === word || stem(token) === word) return 3;
    if (/^\d+$/.test(word)) return new RegExp(`^${word}(?!\\d)`).test(token) ? 2 : 0;
    if (token.startsWith(word)) return 2;
    return word.length >= 4 && token.includes(word) ? 1 : 0;
  }

  // Tippfehler („kablebinder“, „kopfhoerer“): höchstens so viele Änderungen je Wortlänge
  // (fehlender, zusätzlicher, falscher oder vertauschter Buchstabe); kurze Wörter und Zahlen genau.
  const typoLimit = (word) => (/\d/.test(word) ? 0 : word.length >= 9 ? 2 : word.length >= 5 ? 1 : 0);

  /** Damerau-Levenshtein (Vertauschung zweier Nachbarn zählt eins); über max abgebrochen. */
  function editDistance(a, b, max) {
    if (Math.abs(a.length - b.length) > max) return max + 1;
    let before = null;
    let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
    for (let i = 1; i <= a.length; i++) {
      const row = [i];
      let low = i;
      for (let j = 1; j <= b.length; j++) {
        let v = Math.min(prev[j] + 1, row[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
        if (before && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) v = Math.min(v, before[j - 2] + 1);
        row.push(v);
        low = Math.min(low, v);
      }
      if (low > max) return max + 1;
      before = prev;
      prev = row;
    }
    return prev[b.length];
  }

  // Treffer eines Suchworts mit Tippfehler: 2 als ganzes Wort oder Wortanfang, 1 als Wortende
  // („pflanzenkabelbinder“: im Deutschen steht das Grundwort hinten). Das Suchwort ist gekürzt
  // (stem), das Wortende deshalb auch.
  function typoScore(token, word) {
    const max = typoLimit(word);
    if (!max || token.length < word.length - max) return 0;
    const near = (part) => editDistance(part, word, max) <= max;
    const base = stem(token);
    if (near(token) || near(base)) return 2;
    const lengths = [word.length - 1, word.length, word.length + 1];
    if (lengths.some((n) => n < token.length && near(token.slice(0, n)))) return 2;
    return [token, base].some((t) => lengths.some((n) => n < t.length && near(t.slice(-n)))) ? 1 : 0;
  }

  // Stark passend: jedes Suchwort steht als Wort (oder Wortanfang) unter den
  // ersten STRONG_WORDS Wörtern. AliExpress-Titel nennen das Produkt vorn;
  // Zubehör nennt passende Produkte meist erst hinten („… für XT60“).
  const STRONG_WORDS = 12;

  /** Passung eines Titels: null (ein Suchwort fehlt), sonst { strong, typo }; ein Tippfehler ist nie stark. */
  function match(title, words) {
    if (!words.length) return null;
    const tokens = titleTokens(title);
    let strong = true;
    let typo = false;
    for (const word of words) {
      let best = 0;
      let at = Infinity; // erste Stelle als Wort oder Wortanfang
      for (const { t, i } of tokens) {
        const s = wordScore(t, word);
        best = Math.max(best, s);
        if (s >= 2) at = Math.min(at, i);
      }
      if (!best) {
        if (!tokens.some(({ t }) => typoScore(t, word))) return null;
        strong = false;
        typo = true;
      } else if (at >= STRONG_WORDS) strong = false;
    }
    return { strong, typo };
  }

  /** Alle Suchwörter kommen im Titel vor (ganz, am Wortanfang, ab vier Zeichen mitten im Wort oder mit Tippfehler). */
  function matches(title, words) {
    return match(title, words) !== null;
  }

  /**
   * Treffer aus Artikeln: erst die stark passenden, dann die übrigen (weak:
   * true), je billigster zuerst; je Nummer einer (Seitenartikel vor gemerkten). Treffer mit
   * Tippfehler nur, wenn kein Titel ohne passt („kabel“ soll nicht „Label“ zeigen).
   * Vektortreffer (similar: true) hat der Dienst schon nach Bedeutung geprüft:
   * Sie und dieselbe Nummer aus dem Tab bleiben ohne Wortprüfung, sonst fiele
   * „cable ties“ zu „kablebinder“ weg; stark nur mit passendem Wort. Fehlt das
   * Gesuchte im Katalog, liegen Verwandte („Handyhalter“ zu „Handyhülle“) über
   * der Schwelle des Diensts.
   */
  // Passung je Artikel und Suchtext: die Leiste zeichnet beim Nachladen laufend neu.
  const matched = new WeakMap();
  function matchOnce(item, words, key) {
    const known = matched.get(item);
    if (known?.key === key) return known.m;
    const m = match(item.title, words);
    matched.set(item, { key, m });
    return m;
  }

  function searchItems(items, query, limit = 60) {
    const words = queryWords(query);
    const key = words.join(' ');
    const similar = new Set((items || []).filter((item) => item?.similar).map((item) => item.id));
    const best = new Map();
    for (const item of items || []) {
      const lexical = item ? matchOnce(item, words, key) : null;
      const m = !item ? null : similar.has(item.id) ? { strong: Boolean(lexical?.strong) } : lexical;
      if (!m) continue;
      const known = best.get(item.id);
      if (!known || (known.remembered && !item.remembered)) best.set(item.id, { ...item, weak: !m.strong, typo: Boolean(m.typo) });
    }
    const exact = [...best.values()].some((item) => !item.typo && !similar.has(item.id));
    return [...best.values()].filter((item) => !exact || !item.typo).sort((a, b) => a.weak - b.weak || a.price - b.price).slice(0, limit);
  }

  const api = Object.freeze({
    DEFAULT_PATHS, SHORTCUTS_KEY, SHORTCUT_TTL_MS, BRIDGE_QUERY_MAX, BRIDGE_ITEMS_MAX,
    bundlePath, shortcutName, mergeShortcuts, markList, shortcutList, dutyIncluded,
    searchQueryFromUrl, bridgeBundlePath, preferredBundlePath, fromBridgeItem, bridgeRequest,
    fromPageCard, fromRecord, compareRequest, fold, queryWords, matches, searchItems,
    PAGE_SIZE, SWEEP_PAGES, FEED_KEY, FEED_FRESH_MS, FEED_TTL_MS, FEED_ITEMS_MAX,
    priceFromInfo, priceFromAny, normalizeItem, normalizeItems, toPageOffer, readTabs, campaignParams,
    sweepEntry, nextEntry, takePage, sweepProgress, resumeSweep, feedMarket, pruneFeed, readFeed, mergeFeed,
  });
  root.NOCHBILLIGER_BUNDLE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
