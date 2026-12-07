// Produktprofil: liest die Produktdaten einer
// AliExpress-Produktseite generisch aus ihren Strukturen — Varianten (SKU-
// Dimensionen), Preisfelder mit Preis-Semantik, Versand der Standardlieferart,
// Kategoriepfad, Eigenschaften, Bilder. Keine Annahmen über Produktarten,
// Einheiten oder Marken: Werte werden nur übernommen, nie gedeutet. Was nicht
// lesbar ist, bleibt null bzw. "unknown" — nie geraten.
//
// Reine Funktionen ohne Seiten-, Speicher- oder Netzwerkzugriff; klassisches
// Skript (globalThis.NOCHBILLIGER_PROFILE), Tests holen es per require.
// Braucht extension-contracts.js (NOCHBILLIGER_CONTRACTS) davor.
// Dieselbe Umwandlung gilt für die eingebetteten Seitendaten und für die
// Antwort der Brücke (offer-reading.js), denn beide haben denselben
// Aufbau.
//
// Wo die Daten stehen (geprüft an de.aliexpress.com, 03.10.2026, abgemeldet):
// - Produktseiten rendern im Browser (window._d_c_.isCSR = true). Die Seite
//   holt ihre Daten selbst über mtop.aliexpress.pdp.pc.query und legt die
//   Module in window._d_c_.lifeCycleEventList[{ type: "RENDER", data }] ab —
//   dieselben Module wie die Brückenantwort (data.result): SKU, PRICE,
//   LADDER_PRICE (nur mit Staffel), PRICE_BANNER (nur mit Aktion), QUANTITY_PC,
//   SHIPPING, PRODUCT_PROP_PC, PRODUCT_TITLE, HEADER_IMAGE_PC, GLOBAL_DATA,
//   PRICE_EXTEND, DESC (nur Adressen, kein Text), RECOMMEND_PC (nur Zahlen,
//   keine Artikel).
// - window.runParams ist leer; window._d_c_.DCData enthält nur Bilder.
// - Empfehlungen ("Weitere Artikel …") lädt die Seite erst beim Scrollen über
//   mtop.relationrecommend.AliexpressRecommend.recommend (appId 668, Szenario
//   z. B. pcDetailTopMoreOtherSeller); parseRecommendResponse liest sie.
// - SKU-Nummern stehen als Zahl und als Zeichenkette (skuIdStr). Die Zahl ist
//   größer als 2^53 und in JavaScript ungenau — nur die Zeichenkette zählt.

