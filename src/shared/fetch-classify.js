// Einordnung der Antworten der Browser-Suche (Bauvertrag docs/browsersuche-vertrag.md,
// Abschnitt 3): aus einer Antwort von
// T1 (Suchseite als HTML), T2 (POST /fn/search-pc/index, JSON), T3 (Brücke
// mtop.aliexpress.pdp.pc.query) oder einer Kombi-Seite (Brücke
// mtop.aliexpress.fc.gateway.campaign.data) wird genau eine Ergebnisart mit geprüften,
// gekürzten Treffern und einem kleinen Beleg ohne Seiteninhalte.
//
// Grundsätze:
// - challenge nur mit positivem Beleg, geprüft am Aufbau (Pfad der Endadresse,
//   Sicherheits-Dokument ohne Gerüst der Suchseite, JSON mit Abfrage-Aufbau,
//   mtop-Codes), nie an freien Wörtern im Text oder in den Abfrageteilen der
//   Adresse (dort steht der Suchtext).
// - empty nur, wenn die Trefferliste da und leer ist; alles andere ohne
//   lesbare Liste ist format.
// - evidence enthält nie Suchtext, Adressen, Pfade oder Titel.
//
// Reine Funktionen; klassisches Skript (globalThis.NOCHBILLIGER_FETCH_CLASSIFY).
// Braucht offer-reading.js (NOCHBILLIGER_OFFER_READING, mit page-profile.js
// davor) und fetch-contracts.js (NOCHBILLIGER_FETCH_CONTRACTS).

