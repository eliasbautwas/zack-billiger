// Liest Angebote aus AliExpress-Seiten: Angebotskarten (Startseite, Suche,
// Empfehlungen), Karten der Kombi-Knaller-Seite, eingebettete Suchdaten und
// den Artikel einer Produktseite. Nur lesen — keine Seitenänderung, kein Netzwerk.
//
// Aufbau geprüft an de.aliexpress.com am 29.09.2026:
// - Karten: <a href="…/item/<id>.html"> bzw. <a href="…/BundleDeals…?productIds=<id>:<sku>">
//   mit <h3>Titel</h3> und einem Preis-Element mit aria-label="4,69€".
// - Kombi-Knaller-Seite: <div id="<id>"> mit aria-label=Titel, Preis in
//   [class*="minPrice_"] und AliExpress-Stückpreis "0,66€/Stück".
// - Suche: JSON in window._dida_config_._init_data_ (60 Angebote je Seite).
// - Produktseite: h1[data-pl="product-title"], [class*="price-default--current"],
//   Varianten in [class*="sku-item--property"], Bilder in [class*="slider--"],
//   Shopname in [class*="store-detail--storeName--"] (nicht auf jeder Seite),
//   Spezifikationen als [class*="specification--prop--"] mit --title-- und
//   --desc--; sie laden erst beim Scrollen, "Markenname" steht oft erst hinter
//   "Mehr anzeigen" (geprüft 29.09.2026).
//
// Geprüft 01.10.2026:
// - SuperDeals-Seite (/ssr/…/Deals-HomePage?source=superdeals): <a id="<id>"
//   class="productContainer" href="…/item/<id>.html"> mit dem Titel im
//   aria-label des Bildrahmens und in [class*="title"], der Preis als Text
//   "65,99€" in [class*="price_"] (ohne aria-label).
// - Startseite, Karussells „Super Angebote" und „Kombi-Knaller": Karten
//   <div data-product-ids="<id>" role="link" aria-label=Titel> mit <h3> und
//   Preis als Text, im Link auf die SuperDeals- bzw. Kombi-Knaller-Seite.
// - Suche: SuperDeals tragen trace.utLogMap.pro_tool_code "realSuperDeals"
//   oder "superDeals" bzw. ein Abzeichen der Quelle "card_hot_deals_atm" oder
//   "card_super_deals_…" (sellingPoints[].source).
//
// Art eines Angebots (kind): 'bundle' (Kombi-Knaller, Preis im
// Kombi-Warenkorb), 'superdeal' (SuperDeals-Preis des Artikels) oder 'normal'.
// Ohne kind ist die Art an dieser Stelle nicht erkennbar (z. B. Empfehlungen
// auf der Produktseite); der Speicher übernimmt dann die zuletzt erkannte.