(function (root) {
  const PROFILE_VERSION = 1;
  // Grenzen (propsMaxChars, descriptionMaxChars) und die Zählweise der
  // Eigenschaften kommen aus extension-contracts.js — im Seitenkontext
  // muss es vorher geladen sein.
  const contracts = root.NOCHBILLIGER_CONTRACTS || (typeof module === 'object' && typeof require === 'function' ? require('../../../../shared/zack-billiger/extension-contracts.js') : null);
  if (!contracts) throw new Error('page-profile.js braucht extension-contracts.js davor (NOCHBILLIGER_CONTRACTS)');
  const LIMITS = contracts.DEFAULT_SEARCH_PARAMS;

  // Währungszeichen der Preisfelder -> ISO-Code. Allgemein, nicht produktbezogen.
  const CURRENCY_SYMBOLS = {
    '€': 'EUR', 'US $': 'USD', 'US$': 'USD', '$': 'USD', '£': 'GBP', CHF: 'CHF',
    'zł': 'PLN', 'Kč': 'CZK', kr: 'SEK', '₽': 'RUB', '¥': 'JPY', '₩': 'KRW', 'R$': 'BRL',
  };

  function clean(text) {
    return String(text ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  }

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const nonEmpty = (text) => (clean(text) ? clean(text) : null);

  /** Ganzzahl-Kennung als Zeichenkette; Zahlen nur, wenn sie exakt darstellbar sind. */
  function idString(value) {
    if (typeof value === 'string') return /^\d{1,25}$/.test(value.trim()) ? value.trim() : null;
    if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value);
    return null;
  }

  // Bildkennung gehört zum Datenvertrag (extension-contracts.js), damit der Dienst
  // sie ohne Seitenleser bilden kann; hier für bisherige Aufrufer weitergereicht.
  const { imageId } = contracts;

  /**
   * Link eines Kombi-Knallers aus der Trefferkarte (productDetailUrl der
   * BundleDeals-Seite): Herkunft und Pfad mit businessCode=guide und
   * productIds wie im Original, ohne Spuren-Parameter (spm, sourceName …).
   * Gleiche Form wie candidateFromBundle im Kern. Sonst null.
   */
  function bundleUrl(url) {
    let parsed;
    try {
      parsed = new URL(String(url ?? '').trim());
    } catch {
      return null;
    }
    if (parsed.protocol !== 'https:' || !/(^|\.)aliexpress\.[a-z]{2,3}(\.[a-z]{2})?$/i.test(parsed.hostname)) return null;
    if (!/BundleDeals/i.test(parsed.pathname)) return null;
    const ids = parsed.searchParams.get('productIds');
    if (!ids || !/^\d{1,24}(:\d{1,24})?(,\d{1,24}(:\d{1,24})?)*$/.test(ids)) return null;
    return `${parsed.origin}${parsed.pathname}?businessCode=guide&productIds=${ids}`;
  }

  /** Bildadresse ohne Größen-Suffix und Parameter, https. */
  function imageUrl(url) {
    let text = String(url ?? '').trim();
    if (!text) return null;
    if (text.startsWith('//')) text = `https:${text}`;
    const m = text.match(/^(https:\/\/[^\s"<>?#]+?\.(?:jpe?g|png|webp|gif|avif))/i);
    return m ? m[1] : null;
  }

  function parseJson(text) {
    if (isObject(text) || Array.isArray(text)) return text;
    try { return JSON.parse(String(text)); } catch { return null; }
  }

  function currencyOfSymbol(symbol) {
    const key = clean(symbol);
    return CURRENCY_SYMBOLS[key] || null;
  }

  /**
   * Preisfeld lesen. salePriceLocal hat die Form "6,99€|6|99" (Anzeige |
   * Ganzzahl | Nachkomma) — die Teile ersparen das Raten des Dezimaltrenners.
   * Sonst die Anzeige mit den Trennzeichen aus priceLocalConfig (single,
   * sonst from). Ohne Trennzeichen-Angabe wird die Anzeige nicht gelesen
   * (Dezimaltrenner nie raten). Rückgabe { amount, currency } oder null.
   */
  function parseLocalPrice(local, display, config) {
    const symbol = config?.single?.currencySymbol || config?.from?.currencySymbol || null;
    const parts = String(local ?? '').split('|');
    let amount = null;
    let shown = clean(display || parts[0]);
    if (parts.length >= 3) {
      const whole = parts[1].replace(/\D/g, '');
      const fraction = parts[2].replace(/\D/g, '');
      if (whole) amount = Number(fraction ? `${whole}.${fraction}` : whole);
    }
    const format = [config?.single, config?.from].find((f) => typeof f?.decimalPointChar === 'string' && f.decimalPointChar.length === 1) || null;
    if (amount == null && shown && format) {
      const decimal = format.decimalPointChar;
      const thousands = typeof format.thousandsChar === 'string' && format.thousandsChar !== decimal ? format.thousandsChar : '';
      const digits = shown.replace(/[^\d.,]/g, '');
      const normalized = (thousands ? digits.split(thousands).join('') : digits).replace(decimal, '.');
      if (/^\d+(\.\d+)?$/.test(normalized)) amount = Number(normalized);
    }
    if (!(amount >= 0) || !Number.isFinite(amount)) return null;
    let currency = currencyOfSymbol(symbol);
    if (!currency && shown) {
      const sym = shown.replace(/[\d.,\s]/g, '');
      currency = currencyOfSymbol(sym);
    }
    return { amount, currency };
  }

  // ------------------------------------------------------------ Seitendaten finden

  /**
   * Module der Produktdaten aus dem Seitenkontext (window): zuerst der
   * RENDER-Eintrag von _d_c_.lifeCycleEventList, dann ältere Formen
   * (runParams.data, __INIT_DATA__). Optional html: Quelltext der Seite, falls
   * die Objekte nicht zugänglich sind (nur JSON-Zuweisungen, kein eval).
   * Rückgabe { source, result } oder { source: null, result: null }.
   */
  function parseEmbeddedData(pageGlobals, html) {
    const g = pageGlobals || {};
    const events = g._d_c_?.lifeCycleEventList;
    if (Array.isArray(events)) {
      const render = events.find((e) => e?.type === 'RENDER' && isObject(e.data)) || events.find((e) => isObject(e?.data?.SKU));
      if (render && isLooksLikePdp(render.data)) return { source: '_d_c_.lifeCycleEventList', result: render.data };
    }
    const rp = g.runParams?.data;
    if (isObject(rp) && isLooksLikePdp(rp)) return { source: 'runParams.data', result: rp };
    const init = g.__INIT_DATA__?.data || g.__INIT_DATA__;
    if (isObject(init)) {
      const found = findPdpModules(init, 0);
      if (found) return { source: '__INIT_DATA__', result: found };
    }
    if (html) {
      const text = String(html);
      for (const marker of ['window.runParams = ', 'data: ']) {
        const at = text.indexOf(marker);
        if (at < 0) continue;
        const json = balancedJson(text, at + marker.length);
        const parsed = json && parseJson(json);
        const found = parsed && findPdpModules(parsed, 0);
        if (found) return { source: 'html', result: found };
      }
    }
    return { source: null, result: null };
  }

  function isLooksLikePdp(data) {
    return isObject(data) && (isObject(data.SKU) || isObject(data.PRICE) || isObject(data.GLOBAL_DATA) || isObject(data.PRODUCT_TITLE));
  }

  function findPdpModules(node, depth) {
    if (!isObject(node) || depth > 5) return null;
    if (isLooksLikePdp(node)) return node;
    for (const value of Object.values(node)) {
      const found = findPdpModules(value, depth + 1);
      if (found) return found;
    }
    return null;
  }

  /** JSON-Objekt ab Position start, Klammern gezählt (Zeichenketten beachtet). */
  function balancedJson(text, start) {
    let i = start;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] !== '{') return null;
    let depth = 0;
    let inString = false;
    for (let j = i; j < text.length; j += 1) {
      const c = text[j];
      if (inString) {
        if (c === '\\') j += 1;
        else if (c === '"') inString = false;
      } else if (c === '"') inString = true;
      else if (c === '{') depth += 1;
      else if (c === '}') {
        depth -= 1;
        if (depth === 0) return text.slice(i, j + 1);
      }
    }
    return null;
  }

  // ------------------------------------------------------------ Module lesen

  /** Varianten-Eigenschaften: "propertyId:valueId" -> { name, value, image }. */
  function skuValueMap(sku) {
    const values = new Map();
    for (const prop of Array.isArray(sku?.skuProperties) ? sku.skuProperties : []) {
      for (const v of Array.isArray(prop?.skuPropertyValues) ? prop.skuPropertyValues : []) {
        values.set(`${prop.skuPropertyId}:${v.propertyValueIdLong ?? v.propertyValueId}`, {
          name: nonEmpty(prop.skuPropertyName),
          propertyId: prop.skuPropertyId ?? null,
          valueId: v.propertyValueIdLong ?? v.propertyValueId ?? null,
          value: nonEmpty(v.propertyValueDisplayName) || nonEmpty(v.propertyValueDefinitionName) || nonEmpty(v.propertyValueName),
          image: imageUrl(v.skuPropertyImagePath),
        });
      }
    }
    return values;
  }

  /** "14:193#Red;5:100" -> [{ name, value, propertyId, valueId }], Bild der Variante. */
  function skuAttributes(skuAttr, values) {
    const attributes = [];
    let image = null;
    for (const segment of String(skuAttr ?? '').split(';').filter(Boolean)) {
      const hash = segment.indexOf('#');
      const key = hash >= 0 ? segment.slice(0, hash) : segment;
      const alias = hash >= 0 ? nonEmpty(segment.slice(hash + 1)) : null;
      const known = values.get(key);
      const [propertyId, valueId] = key.split(':');
      // Der Text hinter "#" ist der Name, den der Händler der Ausführung gab — er gilt vor dem Standardwert.
      attributes.push({
        name: known?.name ?? null,
        value: alias || known?.value || null,
        propertyId: known?.propertyId ?? (propertyId ? Number(propertyId) : null),
        valueId: known?.valueId ?? (valueId ? Number(valueId) : null),
      });
      image = image || known?.image || null;
    }
    return { attributes, image };
  }

  function priceInfoOf(price, skuId) {
    return price?.skuIdStrPriceInfoMap?.[skuId] || price?.skuPriceInfoMap?.[skuId] || null;
  }

  const NEW_USER = /new_?user|newcomer/i;

  /**
   * Preisart aus den gefundenen Merkmalen (Belegen). "new_user": ein Merkmal
   * für Neukunden. "activity": eine laufende Preisaktion — für diese SKU
   * (Aktionsbanner, Rabattangabe, 30-Tage-Tiefstpreis, Originalpreis) oder für
   * das ganze Produkt ("product.promotion"). Der angezeigte Preis gilt dann für
   * jeden Käufer; ob die Produktaktion ihn senkt, ändert am Vergleich nichts
   * (normal und activity sind gleich vergleichbar). "normal": keine
   * Merkmale. Ohne Preisdaten bleibt es bei priceKindOf → "unknown".
   */
  function priceKindFromSignals(signals) {
    const list = Array.isArray(signals) ? signals.map(String) : [];
    if (list.some((s) => NEW_USER.test(s))) return 'new_user';
    return list.length ? 'activity' : 'normal';
  }

  /** Preisart einer SKU aus Strukturmerkmalen; signals: die gefundenen Merkmale (Beleg). */
  function priceKindOf(info, skuId, modules) {
    const signals = [];
    if (!info) return { priceKind: 'unknown', signals };
    for (const key of Object.keys(info)) {
      if (NEW_USER.test(key)) signals.push(`price.${key}`);
    }
    if (signals.length) return { priceKind: priceKindFromSignals(signals), signals };
    if (info.discount != null && clean(info.discount)) signals.push('price.discount');
    if (info.monthlyLowestPrice != null) signals.push('price.monthlyLowestPrice');
    for (const key of Object.keys(info)) {
      if (/^(original|origin)Price|activity|promotion/i.test(key)) signals.push(`price.${key}`);
    }
    const banner = modules.PRICE_BANNER?.skuBannerMap?.[skuId];
    if (banner) {
      if (NEW_USER.test(String(banner.atmosphereCode || ''))) signals.push('banner.newUser');
      else if (banner.umpPromotionId || banner.atmosphereCode) signals.push('banner.promotion');
    }
    if (!signals.length) {
      const productPromotion = clean(modules.GLOBAL_DATA?.globalData?.eventInfo?.clcEvent?.promotions);
      if (productPromotion) signals.push(NEW_USER.test(productPromotion) ? 'product.promotion.newUser' : 'product.promotion');
    }
    return { priceKind: priceKindFromSignals(signals), signals };
  }

  function tiersOf(modules, skuId, config) {
    const list = modules.LADDER_PRICE?.ladderPriceViewMap?.[skuId];
    if (!Array.isArray(list)) return [];
    const tiers = [];
    for (const step of list) {
      const minQty = Number(step?.bulkQuantity);
      const price = parseLocalPrice(step?.bulkPrice, step?.formattedBulkPrice, config);
      if (Number.isInteger(minQty) && minQty > 0 && price && price.amount > 0) tiers.push({ minQty, price: price.amount, currency: price.currency });
    }
    return tiers.sort((a, b) => a.minQty - b.minQty);
  }

  /**
   * Mindestabnahme. Die Seitendaten liefern kein Mindestabnahme-Feld:
   * QUANTITY_PC kennt nur currentCount (Voreinstellung der Mengenauswahl,
   * keine Mindestabnahme), maxBuyCount, hintText und den Bestand (geprüft an
   * allen Aufnahmen, 03.10.2026). Deshalb gilt die Vorgabe von AliExpress,
   * Kauf ab 1 Stück, mit minOrderSource "default". Taucht später ein echtes
   * Feld auf, wird es hier mit Beleg ergänzt.
   */
  function minOrderOf() {
    return { minOrder: 1, minOrderSource: 'default' };
  }

  /** Steuerhinweis der Preiszeile als Text (Beleg); ob inklusive, sagt nur der Text. */
  function taxNoteOf(modules) {
    const views = Array.isArray(modules.PRICE_EXTEND?.priceExtendViews) ? modules.PRICE_EXTEND.priceExtendViews : [];
    const tax = views.find((v) => v?.type === 'tax');
    return nonEmpty(tax?.content) || nonEmpty(modules.PRICE_EXTEND?.taxInfo?.content);
  }

  function skusOf(modules, currencyHint) {
    const sku = modules.SKU;
    const price = modules.PRICE;
    const config = parseJson(price?.priceLocalConfig) || null;
    const values = skuValueMap(sku);
    const paths = Array.isArray(sku?.skuPaths) ? sku.skuPaths : [];
    const out = [];
    let currency = null;
    for (const path of paths) {
      const skuId = idString(path?.skuIdStr) || idString(path?.skuId);
      if (!skuId) continue;
      const { attributes, image } = skuAttributes(path.skuAttr, values);
      const info = priceInfoOf(price, skuId);
      const parsed = info ? parseLocalPrice(info.salePriceLocal, info.salePriceString, config) : null;
      const { priceKind, signals } = priceKindOf(info, skuId, modules);
      const { minOrder, minOrderSource } = minOrderOf();
      const stock = path.skuStock == null || path.skuStock === '' ? null : Number(path.skuStock);
      let available = null;
      if (path.salable === false || (Number.isFinite(stock) && stock <= 0)) available = false;
      else if (path.salable === true) available = true;
      const skuCurrency = parsed?.currency || currencyHint || null;
      currency = currency || skuCurrency;
      out.push({
        skuId,
        attributes,
        price: parsed ? parsed.amount : null,
        currency: parsed ? skuCurrency : null,
        priceKind,
        priceSignals: signals,
        minOrder,
        minOrderSource,
        tiers: tiersOf(modules, skuId, config),
        taxIncluded: null,
        available,
        stock: Number.isFinite(stock) ? stock : null,
        image,
        soldByLot: typeof info?.sellerByLot === 'boolean' ? info.sellerByLot : null,
      });
    }
    return { skus: out, currency };
  }

  /** Versand der voreingestellten Lieferart; gilt für das Produkt, nicht je SKU. */
  function shippingOf(modules) {
    const shipping = modules.SHIPPING;
    const layouts = Array.isArray(shipping?.deliveryLayoutInfo) ? shipping.deliveryLayoutInfo : [];
    const chosen = layouts.find((l) => l?.bizData?.deliveryOptionCode && l.bizData.deliveryOptionCode === shipping?.selectedDeliveryOptionCode) || layouts[0];
    const biz = chosen?.bizData;
    if (!biz) return null;
    let amount = null;
    if (biz.shippingFee === 'free') amount = 0;
    else if (biz.shippingFee === 'charge') {
      const value = biz.displayAmount === '' || biz.displayAmount == null ? NaN : Number(biz.displayAmount);
      if (Number.isFinite(value) && value >= 0) amount = value;
    }
    return {
      amount,
      currency: nonEmpty(biz.displayCurrency),
      option: nonEmpty(biz.deliveryOptionCode) || nonEmpty(biz.deliveryProviderCode),
      provider: nonEmpty(biz.deliveryProviderName) || nonEmpty(biz.company),
      shipTo: nonEmpty(biz.shipToCode),
      shipFrom: nonEmpty(biz.shipFromCode),
      deliveryDays: Number.isFinite(Number(biz.deliveryDayMin)) && Number.isFinite(Number(biz.deliveryDayMax)) && biz.deliveryDayMin != null && biz.deliveryDayMax != null
        ? { min: Number(biz.deliveryDayMin), max: Number(biz.deliveryDayMax) } : null,
      freeFromText: nonEmpty(biz.logisticsComposeThreshold),
      options: layouts.length,
      perSku: false,
    };
  }

  function categoryPathOf(global) {
    const fromPath = String(global?.categoryPath ?? '').split('/').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
    if (fromPath.length) return fromPath;
    const ids = global?.eventInfo?.clcEvent?.categoryInfo?.categoryIds;
    if (Array.isArray(ids) && ids.length) return ids.map(String).filter((s) => /^\d+$/.test(s));
    return [];
  }

  function propsOf(modules) {
    const module = modules.PRODUCT_PROP_PC;
    const list = Array.isArray(module?.showedProps) && module.showedProps.length ? module.showedProps : (Array.isArray(module?.props) ? module.props : []);
    const all = [];
    for (const p of list) {
      const name = nonEmpty(p?.attrName);
      const value = nonEmpty(p?.attrValue);
      if (name && value) all.push({ name, value });
    }
    return contracts.propsWithinBudget(all, LIMITS.propsMaxChars);
  }

  function imagesOf(modules) {
    const list = modules.HEADER_IMAGE_PC?.imagePathList || modules.HEADER_IMAGE_PC?.imgList || [];
    const out = [];
    for (const url of Array.isArray(list) ? list : []) {
      const plain = imageUrl(url);
      if (plain && !out.includes(plain)) out.push(plain);
    }
    return out;
  }

  function descriptionOf(modules) {
    // Die Beschreibung steht nicht in den Daten (DESC nennt nur Adressen); kein eigener Abruf.
    const text = nonEmpty(modules.DESC?.text) || nonEmpty(modules.DESC?.content);
    return text ? text.slice(0, LIMITS.descriptionMaxChars) : null;
  }

  /**
   * Profil aus den Modulen von mtop.aliexpress.pdp.pc.query (Seitendaten oder
   * Brücke). source: "page" | "bridge". Ohne erkennbaren Artikel: null.
   */
  function profileFromPdpResult(modules, { source = null } = {}) {
    if (!isObject(modules)) return null;
    const global = modules.GLOBAL_DATA?.globalData || {};
    const id = idString(global.productId) || idString(modules.PRICE?.productId) || idString(modules.SHIPPING?.deliveryLayoutInfo?.[0]?.bizData?.itemId);
    const title = nonEmpty(modules.PRODUCT_TITLE?.text) || nonEmpty(global.subject);
    if (!id && !title) return null;
    const shipping = shippingOf(modules);
    const { skus, currency } = skusOf(modules, shipping?.currency || null);
    const selected = idString(modules.SKU?.selectedSkuIdStr) || idString(modules.PRICE?.selectedSkuId) || idString(modules.SKU?.selectedSkuId);
    const taxNote = taxNoteOf(modules);
    return {
      profileVersion: PROFILE_VERSION,
      source,
      id,
      title,
      images: imagesOf(modules),
      categoryPath: categoryPathOf(global),
      props: propsOf(modules),
      skus,
      selectedSkuId: selected && skus.some((s) => s.skuId === selected) ? selected : (skus.length === 1 ? skus[0].skuId : null),
      selectedSkuSource: selected && skus.some((s) => s.skuId === selected) ? 'data' : (skus.length === 1 ? 'only' : null),
      currency: currency || shipping?.currency || null,
      taxNote,
      shipping: shipping ? {
        amount: shipping.amount,
        option: shipping.option,
        currency: shipping.currency,
        shipTo: shipping.shipTo,
        perSku: false,
        provider: shipping.provider,
        shipFrom: shipping.shipFrom,
        deliveryDays: shipping.deliveryDays,
        freeFromText: shipping.freeFromText,
        options: shipping.options,
      } : null,
      related: [],
      description: descriptionOf(modules),
      store: nonEmpty(global.storeName) || nonEmpty(modules.SHOP_CARD_PC?.storeName) || null,
      signedIn: null,
    };
  }

  // ------------------------------------------------------------ Seite

  /**
   * Profil der gerade offenen Produktseite. pageGlobals: window (oder ein
   * Objekt mit _d_c_ / runParams); documentLike: document (optional) für den
   * aktuellen Auswahlzustand der Varianten. Ohne Daten: null.
   */
  function readPageProfile(pageGlobals, documentLike, { html } = {}) {
    const embedded = parseEmbeddedData(pageGlobals, html);
    if (!embedded.result) return null;
    const profile = pageProfileOf(embedded.result, documentLike, embedded.source);
    if (!profile) return null;
    const signed = pageGlobals?._d_c_?.DCData?.extParams?.signedIn;
    profile.signedIn = typeof signed === 'boolean' ? signed : null;
    return profile;
  }

  /**
   * Profil aus den Startmodulen der Seite (eingebettet oder von der Brücke nachgereicht,
   * embeddedSource nennt die Herkunft); Variantenauswahl wie im DOM. Ohne Daten: null.
   */
  function pageProfileOf(modules, documentLike, embeddedSource) {
    const profile = profileFromPdpResult(modules, { source: 'page' });
    if (!profile) return null;
    profile.embeddedSource = embeddedSource;
    const chosen = documentLike ? selectedSkuFromDocument(profile, documentLike) : null;
    if (chosen) {
      profile.selectedSkuId = chosen;
      profile.selectedSkuSource = 'document';
    }
    return profile;
  }

  /**
   * Auswahl aus dem DOM: je Eigenschaftszeile das markierte Feld
   * ([class*="sku-item--selected"]) mit Titel oder Bild-alt; passt genau eine
   * SKU zu allen gewählten Werten, gilt sie. Sonst null (Daten-Auswahl bleibt).
   */
  function selectedSkuFromDocument(profile, doc) {
    if (typeof doc?.querySelectorAll !== 'function') return null;
    const picked = [];
    for (const el of doc.querySelectorAll('[class*="sku-item--selected"]')) {
      const label = clean(el.getAttribute?.('title') || el.querySelector?.('img')?.getAttribute?.('alt') || el.textContent);
      if (label) picked.push(label.toLowerCase());
    }
    if (!picked.length) return null;
    const fits = profile.skus.filter((sku) => picked.every((label) => sku.attributes.some((a) => String(a.value || '').toLowerCase() === label)));
    return fits.length === 1 ? fits[0].skuId : null;
  }

  // ------------------------------------------------------------ Karten (Suche, Empfehlungen, Bildsuche)

  /**
   * Ein Angebot aus einer Karte der Suchdaten, der Empfehlungen oder der
   * Bildsuche (gleicher Aufbau: productId, title.displayTitle,
   * prices.salePrice, trace.utLogMap). Unbrauchbares: null.
   */
  function readItemCard(item, { module = null, rank = null } = {}) {
    const id = idString(item?.productId) || idString(item?.itemId);
    const title = nonEmpty(item?.title?.displayTitle) || nonEmpty(item?.title?.seoTitle) || nonEmpty(typeof item?.title === 'string' ? item.title : '');
    if (!id || !title) return null;
    const sale = item?.prices?.salePrice || {};
    const original = item?.prices?.originalPrice || {};
    const log = item?.trace?.utLogMap || {};
    const price = Number(sale.minPrice);
    const categoryPath = String(log.categoryId ?? '').split(',').map((s) => s.trim()).filter((s) => /^\d+$/.test(s));
    const trades = Number(log.real_trade_count);
    const points = Array.isArray(item?.sellingPoints) ? item.sellingPoints : [];
    const shippingTexts = points
      .filter((p) => /ship|freight|deliver/i.test(String(p?.source || '')))
      .map((p) => nonEmpty(p?.tagContent?.tagText))
      .filter(Boolean);
    return {
      id,
      title,
      price: Number.isFinite(price) && price > 0 ? price : null,
      currency: nonEmpty(sale.currencyCode),
      originalPrice: Number(original.minPrice) > 0 ? Number(original.minPrice) : null,
      priceType: nonEmpty(sale.priceType),
      promotionCode: nonEmpty(log.pro_tool_code),
      skuId: idString(item?.prices?.skuId) || idString(log.sku_id),
      shippingTexts,
      categoryPath,
      postCategoryId: idString(item?.trace?.exposure?.postCategoryId),
      imageId: imageId(item?.image?.imgUrl),
      sold: nonEmpty(item?.trade?.tradeDesc),
      soldCount: Number.isFinite(trades) ? trades : null,
      rating: Number(item?.evaluation?.starRating) > 0 ? Number(item.evaluation.starRating) : null,
      bundle: /BundleDeals/i.test(String(item?.productDetailUrl || '')),
      // Nur Kombi-Knaller: normale Karten verlinkt der Kern auf die Artikelseite.
      url: /BundleDeals/i.test(String(item?.productDetailUrl || '')) ? bundleUrl(item.productDetailUrl) : null,
      module,
      rank,
    };
  }

  /** Alle Kartenlisten einer mtop-Antwort (data.result[].mods.listItems, data.mods.itemList.content). */
  function cardLists(body) {
    const data = body?.data ?? body;
    const lists = [];
    const results = Array.isArray(data?.result) ? data.result : [data?.result, data].filter(Boolean);
    for (const r of results) {
      if (Array.isArray(r?.mods?.listItems)) lists.push(r.mods.listItems);
      if (Array.isArray(r?.mods?.itemList?.content)) lists.push(r.mods.itemList.content);
    }
    return lists;
  }

  /**
   * Empfehlungen der Produktseite (mtop.relationrecommend…recommend) als
   * related[]: { id, title, price, imageId, module }. module = Szenario der
   * Anfrage (z. B. "pcDetailTopMoreOtherSeller").
   */
  function parseRecommendResponse(body, module) {
    const out = [];
    for (const list of cardLists(parseJson(body))) {
      list.forEach((item, index) => {
        const card = readItemCard(item, { module, rank: index + 1 });
        if (card) out.push({ id: card.id, title: card.title, price: card.price, currency: card.currency, imageId: card.imageId, categoryPath: card.categoryPath, module, rank: card.rank });
      });
    }
    return out;
  }

  /** Lieferangaben der Seite in Vertragsform (SHIPPING.shipFrom, minDays, maxDays). */
  function deliveryOf(shipping) {
    const out = {};
    if (typeof shipping.shipFrom === 'string' && shipping.shipFrom.trim()) out.shipFrom = shipping.shipFrom.trim();
    const day = (x) => (Number.isInteger(x) && x >= 0 && x <= 365 ? x : null);
    const min = day(shipping.deliveryDays?.min);
    const max = day(shipping.deliveryDays?.max);
    if (min !== null && max !== null && min <= max) Object.assign(out, { minDays: min, maxDays: max });
    return out;
  }

  /**
   * Profil in die strenge Vertragsform bringen
   * (NOCHBILLIGER_CONTRACTS.SCHEMAS.PROFILE): nur die Vertragsfelder, ohne
   * Belegfelder (source, priceSignals, stock, taxNote …). Zwei Regeln, weil
   * der Vertrag dort keinen leeren Wert erlaubt — beide stehen im Belegprofil
   * nachvollziehbar daneben:
   *   minOrder ohne gültigen Wert → 1 (Vorgabe von AliExpress: Kauf ab 1 Stück;
   *     das Belegprofil nennt die Quelle in minOrderSource),
   *   available ohne Feld → true, nur ein ausdrückliches salable:false oder ein
   *     Bestand ≤ 0 macht eine SKU unverfügbar.
   * Leerer Kategoriepfad → null. Ohne Titel oder Nummer: null (kein Profil).
   * Versandland (shipFrom) und Lieferzeit (minDays/maxDays, ganze Tage) nur, wenn die Seite sie
   * nennt — eine Spanne nur vollständig und nicht verkehrt herum.
   */
  function toContractProfile(profile) {
    if (!isObject(profile) || !profile.id || !profile.title) return null;
    const skus = (Array.isArray(profile.skus) ? profile.skus : []).map((sku) => ({
      skuId: sku.skuId,
      attributes: (sku.attributes || []).filter((a) => a && a.name && a.value != null).map((a) => ({ name: String(a.name), value: String(a.value) })),
      price: Number.isFinite(sku.price) && sku.price >= 0 ? sku.price : null,
      priceKind: sku.priceKind || 'unknown',
      minOrder: Number.isInteger(sku.minOrder) && sku.minOrder >= 1 ? sku.minOrder : 1,
      tiers: (sku.tiers || []).map((t) => ({ minQty: t.minQty, price: t.price })),
      taxIncluded: typeof sku.taxIncluded === 'boolean' ? sku.taxIncluded : null,
      available: sku.available !== false,
      image: sku.image || null,
    }));
    const shipping = profile.shipping ? {
      amount: Number.isFinite(profile.shipping.amount) ? profile.shipping.amount : null,
      option: profile.shipping.option ?? null,
      currency: profile.shipping.currency ?? null,
      shipTo: profile.shipping.shipTo ?? null,
      perSku: false,
      ...deliveryOf(profile.shipping),
    } : null;
    return {
      id: String(profile.id),
      title: String(profile.title),
      images: (profile.images || []).map(String),
      categoryPath: Array.isArray(profile.categoryPath) && profile.categoryPath.length ? profile.categoryPath.map(String) : null,
      props: (profile.props || []).map((p) => ({ name: String(p.name), value: String(p.value) })),
      skus,
      selectedSkuId: profile.selectedSkuId && skus.some((s) => s.skuId === profile.selectedSkuId) ? profile.selectedSkuId : null,
      currency: profile.currency ?? null,
      shipping,
      related: (profile.related || []).filter((r) => r && /^\d{1,24}$/.test(String(r.id))).map((r) => ({
        id: String(r.id),
        title: String(r.title || ''),
        price: Number.isFinite(r.price) && r.price >= 0 ? r.price : null,
        imageId: r.imageId ?? null,
        module: String(r.module || ''),
      })),
      description: profile.description ?? null,
    };
  }

  const api = {
    PROFILE_VERSION,
    toContractProfile,
    priceKindFromSignals,
    parseEmbeddedData,
    balancedJson,
    profileFromPdpResult,
    readPageProfile,
    pageProfileOf,
    selectedSkuFromDocument,
    readItemCard,
    cardLists,
    parseRecommendResponse,
    parseLocalPrice,
    imageId,
    imageUrl,
  };
  root.NOCHBILLIGER_PROFILE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