(function (root) {
  const canRequire = typeof module === 'object' && typeof require === 'function';
  const reading = root.NOCHBILLIGER_OFFER_READING || (canRequire ? require('./offer-reading.js') : null);
  const contracts = root.NOCHBILLIGER_FETCH_CONTRACTS || (canRequire ? require('../../../../shared/zack-billiger/fetch-contracts.js') : null);
  if (!reading || !contracts) throw new Error('fetch-classify.js braucht offer-reading.js und fetch-contracts.js davor');

  // Geht in die Speicher-Schlüssel (candidateKey/priceKey): bei jeder Änderung
  // der Lesung oder der Kürzung erhöhen, damit alte Einträge nicht mehr gelten.
  // fc2: Detail nur mit belegter Artikelnummer (Artikelbindung).
  const PARSER_VERSION = 'fc2';

  const DEFAULT_MAX_BYTES = contracts.PARAMS.maxResponseBytes.value;
  // Gemessenes Bild bei veralteter pageVersion: HTTP 500, kleine JSON-Antwort
  // mit success:false. Größere 500er sind network.
  const PAGE_VERSION_MAX_BYTES = 4096;
  const MAX_ITEMS = 200;
  const MAX_TITLE = 1000;
  const MAX_URL = 2048;
  const MAX_POINTS = 20;
  const MAX_IMAGES = 20;
  const MAX_SKU_IMAGES = 64 * 1024;
  const MAX_SCAN_TAGS = 5000;
  // Längste geforderte Pause, die übernommen wird (Retry-After).
  const MAX_RETRY_AFTER_MS = 60 * 60 * 1000;

  const PAGE_VERSION_RE = /^[\w.:-]{1,128}$/;
  const PRODUCT_ID_RE = /^\d{6,20}$/;
  const ALI_HOST_RE = /^([a-z0-9-]+\.)*aliexpress\.com$/;
  // Hosts, von denen Bilder und Detailadressen einer Karte kommen dürfen.
  const ASSET_HOST_RE = /^([a-z0-9-]+\.)*(aliexpress\.com|alicdn\.com|aliexpress-media\.com)$/;
  const LOGIN_HOSTS = Object.freeze(['login.aliexpress.com', 'passport.aliexpress.com']);
  // eslint-disable-next-line no-control-regex
  const CONTROL_RE = /[\u0000-\u001f\u007f]/g;
  // eslint-disable-next-line no-control-regex
  const HAS_CONTROL = /[\u0000-\u001f\u007f]/;

  // mtop-Codes (Teil vor "::" in ret). Nur Codes, nie die Meldungstexte.
  const RET_CHALLENGE = /^(?:RGV587(?:_\w+)?|FAIL_SYS_USER_VALIDATE|FAIL_SYS_ILLEGAL_ACCESS)$/i;
  const RET_THROTTLED = /^FAIL_SYS_TRAFFIC_LIMIT$/i;
  const RET_LOGIN = /^(?:FAIL_SYS_SESSION_EXPIRED|FAIL_SYS_LOGIN\w*|\w*(?:NEED|NOT)_?LOGIN\w*|\w*LOGIN_REQUIRED\w*)$/i;
  const RET_SAFE = /^[\w.-]{1,80}$/;

  // Gerüst der Suchseite = Zuweisung an window._dida_config_ (oder eines
  // seiner Felder), nicht das bloße Wort. Die eingebetteten Suchdaten liest
  // reading.readInitData (Klammern gezählt, keine feste Endmarke).
  const SHELL_RE = /_dida_config_\s*(?:\.\s*\w+\s*)?=/;

  // ------------------------------------------------------------ Hilfen

  const isObject = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const cleanText = (v, max) => (typeof v === 'string' ? v.replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max) : '');

  function maxBytesOf(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_BYTES;
  }

  function bytesOf(bytes, text) {
    const n = Number(bytes);
    if (Number.isFinite(n) && n >= 0) return n;
    return typeof text === 'string' ? text.length : 0;
  }

  function validHost(host) {
    const h = String(host ?? '').toLowerCase();
    return /^[a-z0-9.-]{1,253}$/.test(h) ? h : '';
  }

  /** Adresse lesen (relativ zum angefragten Host); null, wenn unlesbar. */
  function parseUrl(url, requestHost) {
    if (typeof url !== 'string' || !url) return null;
    const host = validHost(requestHost);
    try { return new URL(url, `https://${host || 'invalid.invalid'}`); } catch { return null; }
  }

  const segmentsOf = (pathname) => String(pathname || '').split('/').map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });

  /**
   * Sicherheitsabfrage am Pfad der Endadresse: ein Abschnitt "_____tmd_____"
   * oder "punish". Nur pathname — die Abfrageteile tragen den Suchtext.
   */
  function challengePath(url) {
    let pathname = '';
    try { pathname = new URL(String(url ?? ''), 'https://invalid.invalid').pathname; } catch { return false; }
    return segmentsOf(pathname).some((s) => s === '_____tmd_____' || /^punish(?:\.\w{1,8})?$/i.test(s));
  }

  /** Anmeldeseite: Anmelde-Host von AliExpress oder ein Pfadabschnitt "login". */
  function loginLocation(u) {
    if (LOGIN_HOSTS.includes(u.hostname.toLowerCase())) return true;
    return segmentsOf(u.pathname).some((s) => /^login(?:\.html?)?$/i.test(s));
  }

  /**
   * Ort der Endadresse: challenge / login / network (fremder Host) oder null.
   * Gibt zusätzlich hostChanged zurück (anderer AliExpress-Host, kein Fehler).
   */
  function readLocation(finalUrl, requestHost) {
    const u = parseUrl(finalUrl, requestHost);
    if (!u) return { verdict: null, hostChanged: false };
    if (challengePath(u.href)) return { verdict: { outcome: 'challenge', code: 'challenge_path' }, hostChanged: false };
    const host = u.hostname.toLowerCase();
    const foreign = (u.protocol !== 'https:' && u.protocol !== 'http:') || !ALI_HOST_RE.test(host);
    if (foreign) return { verdict: { outcome: 'network', code: 'foreign_redirect' }, hostChanged: true };
    if (loginLocation(u)) return { verdict: { outcome: 'login', code: 'login_redirect' }, hostChanged: false };
    const req = validHost(requestHost);
    return { verdict: null, hostChanged: Boolean(req) && req !== host };
  }

  const retList = (ret) => (Array.isArray(ret) ? ret : ret ? [ret] : []).slice(0, 10).map((r) => String(r ?? '').split('::')[0].trim());

  /** Ergebnisart aus mtop-ret: challenge > throttled > login; sonst null. */
  function readRet(ret) {
    const codes = retList(ret);
    const pick = (re) => codes.find((c) => re.test(c));
    const safe = (c) => (RET_SAFE.test(c) ? c : undefined);
    let c = pick(RET_CHALLENGE);
    if (c) return { outcome: 'challenge', code: 'challenge_ret', ret: safe(c) };
    c = pick(RET_THROTTLED);
    if (c) return { outcome: 'throttled', code: 'throttled_ret', ret: safe(c) };
    c = pick(RET_LOGIN);
    if (c) return { outcome: 'login', code: 'login_ret', ret: safe(c) };
    return null;
  }

  /** Zulässige Adresse einer Karte: AliExpress-/alicdn-/aliexpress-media-Host oder relativ. */
  function allowedUrl(value) {
    if (typeof value !== 'string' || !value || value.length > MAX_URL || /[\s\\<>"'`]/.test(value) || HAS_CONTROL.test(value)) return false;
    if (value.startsWith('/') && !value.startsWith('//')) return true;
    let u;
    try { u = new URL(value.startsWith('//') ? `https:${value}` : value); } catch { return false; }
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    if (u.username || u.password) return false;
    return ASSET_HOST_RE.test(u.hostname.toLowerCase());
  }

  const finiteNumber = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

  function idOf(value) {
    if (typeof value === 'string') return PRODUCT_ID_RE.test(value.trim()) ? value.trim() : null;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && PRODUCT_ID_RE.test(String(value))) return String(value);
    return null;
  }

  function digitsOf(value, max = 25) {
    const s = typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? String(value) : typeof value === 'string' ? value.trim() : '';
    return new RegExp(`^\\d{1,${max}}$`).test(s) ? s : undefined;
  }

  const defined = (obj) => {
    for (const k of Object.keys(obj)) if (obj[k] === undefined) delete obj[k];
    return obj;
  };

  function priceOf(raw, withMeta) {
    if (!isObject(raw)) return undefined;
    const minPrice = finiteNumber(raw.minPrice);
    if (minPrice === undefined || minPrice < 0) return undefined;
    const out = { minPrice };
    if (withMeta) {
      if (typeof raw.currencyCode === 'string' && /^[A-Z]{3}$/.test(raw.currencyCode)) out.currencyCode = raw.currencyCode;
      if (typeof raw.priceType === 'string' && /^[\w-]{1,40}$/.test(raw.priceType)) out.priceType = raw.priceType;
    }
    return out;
  }

  function imageOf(raw) {
    return isObject(raw) && allowedUrl(raw.imgUrl) ? { imgUrl: raw.imgUrl } : undefined;
  }

  function sellingPointOf(raw) {
    if (!isObject(raw)) return null;
    const out = {};
    const source = cleanText(raw.source, 100);
    if (source) out.source = source;
    const tag = raw.tagContent;
    if (isObject(tag)) {
      const content = {};
      const text = cleanText(tag.tagText, 200);
      if (text) content.tagText = text;
      if (allowedUrl(tag.tagImgUrl)) content.tagImgUrl = tag.tagImgUrl;
      if (typeof tag.displayTagType === 'string' && /^[\w-]{1,40}$/.test(tag.displayTagType)) content.displayTagType = tag.displayTagType;
      if (Object.keys(content).length) out.tagContent = content;
    }
    return Object.keys(out).length ? out : null;
  }

  /**
   * Rohe Suchkarte prüfen und kürzen: nur die Felder, die readItemCard
   * (page-profile.js) und offerFromJson (offer-read.js) lesen. Artikelnummer
   * nur Ziffern, Preise nur Zahlen, Adressen nur AliExpress-Hosts oder
   * relativ (sonst entfällt das Feld). Ohne Artikelnummer, Titel oder
   * Verkaufspreis: null.
   */
  function sanitizeRawItem(item) {
    if (!isObject(item)) return null;
    const productId = idOf(item.productId);
    if (!productId) return null;
    const rawTitle = typeof item.title === 'string' ? { displayTitle: item.title } : item.title;
    const title = {};
    if (isObject(rawTitle)) {
      const display = cleanText(rawTitle.displayTitle, MAX_TITLE);
      const seo = cleanText(rawTitle.seoTitle, MAX_TITLE);
      if (display) title.displayTitle = display;
      if (seo) title.seoTitle = seo;
    }
    if (!title.displayTitle && !title.seoTitle) return null;
    if (!title.displayTitle) title.displayTitle = title.seoTitle;
    const rawPrices = isObject(item.prices) ? item.prices : {};
    const salePrice = priceOf(rawPrices.salePrice, true);
    if (!salePrice || !(salePrice.minPrice > 0)) return null;
    const prices = defined({
      salePrice,
      originalPrice: priceOf(rawPrices.originalPrice, false),
      skuId: digitsOf(rawPrices.skuId),
    });
    const out = { productId, title, prices };

    const image = imageOf(item.image);
    if (image) out.image = image;
    if (Array.isArray(item.images)) {
      const images = item.images.slice(0, MAX_IMAGES).map(imageOf).filter(Boolean);
      if (images.length) out.images = images;
    }
    if (allowedUrl(item.productDetailUrl)) out.productDetailUrl = item.productDetailUrl;
    if (Array.isArray(item.sellingPoints)) {
      out.sellingPoints = item.sellingPoints.slice(0, MAX_POINTS).map(sellingPointOf).filter(Boolean);
    }

    const trace = isObject(item.trace) ? item.trace : {};
    const log = isObject(trace.utLogMap) ? trace.utLogMap : {};
    const utLogMap = defined({
      pro_tool_code: typeof log.pro_tool_code === 'string' && /^[\w-]{1,64}$/.test(log.pro_tool_code) ? log.pro_tool_code : undefined,
      categoryId: typeof log.categoryId === 'string' && /^[\d,\s]{1,200}$/.test(log.categoryId) ? log.categoryId : digitsOf(log.categoryId),
      real_trade_count: digitsOf(log.real_trade_count, 12),
      sku_id: digitsOf(log.sku_id),
    });
    const postCategoryId = isObject(trace.exposure) ? digitsOf(trace.exposure.postCategoryId) : undefined;
    if (Object.keys(utLogMap).length || postCategoryId) {
      out.trace = {};
      if (Object.keys(utLogMap).length) out.trace.utLogMap = utLogMap;
      if (postCategoryId) out.trace.exposure = { postCategoryId };
    }

    const tradeDesc = isObject(item.trade) ? cleanText(item.trade.tradeDesc, 100) : '';
    if (tradeDesc) out.trade = { tradeDesc };
    const star = isObject(item.evaluation) ? finiteNumber(item.evaluation.starRating) : undefined;
    if (star !== undefined && star >= 0 && star <= 5) out.evaluation = { starRating: star };
    const skuImages = isObject(item.extraParams) ? item.extraParams.sku_images : undefined;
    if (typeof skuImages === 'string' && skuImages.length <= MAX_SKU_IMAGES && /^[A-Za-z0-9+/]+={0,2}$/.test(skuImages)) {
      out.extraParams = { sku_images: skuImages };
    }
    return out;
  }

  /** Gelesene Karte (readItemCard) brauchbar: Artikelnummer Ziffern, Titel, Preis Zahl > 0, Adressen nur AliExpress. */
  function validCard(card) {
    if (!isObject(card)) return false;
    if (typeof card.id !== 'string' || !PRODUCT_ID_RE.test(card.id)) return false;
    if (typeof card.title !== 'string' || !card.title.trim() || card.title.length > MAX_TITLE) return false;
    if (typeof card.price !== 'number' || !Number.isFinite(card.price) || card.price <= 0) return false;
    if (card.currency != null && !(typeof card.currency === 'string' && /^[A-Z]{3}$/.test(card.currency))) return false;
    if (card.imageId != null && !(typeof card.imageId === 'string' && /^\w{1,64}$/.test(card.imageId))) return false;
    for (const key of ['url', 'thumb', 'image', 'productDetailUrl']) {
      if (card[key] != null && card[key] !== '' && !allowedUrl(card[key])) return false;
    }
    return true;
  }

  /**
   * Trefferliste in Ergebnis umwandeln: Liste fehlt → format no_list, leer →
   * empty, sonst die geprüften Karten (keine brauchbare → format).
   */
  function fromList(list, base) {
    if (!Array.isArray(list)) return { outcome: 'format', evidence: { ...base, code: 'no_list' } };
    if (!list.length) return { outcome: 'empty', evidence: { ...base, code: 'empty', listed: 0, hits: 0 } };
    const raw = [];
    for (const item of list.slice(0, MAX_ITEMS)) {
      const clean = sanitizeRawItem(item);
      if (!clean) continue;
      if (validCard(reading.readSearchItems([clean], 'search_page')[0])) raw.push(clean);
    }
    const cards = reading.readSearchItems(raw, 'search_page').filter(validCard);
    // listed = Rohkarten, hits = lesbare Karten, unique = verschiedene Artikel.
    const unique = new Set(cards.map((c) => c.id)).size;
    const evidence = { ...base, listed: list.length, hits: cards.length, unique, dropped: Math.min(list.length, MAX_ITEMS) - raw.length };
    if (list.length > MAX_ITEMS) evidence.truncated = true;
    if (!cards.length) return { outcome: 'format', evidence: { ...evidence, code: 'no_valid_cards' } };
    return { outcome: 'ok', items: { raw, cards }, evidence: { ...evidence, code: 'ok' } };
  }

  /**
   * Kopfzeile Retry-After (Sekunden oder HTTP-Datum) in Millisekunden ab
   * now, begrenzt auf MAX_RETRY_AFTER_MS; undefined, wenn nicht lesbar.
   */
  function retryAfterMs(value, now = Date.now()) {
    const s = typeof value === 'string' ? value.trim() : typeof value === 'number' ? String(value) : '';
    if (!s || s.length > 64) return undefined;
    let ms;
    if (/^\d{1,9}$/.test(s)) ms = Number(s) * 1000;
    else {
      if (!/^[A-Za-z]{3}, /.test(s)) return undefined; // HTTP-Datum: "Sun, 04 Oct 2026 12:00:00 GMT"
      const at = Date.parse(s);
      if (!Number.isFinite(at)) return undefined;
      ms = at - now;
    }
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.round(ms)));
  }

  /** Ergebnis "throttled" (HTTP 429), mit der geforderten Pause, wenn lesbar. */
  function throttledHttp(base, retryAfter, now) {
    const evidence = { ...base, code: 'throttled_http' };
    const wait = retryAfterMs(retryAfter, now);
    if (wait !== undefined) evidence.retryAfterMs = wait;
    return { outcome: 'throttled', evidence };
  }

  // ------------------------------------------------------------ HTML (T1)

  /**
   * pageVersion aus window._dida_config_ (Gerüst der Suchseite): Schlüssel
   * "pageVersion" in der Zuweisung vor den eingebetteten Daten oder eine
   * eigene Zuweisung _dida_config_.pageVersion = "…". Format unbekannt, daher
   * nur /^[\w.:-]{1,128}$/. null, wenn nicht da oder unpassend.
   */
  function readPageVersion(html) {
    if (typeof html !== 'string') return null;
    const direct = /_dida_config_\s*\.\s*pageVersion\s*=\s*["']([^"'\\]{1,128})["']/.exec(html);
    if (direct && PAGE_VERSION_RE.test(direct[1])) return direct[1];
    const assign = /_dida_config_\s*=\s*\{/.exec(html);
    if (!assign) return null;
    let head = html.slice(assign.index, assign.index + 4000);
    const initAt = head.search(/_init_data_|init-data-start/);
    if (initAt > 0) head = head.slice(0, initAt);
    const m = /["']?pageVersion["']?\s*:\s*["']([^"'\\]{1,128})["']/.exec(head);
    return m && PAGE_VERSION_RE.test(m[1]) ? m[1] : null;
  }

  /**
   * Sicherheits-Dokument am Aufbau erkennen (nur aufrufen, wenn das Gerüst
   * _dida_config_ fehlt): Weiterleitungs-Skript mit x5referer/x5secdata,
   * Weiterleitung per meta refresh oder Formular auf die Abfrage, Rahmen der
   * Abfrage (iframe auf punish/captcha/baxia, Container baxia-dialog,
   * nocaptcha, nc-container, J_MIDDLEWARE_FRAME_WIDGET). Wörter im Text
   * zählen nicht. Rückgabe: Kennung des Belegs oder ''.
   */
  function challengeDocMarker(html) {
    const SCRIPT_RE = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
    let m;
    let n = 0;
    while ((m = SCRIPT_RE.exec(html)) && n < MAX_SCAN_TAGS) {
      n += 1;
      if (/\bsrc\s*=/i.test(m[1])) continue; // fremde Skripte (auch baxia) laden normale Seiten ebenso
      if (/x5referer|x5secdata|_____tmd_____/i.test(m[2])) return 'redirect_script';
    }
    const TAG_RE = /<(iframe|meta|form|div|span|section|p|a)\b([^>]*)>/gi;
    const attr = (attrs, name) => {
      const r = new RegExp(`\\b${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, 'i').exec(attrs);
      return r ? (r[1] ?? r[2] ?? r[3] ?? '') : '';
    };
    n = 0;
    while ((m = TAG_RE.exec(html)) && n < MAX_SCAN_TAGS) {
      n += 1;
      const tag = m[1].toLowerCase();
      const attrs = m[2];
      if (tag === 'iframe' && /punish|_____tmd_____|captcha|baxia/i.test(attr(attrs, 'src'))) return 'challenge_frame';
      if (tag === 'meta' && /refresh/i.test(attr(attrs, 'http-equiv')) && /x5secdata|x5referer|_____tmd_____|\/punish/i.test(attr(attrs, 'content'))) return 'redirect_meta';
      if (tag === 'form' && challengePath(attr(attrs, 'action'))) return 'challenge_form';
      const names = `${attr(attrs, 'id')} ${attr(attrs, 'class')}`.split(/\s+/);
      if (names.some((c) => /^(?:baxia-dialog(?:-content)?|baxia-punish|nocaptcha|nc-container|nc_wrapper|J_MIDDLEWARE_FRAME_WIDGET)$/.test(c))) return 'challenge_frame';
    }
    return '';
  }

  /**
   * T1: Antwort des Suchseiten-Abrufs (fetch); retryAfter = Kopfzeile
   * Retry-After (bei 429 als evidence.retryAfterMs). Rückgabe { outcome, items?,
   * pageVersion?, evidence }; pageVersion bei jeder Seite mit Gerüst, wenn lesbar.
   */
  function classifyHtmlSearch({ status, url, finalUrl, html, bytes, requestHost, maxBytes, retryAfter, now } = {}) {
    const size = bytesOf(bytes, html);
    const base = { status: Number.isFinite(Number(status)) ? Number(status) : 0, bytes: size };
    const loc = readLocation(finalUrl || url, requestHost);
    if (loc.hostChanged) base.hostChanged = true;
    if (loc.verdict) return { outcome: loc.verdict.outcome, evidence: { ...base, code: loc.verdict.code } };
    if (base.status === 429) return throttledHttp(base, retryAfter, now);
    const limit = maxBytesOf(maxBytes);
    if (size > limit || (typeof html === 'string' && html.length > limit)) return { outcome: 'format', evidence: { ...base, code: 'too_large' } };
    if (typeof html !== 'string' || !html) {
      if (base.status >= 500) return { outcome: 'network', evidence: { ...base, code: 'http_5xx' } };
      return { outcome: 'format', evidence: { ...base, code: 'no_body' } };
    }
    const shell = SHELL_RE.test(html);
    if (!shell) {
      const marker = challengeDocMarker(html);
      if (marker) return { outcome: 'challenge', evidence: { ...base, code: 'challenge_doc', marker } };
    }
    if (base.status >= 500) return { outcome: 'network', evidence: { ...base, code: 'http_5xx' } };
    const pageVersion = shell ? readPageVersion(html) : null;
    const withVersion = (r) => (pageVersion ? { ...r, pageVersion } : r);
    base.shell = shell;
    if (base.status >= 400) return withVersion({ outcome: 'format', evidence: { ...base, code: 'http_status' } });
    const init = reading.readInitData(html);
    if (init.error) return withVersion({ outcome: 'format', evidence: { ...base, code: shell || init.error !== 'no_init' ? init.error : 'no_shell' } });
    return withVersion(fromList(reading.findItemList(init.data), base));
  }

  // ------------------------------------------------------------ JSON (T2)

  const REDIRECT_KEYS = Object.freeze(['url', 'redirectUrl', 'redirect', 'location', 'punishUrl']);

  /** JSON mit Abfrage-Aufbau: rgv587_flag oder eine Weiterleitungsadresse auf /punish bzw. /_____tmd_____/ (oben oder in data). */
  function jsonChallenge(json) {
    if (!isObject(json)) return false;
    for (const node of [json, json.data]) {
      if (!isObject(node)) continue;
      if (typeof node.rgv587_flag === 'string' && node.rgv587_flag) return true;
      if (REDIRECT_KEYS.some((k) => typeof node[k] === 'string' && challengePath(node[k]))) return true;
    }
    return false;
  }

  /**
   * T2: Antwort von POST /fn/search-pc/index über die Brücke. Rückgabe
   * { outcome, items?, evidence }; evidence.code "page_version" bei HTTP 500
   * mit kleiner JSON-Antwort success:false (gemerkte pageVersion verwerfen).
   */
  function classifyJsonSearch({ status, finalUrl, text, bytes, requestHost, maxBytes, retryAfter, now } = {}) {
    const size = bytesOf(bytes, text);
    const code = Number.isFinite(Number(status)) ? Number(status) : 0;
    const base = { status: code, bytes: size };
    const loc = readLocation(finalUrl, requestHost);
    if (loc.hostChanged) base.hostChanged = true;
    if (loc.verdict) return { outcome: loc.verdict.outcome, evidence: { ...base, code: loc.verdict.code } };
    if (code === 429) return throttledHttp(base, retryAfter, now);
    const limit = maxBytesOf(maxBytes);
    if (size > limit || (typeof text === 'string' && text.length > limit)) return { outcome: 'format', evidence: { ...base, code: 'too_large' } };
    if (typeof text !== 'string' || !text) {
      if (code >= 500) return { outcome: 'network', evidence: { ...base, code: 'http_5xx' } };
      return { outcome: 'format', evidence: { ...base, code: 'no_body' } };
    }
    let json;
    try { json = JSON.parse(text); } catch {
      // Kein JSON: vielleicht ein Sicherheits-Dokument statt der Antwort.
      if (!SHELL_RE.test(text)) {
        const marker = challengeDocMarker(text);
        if (marker) return { outcome: 'challenge', evidence: { ...base, code: 'challenge_doc', marker } };
      }
      if (code >= 500) return { outcome: 'network', evidence: { ...base, code: 'http_5xx' } };
      return { outcome: 'format', evidence: { ...base, code: 'bad_json' } };
    }
    if (isObject(json)) {
      const byRet = readRet(json.ret);
      if (byRet) return { outcome: byRet.outcome, evidence: defined({ ...base, code: byRet.code, ret: byRet.ret }) };
    }
    const list = reading.findItemList(json);
    if (!list && jsonChallenge(json)) return { outcome: 'challenge', evidence: { ...base, code: 'challenge_json' } };
    if (code >= 500) {
      if (code === 500 && !list && size < PAGE_VERSION_MAX_BYTES && isObject(json) && json.success === false) {
        return { outcome: 'format', evidence: { ...base, code: 'page_version' } };
      }
      return { outcome: 'network', evidence: { ...base, code: 'http_5xx' } };
    }
    if (code >= 400) return { outcome: 'format', evidence: { ...base, code: 'http_status' } };
    if (!list && isObject(json) && json.success === false) return { outcome: 'format', evidence: { ...base, code: 'unsuccessful' } };
    return fromList(list, base);
  }

  // ------------------------------------------------------------ Detail (T3)

  /**
   * T3: Antwort der Brücke (mtop.aliexpress.pdp.pc.query) auf Grundlage von
   * parseBridgeResponse. ok → items { status "ok", profile }, gone → items
   * { status "gone", reason }; Sperr-Codes nach Art getrennt. Bei ok steht
   * das rohe result zusätzlich auf oberster Ebene (für die v1-Produktdaten
   * des Ausführers, nicht zum Speichern).
   */
  function classifyDetail(bridgeAnswer, { productId } = {}) {
    if (!isObject(bridgeAnswer)) return { outcome: 'format', evidence: { code: 'no_answer' } };
    const byRet = readRet(bridgeAnswer.ret);
    if (byRet) return { outcome: byRet.outcome, evidence: defined({ code: byRet.code, ret: byRet.ret }) };
    const error = typeof bridgeAnswer.error === 'string' ? bridgeAnswer.error : '';
    if (error === 'timeout') return { outcome: 'timeout', evidence: { code: 'timeout' } };
    if (error === 'no-mtop' || error === 'no-bridge') return { outcome: 'network', evidence: { code: error } };
    const requestedId = idOf(productId);
    const parsed = reading.parseBridgeResponse(bridgeAnswer, { requestedId });
    const firstRet = retList(bridgeAnswer.ret)[0];
    const ret = firstRet && RET_SAFE.test(firstRet) ? firstRet : undefined;
    if (parsed.status === 'ok' && parsed.profile) {
      const result = bridgeAnswer.result ?? bridgeAnswer.data?.result ?? null;
      return { outcome: 'ok', items: { status: 'ok', profile: parsed.profile, reason: null }, evidence: { code: 'ok' }, result };
    }
    if (parsed.status === 'gone') {
      return { outcome: 'ok', items: { status: 'gone', profile: null, reason: parsed.reason }, evidence: { code: 'gone', reason: parsed.reason } };
    }
    // blocked ohne belegten Code (nur ein Wort im ret-Text) und jeder andere
    // Fehler: Antwort da, aber nicht lesbar.
    const reason = parsed.status === 'blocked' ? 'block_word' : String(parsed.reason ?? 'unreadable').split('::')[0];
    return { outcome: 'format', evidence: defined({ code: RET_SAFE.test(reason) ? reason : 'unreadable', ret }) };
  }

  const BUNDLE_LIST_MAX = 100;

  /**
   * Antwort der Kombi-Brücke (bundle-bridge.js) für eine Seite einer Kategorie →
   * { outcome, items?: { list: [roher Artikel], finished }, evidence }. data =
   * resultValue der Seitenschnittstelle; die Liste steht unter der angefragten
   * Ressource (resource „<Ressource>:<Kategorie>“, nachgeschlagen wird der Teil
   * vor dem Doppelpunkt), sonst unter dem einzigen Eintrag mit Liste. ok/empty
   * nur mit dieser Liste (empty = Liste da und leer); fehlt sie, ist es format.
   * Ende nur bei leerer Liste: die Seite meldet finished schon auf Seite 1 mit
   * „true“ und liefert danach weiter.
   */
  function classifyBundle(bridgeAnswer, { resource } = {}) {
    if (!isObject(bridgeAnswer)) return { outcome: 'format', evidence: { code: 'no_answer' } };
    const byRet = readRet(bridgeAnswer.ret);
    if (byRet) return { outcome: byRet.outcome, evidence: defined({ code: byRet.code, ret: byRet.ret }) };
    const error = typeof bridgeAnswer.error === 'string' ? bridgeAnswer.error : '';
    if (error === 'timeout') return { outcome: 'timeout', evidence: { code: 'timeout' } };
    if (error === 'no-mtop' || error === 'no-bridge') return { outcome: 'network', evidence: { code: error } };
    const codes = retList(bridgeAnswer.ret);
    if (!codes.some((c) => /^SUCCESS$/i.test(c))) {
      return { outcome: 'format', evidence: defined({ code: 'ret', ret: codes[0] && RET_SAFE.test(codes[0]) ? codes[0] : undefined }) };
    }
    const values = isObject(bridgeAnswer.data) ? bridgeAnswer.data : null;
    if (!values) return { outcome: 'format', evidence: { code: 'no_result' } };
    const withList = (v) => isObject(v) && Array.isArray(v.data);
    const key = String(resource ?? '').split(':')[0];
    let entry = withList(values[key]) ? values[key] : null;
    if (!entry) {
      const lists = Object.values(values).filter(withList);
      entry = lists.length === 1 ? lists[0] : null;
    }
    if (!entry) return { outcome: 'format', evidence: { code: 'no_resource' } };
    const list = entry.data.filter(isObject).slice(0, BUNDLE_LIST_MAX);
    return { outcome: list.length ? 'ok' : 'empty', items: { list, finished: !list.length }, evidence: { code: list.length ? 'ok' : 'empty', listed: entry.data.length } };
  }

  const api = Object.freeze({
    PARSER_VERSION,
    classifyHtmlSearch,
    classifyJsonSearch,
    classifyDetail,
    classifyBundle,
    readPageVersion,
    retryAfterMs,
    challengePath,
    validCard,
    sanitizeRawItem,
  });
  root.NOCHBILLIGER_FETCH_CLASSIFY = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