(function (root) {
  // Bildkennung aus den Verträgen des Suchkerns, Stückpreisangabe aus offer-match.js; in
  // Node-Tests ohne vorab geladene Skripte per require.
  const nodeRequire = (path) => (typeof module === 'object' && typeof require === 'function' ? require(path) : null);
  const { imageId } = root.NOCHBILLIGER_CONTRACTS || nodeRequire('../../../../shared/zack-billiger/extension-contracts.js');
  const { parseUnitChip } = root.NOCHBILLIGER_MATCH || nodeRequire('../shared/offer-match.js');
  const { isBundleLink, isSuperDealsLink } = root.NOCHBILLIGER_FILTER;

  const ITEM_ID_RE = /\/item\/(\d{6,})/;
  const BUNDLE_ID_RE = /[?&]productIds=(\d{6,})/;
  const PRICE_RE = /(?:(€|US\s?\$|\$|£|CHF)\s*)?(\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?|\d+(?:[.,]\d{1,2})?)\s*(€|US\s?\$|\$|£|CHF)?/;
  const CURRENCIES = { '€': 'EUR', '$': 'USD', 'US $': 'USD', 'US$': 'USD', '£': 'GBP', CHF: 'CHF' };

  function clean(text) {
    return String(text ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  }

  /** "4,69€" -> { price: 4.69, currency: 'EUR' }; null, wenn kein Preis mit Währung. */
  function parsePrice(text) {
    const m = clean(text).match(PRICE_RE);
    if (!m) return null;
    const symbol = (m[1] || m[3] || '').replace(/\s/g, ' ');
    if (!symbol) return null;
    // "1.234,56" / "1 234" = Tausenderpunkte; "12.99" / "4,69" = Dezimalstelle.
    const number = /^\d{1,3}(?:[.\s]\d{3})+(?:,\d{1,2})?$/.test(m[2])
      ? m[2].replace(/[.\s]/g, '').replace(',', '.')
      : m[2].replace(',', '.');
    const price = Number.parseFloat(number);
    if (!Number.isFinite(price) || price <= 0) return null;
    return { price, currency: CURRENCIES[symbol] || CURRENCIES[symbol.replace(/\s/g, '')] || symbol };
  }

  // Versandangaben: "Kostenloser Versand", "+Versand: 1,99€", "Versand: 2,99 €",
  // "Kostenloser Versand ab 10€", "Free shipping over €10", "+ 1,99€ Versand".
  // "Standard: 4,41€" steht im Lieferblock der Produktseite (Standardversand, geprüft 29.09.2026).
  const SHIP_WORD = '(?:versandkosten|versand|lieferung|shipping|delivery|standard|express)';
  const PRICE_PART = String.raw`((?:€|US\s?\$|\$|£|CHF)\s*\d[\d.,]*|\d[\d.,]*\s*(?:€|US\s?\$|\$|£|CHF))`;
  const FREE_RE = new RegExp(String.raw`(?:kostenlos\w*|gratis|free)\s+${SHIP_WORD}|${SHIP_WORD}\s*:?\s*(?:kostenlos|gratis|free)`, 'i');
  const FREE_FROM_RE = new RegExp(String.raw`^\s*(?:ab|über|ueber|over|from|for orders over)\s+${PRICE_PART}`, 'i');
  const PAID_RE = new RegExp(String.raw`${SHIP_WORD}\s*:?\s*\+?\s*${PRICE_PART}|\+\s*${PRICE_PART}\s*${SHIP_WORD}`, 'i');

  /**
   * Versandangabe aus einem Text: { cost, freeFrom } — cost 0 = kostenlos,
   * freeFrom = Mindestbestellwert dafür. null, wenn der Text keine nennt.
   */
  function parseShipping(text) {
    const t = clean(text);
    const free = t.match(FREE_RE);
    if (free) {
      const from = t.slice(free.index + free[0].length).match(FREE_FROM_RE);
      const threshold = from ? parsePrice(from[1]) : null;
      return { cost: 0, freeFrom: threshold ? threshold.price : null, ...(threshold ? { currency: threshold.currency } : {}) };
    }
    const paid = t.match(PAID_RE);
    const price = paid ? parsePrice(paid[1] || paid[2]) : null;
    if (!price) return null;
    return { cost: price.price, freeFrom: null, currency: price.currency };
  }

  /** Versandkosten zu einem Preis: Zahl (0 = kostenlos) oder null, wenn unbekannt. */
  function shippingCost(info, price, currency = null) {
    if (!info || (currency && info.currency && info.currency !== currency)) return null;
    if (info.freeFrom != null && !(price >= info.freeFrom)) return null; // Mindestwert nicht erreicht, Betrag unbekannt
    return info.cost;
  }

  /** Erste Versandangabe unter mehreren Texten. */
  function shippingFrom(texts, price, currency = null) {
    for (const text of texts) {
      if (!/versand|lieferung|shipping|delivery|standard|express/i.test(text)) continue;
      const info = parseShipping(text);
      const cost = shippingCost(info, price, currency);
      if (cost != null) return cost;
    }
    return null;
  }

  function absoluteUrl(href, base) {
    try { return new URL(href, base).href; } catch { return ''; }
  }

  function thumbOf(url) {
    const m = String(url ?? '').match(/^(?:https?:)?(\/\/[^/]+\/kf\/(?:[SHU][0-9a-f]{32}[0-9a-z]?|HTB[0-9A-Za-z]{20,40})\.(?:jpe?g|png|webp))/i);
    return m ? `https:${m[1]}` : '';
  }

  function productImages(el) {
    const out = [];
    for (const img of el.querySelectorAll('img')) {
      const src = img.currentSrc || img.src || img.getAttribute('src') || '';
      if (!/\.(?:jpe?g|webp)/i.test(src)) continue; // Abzeichen sind .png
      const id = imageId(src);
      if (id && !out.some((o) => o.id === id)) out.push({ id, thumb: thumbOf(src) });
    }
    return out;
  }

  function findPriceIn(el) {
    for (const node of el.querySelectorAll('[aria-label]')) {
      const label = node.getAttribute('aria-label');
      if (/\d/.test(label) && /€|\$|£|CHF/.test(label) && label.length < 30) {
        const p = parsePrice(label);
        if (p) return p;
      }
    }
    return null;
  }

  const PRICE_ONLY_RE = /^(?:€|US\s?\$|\$|£|CHF)?\s*\d[\d.,\s]*\s*(?:€|US\s?\$|\$|£|CHF)?$/;
  // Durchgestrichener Vorher-Preis, z. B. class="ori_price_3b1b3a68".
  const OLD_PRICE_CLASS = /(?:^|[\s_-])(?:ori|origin|old|del)(?:[\s_-]|$)|original|strike|line-?through/i;

  /**
   * Preis als sichtbarer Text ("65,99€", ohne aria-label): ein Element, dessen
   * ganzer Text ein Preis ist — bevorzugt mit "price" im Klassennamen, nie der
   * durchgestrichene Vorher-Preis. null, wenn keiner da ist.
   */
  function findPriceTextIn(el) {
    let fallback = null;
    for (const node of el.querySelectorAll('span, div')) {
      if (node.childElementCount) continue;
      const text = clean(node.textContent);
      if (!text || text.length > 20 || !PRICE_ONLY_RE.test(text)) continue;
      const cls = `${node.getAttribute('class') || ''} ${node.parentElement?.getAttribute('class') || ''}`;
      if (OLD_PRICE_CLASS.test(cls) || node.closest('del, s')) continue;
      const price = parsePrice(text);
      if (!price) continue;
      if (/price/i.test(cls)) return price;
      fallback = fallback || price;
    }
    return fallback;
  }

  /** Titel einer Angebotskarte: Überschrift, Titel-Element, aria-label oder Bild-alt (kurze wie "icon" zählen nicht). */
  function cardTitle(el) {
    const long = (text) => {
      const t = clean(text);
      return t.length >= 15 ? t : '';
    };
    const labelled = [el, ...el.querySelectorAll('[aria-label]')].find((node) => long(node.getAttribute('aria-label')));
    const alt = [...el.querySelectorAll('img[alt]')].find((img) => long(img.getAttribute('alt')));
    return clean(el.querySelector('h3')?.textContent)
      || clean(el.querySelector('[role="heading"][title]')?.getAttribute('title'))
      || long(el.querySelector('[class*="title" i]')?.textContent)
      || long(labelled?.getAttribute('aria-label'))
      || long(alt?.getAttribute('alt'));
  }

  /** Versand in einer Angebotskarte: kurze Textstücke mit Versandangabe. */
  function shippingIn(el, price, currency = null) {
    const texts = [];
    for (const node of el.querySelectorAll('span, div, p')) {
      if (node.children.length > 3) continue;
      const text = clean(node.textContent);
      if (text.length < 60) texts.push(text);
    }
    return shippingFrom(texts, price, currency);
  }

  function unitChipIn(el) {
    const text = clean(el.textContent);
    return /\/\s*(?:stück|paar|pc|pcs|piece|pair|set)\b/i.test(text) ? parseUnitChip(text) : null;
  }

  /**
   * Eine Angebotskarte (<a>) lesen; null, wenn Titel oder Preis fehlen.
   * kind: Art aus dem Umfeld ('superdeal' auf der SuperDeals-Seite), sonst
   * unbekannt; ein Kombi-Knaller-Link ist immer 'bundle'.
   * scope: optionaler Kachel-Rahmen; verhindert, dass closest() darüber hinaus greift.
   */
  function readAnchorCard(a, base, kind, scope = null) {
    const href = absoluteUrl(a.getAttribute('href'), base);
    const bundle = isBundleLink(href);
    const id = (href.match(bundle ? BUNDLE_ID_RE : ITEM_ID_RE) || [])[1];
    if (!id) return null;
    const title = cardTitle(a) || (scope ? cardTitle(scope) : '');
    // Der Preis steht mal in der Karte (<a>), mal daneben im selben Kachel-Rahmen.
    const matched = a.closest?.('[class*="card"], [class*="Card"]') || null;
    const box = matched && (!scope || scope.contains?.(matched)) ? matched : (scope || a);
    // Preistext aus dem Rahmen nur innerhalb einer einzelnen Kachel (scope): dokumentweit
    // kann der nächste „card“-Rahmen ein Karussell sein und den Preis eines anderen Artikels liefern.
    const price = findPriceIn(a) || findPriceIn(box) || findPriceTextIn(a) || (scope && box !== a ? findPriceTextIn(box) : null);
    if (!title || !price) return null;
    const images = productImages(a);
    const thumbs = images.length || !scope ? images : productImages(scope);
    return {
      id,
      bundle,
      kind: bundle ? 'bundle' : kind,
      title,
      price: price.price,
      currency: price.currency,
      url: bundle ? href : `${new URL(base).origin}/item/${id}.html`,
      images: thumbs.map((i) => i.id),
      thumb: thumbs[0]?.thumb || '',
      unitChip: unitChipIn(box),
      shipping: bundle ? null : shippingIn(box, price.price, price.currency),
    };
  }

  /** Karte auf der Kombi-Knaller-Seite (<div id="1005…">) lesen. */
  function readChannelCard(el, base) {
    const id = el.id;
    const title = clean(el.querySelector('[aria-label]')?.getAttribute('aria-label')
      || el.querySelector('[class*="title"]')?.textContent);
    const priceEl = el.querySelector('[class*="minPrice"], [class*="price"]');
    const price = parsePrice(priceEl?.textContent);
    if (!title || !price) return null;
    const images = productImages(el);
    const url = new URL(base);
    return {
      id,
      bundle: true,
      kind: 'bundle',
      title,
      price: price.price,
      currency: price.currency,
      url: `${url.origin}${url.pathname}?businessCode=guide&productIds=${id}`,
      images: images.map((i) => i.id),
      thumb: images[0]?.thumb || '',
      unitChip: unitChipIn(el),
    };
  }

  /**
   * Karte ohne eigenen Link (<div data-product-ids="1005…" role="link">, etwa in
   * den Karussells der Startseite). Die Art ergibt sich aus dem umgebenden Link:
   * Kombi-Knaller-Seite = 'bundle', SuperDeals-Seite = 'superdeal'.
   */
  function readIdCard(el, base, pageKind, scope = null) {
    const id = String(el.getAttribute('data-product-ids') || '').trim();
    if (!/^\d{6,}$/.test(id)) return null;
    const foundLink = el.closest?.('a[href]') || null;
    const link = foundLink && (!scope || scope.contains?.(foundLink)) ? foundLink : null;
    const href = link ? absoluteUrl(link.getAttribute('href'), base) : '';
    const bundle = isBundleLink(href);
    const title = cardTitle(el);
    const price = findPriceIn(el) || findPriceTextIn(el);
    if (!title || !price) return null;
    const images = productImages(el);
    const channel = bundle ? new URL(href) : null;
    return {
      id,
      bundle,
      kind: bundle ? 'bundle' : (isSuperDealsLink(href) || pageKind === 'superdeal') ? 'superdeal' : undefined,
      title,
      price: price.price,
      currency: price.currency,
      url: bundle ? `${channel.origin}${channel.pathname}?businessCode=guide&productIds=${id}` : `${new URL(base).origin}/item/${id}.html`,
      images: images.map((i) => i.id),
      thumb: images[0]?.thumb || '',
      unitChip: unitChipIn(el),
      shipping: bundle ? null : shippingIn(el, price.price, price.currency),
    };
  }

  /** Alle erkennbaren Angebote auf der Seite (oder innerhalb einer einzelnen Kachel). */
  function readOfferCards(doc, base) {
    const offers = [];
    const seen = new Map();
    const push = (offer) => {
      if (!offer) return;
      const key = `${offer.id}:${offer.bundle ? 'b' : 'n'}`;
      const known = seen.get(key);
      if (known) {
        // Dasselbe Angebot zweimal: eine erkannte Art gilt.
        if (!known.kind && offer.kind) known.kind = offer.kind;
        return;
      }
      seen.set(key, offer);
      offers.push(offer);
    };
    const scope = doc?.nodeType === 1 ? doc : null;
    // Auf der SuperDeals-Seite ist jedes Angebot ein SuperDeal.
    const pageKind = isBundleLink(base) ? 'bundle' : isSuperDealsLink(base) ? 'superdeal' : undefined;
    const anchorSel = 'a[href*="/item/"], a[href*="BundleDeals"]';
    const anchors = scope?.matches?.(anchorSel) ? [scope, ...doc.querySelectorAll(anchorSel)] : doc.querySelectorAll(anchorSel);
    for (const a of anchors) {
      try { push(readAnchorCard(a, base, pageKind === 'superdeal' ? 'superdeal' : undefined, scope)); } catch { /* einzelne Karte unlesbar — überspringen */ }
    }
    const idCards = scope?.matches?.('[data-product-ids]') ? [scope, ...doc.querySelectorAll('[data-product-ids]')] : doc.querySelectorAll('[data-product-ids]');
    for (const el of idCards) {
      try { push(readIdCard(el, base, pageKind, scope)); } catch { /* überspringen */ }
    }
    if (isBundleLink(base)) {
      const channelCards = scope?.matches?.('div[id]') ? [scope, ...doc.querySelectorAll('div[id]')] : doc.querySelectorAll('div[id]');
      for (const el of channelCards) {
        if (!/^\d{12,}$/.test(el.id)) continue;
        try { push(readChannelCard(el, base)); } catch { /* überspringen */ }
      }
    }
    return offers;
  }

  // ------------------------------------------------------------ Suchdaten (JSON)

  const INIT_START = '_init_data_= { data: ';
  const INIT_END = ' }/*!-->init-data-end--*/';

  function findItemList(node, depth = 0) {
    if (!node || typeof node !== 'object' || depth > 8) return null;
    if (Array.isArray(node.itemList?.content)) return node.itemList.content;
    for (const value of Object.values(node)) {
      const found = findItemList(value, depth + 1);
      if (found) return found;
    }
    return null;
  }

  async function gunzipBase64(text) {
    if (!text || typeof DecompressionStream !== 'function') return '';
    const bytes = Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('gzip'));
    return new Response(stream).text();
  }

  /** Alle kurzen Texte eines Suchtreffers (Versand steht je nach Seite woanders). */
  function shortTexts(node, out = [], depth = 0) {
    if (depth > 6 || out.length > 200) return out;
    if (typeof node === 'string') {
      if (node.length < 80) out.push(node);
    } else if (node && typeof node === 'object') {
      for (const [key, value] of Object.entries(node)) {
        if (key !== 'extraParams' && key !== 'title') shortTexts(value, out, depth + 1);
      }
    }
    return out;
  }

  /**
   * SuperDeal laut Suchdaten: Preis aus der SuperDeals-Aktion (pro_tool_code
   * "realSuperDeals"/"superDeals") oder SuperDeals-Abzeichen ("card_hot_deals_atm",
   * "card_super_deals_…"). Sprachunabhängig, anders als das Bild des Abzeichens.
   */
  function isSuperDealItem(item) {
    if (/superdeals/i.test(String(item?.trace?.utLogMap?.pro_tool_code || ''))) return true;
    const points = Array.isArray(item?.sellingPoints) ? item.sellingPoints : [];
    return points.some((point) => /super_?deals|hot_deals/i.test(String(point?.source || '')));
  }

  /**
   * Abzeichen von AliExpress an einem Suchtreffer, die das Panel zeigt: Choice
   * (Quelle "choice_atm") und Brand+ ("…brand_plus…"), jeweils mit dem Bild der
   * Seite. Nach der Quelle erkannt, nicht am Bild; nur https-Bilder von
   * AliExpress. Rückgabe: [{ kind: 'choice' | 'brandplus', img }].
   */
  function badgesOf(item) {
    const out = [];
    for (const point of Array.isArray(item?.sellingPoints) ? item.sellingPoints : []) {
      const source = String(point?.source || '');
      const kind = /^choice_atm$/i.test(source) ? 'choice' : /brand_plus/i.test(source) ? 'brandplus' : '';
      const img = String(point?.tagContent?.tagImgUrl || '');
      if (!kind || out.some((b) => b.kind === kind)) continue;
      if (!/^https:\/\/[a-z0-9.-]+\.(aliexpress-media\.com|alicdn\.com)\//i.test(img)) continue;
      out.push({ kind, img });
    }
    return out;
  }

  async function offerFromJson(item, origin) {
    const id = String(item.productId || '');
    const sale = item.prices?.salePrice;
    const title = clean(item.title?.displayTitle);
    if (!id || !title || !(sale?.minPrice > 0)) return null;
    const detail = String(item.productDetailUrl || '');
    const bundle = isBundleLink(detail);
    const imageUrls = [item.image?.imgUrl, ...(item.images || []).map((i) => i.imgUrl)];
    const images = imageUrls.map(imageId).filter(Boolean);
    try {
      // Variantenbilder, gzip+base64: "14:350853:S5f…j.jpg;…"
      const skuImages = await gunzipBase64(item.extraParams?.sku_images);
      for (const m of skuImages.matchAll(/(S[0-9a-f]{32}[0-9a-z]?)\./gi)) images.push(m[1]);
    } catch { /* Variantenbilder sind nur ein Zusatz */ }
    const tags = (item.sellingPoints || []).map((p) => p.tagContent?.tagText).filter(Boolean).join(' · ');
    return {
      id,
      bundle,
      kind: bundle ? 'bundle' : isSuperDealItem(item) ? 'superdeal' : 'normal',
      title,
      price: sale.minPrice,
      currency: sale.currencyCode || 'EUR',
      url: bundle ? absoluteUrl(detail, origin) : `${origin}/item/${id}.html`,
      images: [...new Set(images)],
      thumb: thumbOf(item.image?.imgUrl),
      badges: badgesOf(item),
      unitChip: /\//.test(tags) ? parseUnitChip(tags) : null,
      shipping: bundle ? null : shippingFrom(shortTexts(item), sale.minPrice, sale.currencyCode || 'EUR'),
    };
  }

  /**
   * Angebote aus dem HTML einer Suchseite. Rückgabe: Liste, oder null, wenn die
   * Seite keine Suchdaten enthält (z. B. Sicherheitsabfrage statt Ergebnissen).
   */
  async function parseSearchHtml(html, origin, { resultsOnly = false } = {}) {
    const start = html.indexOf(INIT_START);
    if (start < 0) return null;
    const end = html.indexOf(INIT_END, start);
    if (end < 0) return null;
    let data;
    try { data = JSON.parse(html.slice(start + INIT_START.length, end)); } catch { return null; }
    // Bei einer Suchzuordnung zählt nur das Ergebnismodul, kein beliebiges itemList.
    const root = data?.data?.root ?? data?.root;
    const items = resultsOnly ? root?.fields?.mods?.itemList?.content : findItemList(data);
    if (!Array.isArray(items)) return null;
    const offers = await Promise.all(items.map((item) => offerFromJson(item, origin).catch(() => null)));
    return offers.filter(Boolean);
  }

  /**
   * Angebote aus rohen Suchtreffern (items.raw der Browser-Suche,
   * src/content/fetch-client.js); unlesbare Treffer fallen weg.
   */
  async function offersFromItems(items, origin) {
    const list = Array.isArray(items) ? items : [];
    const offers = await Promise.all(list.map((item) => offerFromJson(item, origin).catch(() => null)));
    return offers.filter(Boolean);
  }

  /** Suchdaten, die AliExpress in die aktuelle Seite eingebettet hat. */
  async function readEmbeddedSearch(doc, origin, options) {
    for (const script of doc.querySelectorAll('script:not([src])')) {
      const text = script.textContent;
      if (text.includes(INIT_START)) return (await parseSearchHtml(text, origin, options)) || [];
    }
    return [];
  }

  // ------------------------------------------------------------ Produktseite

  /** Den Artikel der aktuellen Produktseite lesen; null, solange er nicht geladen ist. */
  function readProductPage(doc, href) {
    const id = (String(href).match(ITEM_ID_RE) || [])[1];
    if (!id) return null;
    const title = clean((doc.querySelector('h1[data-pl="product-title"]') || doc.querySelector('h1'))?.textContent);
    const priceEl = doc.querySelector('[class*="price-default--current--"], [class*="price--currentPriceText"], [data-pl="product-price"] [class*="current"]');
    const price = parsePrice(priceEl?.textContent);
    if (!title || !price) return null;

    // Gewählte Varianten, z. B. "Color: 10pcs XT90 Female".
    const variantParts = [];
    for (const prop of doc.querySelectorAll('[class*="sku-item--property--"]')) {
      const heading = clean(prop.querySelector('[class*="sku-item--title--"]')?.textContent);
      if (heading) { variantParts.push(heading); continue; }
      const selected = prop.querySelector('[class*="sku-item--selected"]');
      const value = clean(selected?.querySelector('img')?.getAttribute('alt') || selected?.textContent);
      if (value) variantParts.push(value);
    }

    // Nur Bilder des Artikels selbst: Galerie und Variantenbilder. Karussells mit
    // anderen Artikeln (Empfehlungen, "Add more"-Leiste) haben auch "slider"-Klassen.
    const imageEls = [...doc.querySelectorAll('[class*="image-view"] img, [class*="magnifier--"] img, [class*="sku-item--"] img')]
      .filter((img) => !img.closest('a[href*="/item/"]'));
    const images = [...new Set(imageEls.map((img) => imageId(img.getAttribute('src'))).filter(Boolean))];
    const srcs = imageEls.map((img) => img.getAttribute('src') || '');
    const thumb = srcs.map(thumbOf).find(Boolean) || srcs.find((src) => /^(?:https?:)?\/\//.test(src)) || '';
    const priceBox = priceEl.closest('[class*="price"]')?.parentElement || priceEl;

    // Marke und Shopname, soweit sichtbar — sie bleiben aus der Suche heraus.
    let brand = '';
    for (const prop of doc.querySelectorAll('[class*="specification--prop--"]')) {
      const name = clean(prop.querySelector('[class*="specification--title--"]')?.textContent);
      if (/^(?:markenname|marke|brand name|brand)$/i.test(name)) {
        brand = clean(prop.querySelector('[class*="specification--desc--"]')?.textContent);
        break;
      }
    }
    const store = clean(doc.querySelector('[class*="store-detail--storeName--"]')?.textContent);

    // Versand des Artikels, z. B. [class*="dynamic-shipping"] "Versand: 2,19€";
    // Empfehlungskarten (Links auf andere Artikel) zählen nicht.
    const shipTexts = [...doc.querySelectorAll('[class*="shipping" i], [class*="delivery" i]')]
      .filter((node) => !node.closest('a[href*="/item/"]'))
      .map((node) => clean(node.textContent))
      .filter((text) => text.length < 600)
      .sort((a, b) => a.length - b.length);

    return {
      id,
      title,
      variant: variantParts.join(' · '),
      price: price.price,
      currency: price.currency,
      images,
      thumb,
      unitChip: unitChipIn(priceBox),
      url: href,
      brand,
      store,
      shipping: shippingFrom(shipTexts, price.price, price.currency),
      description: [...doc.querySelectorAll('[class*="specification--prop--"]')]
        .slice(0, 16).map((node) => clean(node.textContent)).join(' · ').slice(0, 1200),
    };
  }

  // ------------------------------------------------------------ Produktdaten (Varianten)
  //
  // Antwort von AliExpress' Seitenschnittstelle mtop.aliexpress.pdp.pc.query
  // (data.result), geprüft 29.09.2026:
  // - SKU.skuProperties[]: { skuPropertyId, skuPropertyName, skuPropertyValues[]:
  //   { propertyValueIdLong, propertyValueDisplayName (Name des Händlers),
  //   propertyValueName, skuPropertyImagePath } }
  // - SKU.skuPaths[]: { skuIdStr, skuAttr "14:29#10PCS Female MT30;5:100", salable, skuStock }
  // - PRICE.skuIdStrPriceInfoMap[skuIdStr].salePriceString "11,69€"
  // - SHIPPING.deliveryLayoutInfo[].bizData: { deliveryOptionCode, shippingFee
  //   "free"|"charge", displayAmount 4.41, displayCurrency "EUR" }
  // - PRODUCT_TITLE.text, HEADER_IMAGE_PC.imagePathList, GLOBAL_DATA.globalData.storeName,
  //   PRODUCT_PROP_PC.showedProps[] { attrName, attrValue } ("Markenname")

  const CURRENCY_CODES = { EUR: 'EUR', USD: 'USD', GBP: 'GBP', CHF: 'CHF' };

  /** Versand der voreingestellten Lieferart: 0 (kostenlos), Betrag oder null (unbekannt). */
  function shippingOfProductData(shipping, currency) {
    const layouts = shipping?.deliveryLayoutInfo || [];
    const chosen = layouts.find((l) => l?.bizData?.deliveryOptionCode === shipping?.selectedDeliveryOptionCode) || layouts[0];
    const biz = chosen?.bizData;
    if (!biz) return null;
    if (biz.shippingFee === 'free') return 0;
    const rawAmount = biz.displayAmount;
    const amount = rawAmount == null || rawAmount === '' ? NaN : Number(rawAmount);
    if (biz.shippingFee === 'charge' && Number.isFinite(amount) && amount >= 0
      && (!currency || CURRENCY_CODES[biz.displayCurrency] === currency)) return amount;
    return null;
  }

  /**
   * Varianten eines Angebots aus seinen Produktdaten: { id, title, variants:
   * [{ text "Farbe: 10PCS Female MT30", price, currency, available, image, shipping }],
   * shipping, brand, store, images }; null, wenn die Daten keine Varianten enthalten.
   */
  function parseProductData(result) {
    const sku = result?.SKU;
    if (!sku || !Array.isArray(sku.skuPaths)) return null;
    const global = result.GLOBAL_DATA?.globalData || {};
    const values = new Map(); // "Eigenschaft:Wert" -> { name, value, image }
    for (const prop of sku.skuProperties || []) {
      for (const v of prop.skuPropertyValues || []) {
        values.set(`${prop.skuPropertyId}:${v.propertyValueIdLong}`, {
          name: clean(prop.skuPropertyName),
          value: clean(v.propertyValueDisplayName || v.propertyValueDefinitionName || v.propertyValueName),
          image: imageId(v.skuPropertyImagePath),
        });
      }
    }
    const prices = result.PRICE?.skuIdStrPriceInfoMap || {};
    const variants = [];
    let currency = null;
    for (const path of sku.skuPaths) {
      const parts = String(path.skuAttr || '').split(';').filter(Boolean).map((segment) => {
        const [key, alias] = segment.split('#');
        const known = values.get(key);
        if (known) return { ...known, value: known.value || clean(alias) };
        return alias ? { name: '', value: clean(alias), image: null } : null;
      }).filter(Boolean);
      const info = prices[path.skuIdStr] || {};
      const price = parsePrice(info.salePriceString || String(info.salePriceLocal || '').split('|')[0]);
      if (!price) continue;
      currency = currency || price.currency;
      variants.push({
        skuId: String(path.skuIdStr || ''),
        text: parts.map((p) => (p.name ? `${p.name}: ${p.value}` : p.value)).join(' · '),
        price: price.price,
        currency: price.currency,
        available: path.salable !== false && path.skuStock !== 0,
        image: parts.map((p) => p.image).find(Boolean) || null,
      });
    }
    const shipping = shippingOfProductData(result.SHIPPING, currency);
    // The response quotes default shipping, not a freight quote for every SKU.
    for (const v of variants) v.shipping = variants.length === 1 ? shipping : null;
    const props = [...(result.PRODUCT_PROP_PC?.showedProps || []), ...(result.PRODUCT_PROP_PC?.props || [])];
    const brandProp = props.find((p) => /^(?:markenname|marke|brand name|brand)$/i.test(clean(p?.attrName)));
    return {
      id: String(global.productId || result.PRICE?.productId || ''),
      title: clean(result.PRODUCT_TITLE?.text || global.subject),
      variants,
      shipping,
      currency,
      detailVersion: 2,
      brand: clean(brandProp?.attrValue),
      store: clean(global.storeName),
      images: (result.HEADER_IMAGE_PC?.imagePathList || []).map(imageId).filter(Boolean),
    };
  }

  /**
   * Den gerade angesehenen Artikel als mitgelesenes Angebot. Der Preis gilt für
   * die gewählte Variante; sie bleibt dabei, damit die Stückzahl zum Preis passt.
   */
  function productOffer(product, origin) {
    if (!product) return null;
    return {
      id: product.id,
      bundle: false,
      title: product.title,
      variant: product.variant || '',
      price: product.price,
      currency: product.currency,
      url: `${origin}/item/${product.id}.html`,
      images: product.images,
      thumb: product.thumb || '',
      unitChip: product.unitChip,
      shipping: product.shipping,
    };
  }

  // A visible CAPTCHA means stop, even when an API request still succeeds. #baxia-punish is
  // AliExpress' own slider page ("Schieberegler ziehen zur Verifizierung", seen 29.11.2026);
  // a bare "baxia" id is no sign, every normal page loads the aplus-baxia script.
  function hasVisibleChallenge(doc) {
    return [...doc.querySelectorAll('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="baxia"], iframe[src*="punish"], #baxia-punish')]
      .some((frame) => {
        const rect = frame.getBoundingClientRect();
        return rect.width > 100 && rect.height > 40
          && (typeof frame.checkVisibility !== 'function' || frame.checkVisibility({ visibilityProperty: true, opacityProperty: true }));
      });
  }

  const api = { hasVisibleChallenge, parsePrice, parseShipping, isSuperDealItem, shippingCost, readOfferCards, parseSearchHtml, offersFromItems, readEmbeddedSearch, readProductPage, parseProductData, productOffer };
  root.NOCHBILLIGER_READ = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
