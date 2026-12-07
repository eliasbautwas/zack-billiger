// „Preis mit Versand“ auf Produktseiten: Neben dem
// unveränderten AliExpress-Preis steht klein und grau, was die gewählte Menge mit Versand
// kostet („8,88 € mit Versand“). Zahl oder nichts: kein Lade- und kein Fehlerzustand.
//
// Quelle sind nur die Produktdaten der Seite, die die Brücke mitliest
// (src/page/product-data-bridge.js, PDP_STATE): die Startmodule oder die Antwort auf die neueste
// pdp.pc.adjust-Anfrage. Läuft eine Anfrage noch oder fehlt ihre Antwort, gibt es keinen Stand.
// Ein Stand gilt nur als Ganzes: Produkt, Variante, Menge, Lieferoption, Preis und Währung
// stammen aus ihm. Rechnung: Stückpreis der Variante (Staffel eingerechnet) × Menge + Versand der
// gewählten Lieferoption („free“ = 0). Fehlt dieser Versand, ist er unbekannt: keine erste
// Lieferoption als Ersatz, nichts aus einem älteren Stand — auch keine Staffel.
//
// Der Stand gilt nur, solange die Seite dazu passt: dieselbe Variante und Menge im Produktbereich
// und genau ein sichtbarer Hauptpreis, der genau den gerechneten Stückpreis in derselben Währung
// zeigt (Zahlenformat vollständig geprüft). Sonst gibt es weder Anzeige noch Rechnung.
// Klickt oder ändert jemand etwas im Lieferbereich, kann die Seite zwischen geladenen
// Lieferoptionen wechseln, ohne neu zu fragen: Der Versand ist dann bis zum nächsten Datenstand
// unbekannt (shipping null, keine Anzeige).
//
// Zwei Teile:
// - Datenstand und Rechnung hören auf Produkt- und Kombi-Seiten still mit. Der Preisvergleich
//   (compare-run.js) liest daraus order, auch wenn die Anzeige aus ist.
// - Die Anzeige ist die Funktion priceTotal am Rahmen (feature.js, Schalter SETTINGS.priceTotal):
//   ein eigener kleiner Host (data-zack-billiger) direkt hinter dem Hauptpreis, nur auf
//   Produktseiten. Im Produkt-Pop-up der Kombi-Seiten steht keine Zeile: dort rechnet AliExpress
//   den Versand über die ganze Kombi, eine Zahl je Artikel wäre irreführend. Von AliExpress
//   wird nichts verborgen, verschoben oder umgestaltet; ohne eindeutigen Hauptpreis keine Anzeige.
//   Kommt nichts zum sichtbaren Preis hinzu (1 Stück, Versand kostenlos), steht dort nichts:
//   eine zweite gleiche Zahl sagt nichts, und den kostenlosen Versand nennt AliExpress selbst.
//
// Einfuhrabgabe („14,83 € mit Versand und Zoll“): Für Direktimporte in die EU bis 150 € je Sendung
// erhebt die EU eine Pauschale je Warenkategorie, nicht je Stück, mit der MwSt. des Lieferlands;
// AliExpress schlägt sie an der Kasse auf. Sie kommt einmal hinzu, egal wie viele Stück, und nur
// wenn alles belegt ist (importFeeFor): Der Steuerhinweis des Datenstands sagt „an der Kasse
// berechnet“, die gewählte Lieferoption kommt aus einem bekannten Land außerhalb der EU, das
// Lieferland steht in der Tabelle in der Währung des Preises, und Stückpreis × Menge ≤ 150.
// Sonst nichts — die Anzeige bleibt „… mit Versand“. Tabelle und Hinweistexte kann der Suchdienst
// über rules (importFees, dutyDueLabels) je Land ersetzen bzw. ergänzen.
//
// Schnittstelle NOCHBILLIGER_PRICE_TOTAL: quantityFromDocument(doc, kombi) und order =
// { productId, skuId, quantity, currency, unitPrice, shipping, freeAbove } (shipping Zahl oder
// null = unbekannt; freeAbove: Choice-Versand mit Gratisgrenze, der Preisvergleich zählt ihn 0)
// oder null ohne gültigen Stand. Die Einfuhrabgabe bleibt intern (nur Anzeige).
//
// Klassisches Skript nach messages.js, page-profile.js, page-watch.js und feature.js.
// Node-Tests holen die Funktionen per require.

(function (root) {
  const ITEM_PATH = /\/item\/(\d{1,24})\.html/;
  const KOMBI_PATH = /^\/ssr\/\d{1,12}\/BundleDeals/;
  const MAX_QUANTITY = 100000;
  const SOON_MS = 60; // nach Klick oder Eingabe: erst die Seite umbauen lassen
  const WATCH_MS = 100;
  // Rechte Spalte mit Preis, Varianten und Menge; Empfehlungen und Kopfzeile liegen außerhalb.
  const INFO_SCOPE = '[class*="pdp-info-right"]';
  // Kaufspalte mit Menge und Kaufknöpfen; auf neueren Produktseiten neben der Preisspalte.
  const BUY_SCOPE = '[class*="pdp-body-top-right"], [class*="action--container"]';
  // Warenkorb-Leiste am Rand mit eigenen Mengenfeldern: nie als Produktmenge lesen.
  const SIDE_CART = '[class*="sidecart"]';
  // Produkt-Pop-up der Kombi-Seiten mit denselben Preis-, Varianten- und Mengenfeldern.
  const POPUP_SCOPE = '.pdp-mini-wrap';
  // Großer Preis der Seite, volle Klassennamen („…--current--<hash>“, nicht die Hülle „…--currentWrap“).
  const MAIN_PRICE = '[class*="price-default--current--"], [class*="price--current--"]';
  // Lieferbereich (Versandzeile, Lieferoptionen, Zieladresse) an seinen Klassennamen.
  const DELIVERY_CLASS = /shipping|ship-to|delivery|logistic/i;
  const QUANTITY_INPUTS = ['[class*="quantity--"] input', '[class*="quantity"] input', 'input[class*="input-number"]'];
  // Währungszeichen der sichtbaren Preise; alles andere (auch „$“ allein) zeigt nichts.
  const SYMBOLS = { '€': 'EUR', EUR: 'EUR', US$: 'USD', '£': 'GBP', CHF: 'CHF', 'zł': 'PLN', 'Kč': 'CZK' };
  const { language, locale, message: t } = root.NOCHBILLIGER_I18N || require('../shared/i18n.js');
  const HINT = t('totalHint');
  const EU = new Set(['AT', 'BE', 'BG', 'CY', 'CZ', 'DE', 'DK', 'EE', 'ES', 'FI', 'FR', 'GR', 'HR', 'HU', 'IE', 'IT',
    'LT', 'LU', 'LV', 'MT', 'NL', 'PL', 'PT', 'RO', 'SE', 'SI', 'SK']);
  // Abgabe je Lieferland: 3 € EU-Pauschalzoll + 2 € Abfertigungsgebühr, mit MwSt. des Lieferlands.
  const IMPORT_FEES = Object.freeze({
    DE: { amount: 5.95, currency: 'EUR' }, FR: { amount: 6, currency: 'EUR' }, AT: { amount: 6, currency: 'EUR' },
    IT: { amount: 6.1, currency: 'EUR' }, ES: { amount: 6.05, currency: 'EUR' }, NL: { amount: 6.05, currency: 'EUR' },
    BE: { amount: 6.05, currency: 'EUR' },
  });
  // Teiltexte des Steuerhinweises (PRICE_EXTEND.taxInfo.content), ohne Groß-/Kleinschreibung.
  // Deutsch aus den Seitendaten; die übrigen Sprachen sind als Zitate der Produktseite belegt (2026),
  // nicht selbst aufgenommen. Weitere Sprachen und neue Formulierungen: rules.dutyDueLabels.
  const DUTY_DUE = [
    'Zölle werden an der Kasse berechnet', // de
    'import charges will apply', 'duties calculated at checkout', 'duties will be calculated at checkout', // en
    'droits de douane sont calculés lors du paiement', // fr
    'aranceles se calculan al finalizar la compra', // es
    'dazi vengono calcolati al checkout', // it
    'douanerechten worden berekend bij het afrekenen', // nl
    'cła obliczane przy kasie', // pl
  ];
  const GOODS_LIMIT = 150; // Pauschale nur bis zu diesem Warenwert je Sendung
  const STYLE = 'display:inline-block !important; margin:0 0 0 8px !important; padding:0 !important; '
    + 'font-size:13px !important; font-weight:400 !important; line-height:1.3 !important; '
    + 'color:#8a8a8a !important; white-space:nowrap !important; vertical-align:baseline !important;';

  const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  const round2 = (x) => Math.round(x * 100) / 100;
  const same = (a, b) => Math.abs(a - b) < 0.005;
  const positiveInt = (v) => {
    const n = typeof v === 'string' && /^\d{1,6}$/.test(v.trim()) ? Number(v) : v;
    return Number.isInteger(n) && n >= 1 && n <= MAX_QUANTITY ? n : null;
  };
  /** Kennung als Zeichenkette; Zahlen nur, wenn sie exakt darstellbar sind. */
  const idOf = (v) => {
    if (typeof v === 'string') return /^\d{6,25}$/.test(v) ? v : null;
    return Number.isSafeInteger(v) && v > 0 ? String(v) : null;
  };

  // ------------------------------------------------------------ reine Funktionen

  /**
   * Sichtbarer Preis („6,89€“, „€ 1.234,56“, „US $8.88“) als { amount, currency } oder null.
   * Genau ein bekanntes Währungszeichen, Tausender in Dreiergruppen mit einem anderen Zeichen als
   * dem Dezimaltrenner, zwei oder keine Nachkommastellen, sonst nichts.
   */
  function moneyOf(text) {
    const t = String(text ?? '').replace(/[  ]/g, ' ').trim();
    const m = t.match(/^(\D*?)\s*(\d(?:[\d., ]*\d)?)\s*(\D*)$/);
    if (!m || (m[1] && m[3])) return null;
    const currency = SYMBOLS[`${m[1]}${m[3]}`.replace(/\s/g, '')] || null;
    const n = m[2].match(/^(\d{1,3}(?:([., ])\d{3})?(?:\2\d{3})*|\d+)(?:([.,])(\d{2}))?$/);
    if (!currency || !n || (n[2] && n[2] === n[3])) return null;
    const whole = n[1].replace(/\D/g, '');
    return { amount: Number(n[4] ? `${whole}.${n[4]}` : whole), currency };
  }

  /** Preisfeld der Daten („6,89€|6|89“: Anzeige | Ganzzahl | Nachkomma); alle Teile müssen passen. */
  function localPrice(local) {
    const parts = typeof local === 'string' ? local.split('|') : [];
    if (parts.length !== 3 || !/^\d{1,9}$/.test(parts[1]) || !/^(\d{2})?$/.test(parts[2])) return null;
    const amount = Number(parts[2] ? `${parts[1]}.${parts[2]}` : parts[1]);
    const shown = moneyOf(parts[0]);
    return shown && amount > 0 && same(shown.amount, amount) ? { amount, currency: shown.currency } : null;
  }

  /**
   * Gültiger Datenstand eines Brückenstands: { modules, skuId, quantity, option } oder null.
   * Nach einer adjust-Anfrage gilt nur deren Antwort; Variante, Menge und Lieferoption nennt
   * die Anfrage, die Antwort muss dieselbe Variante meinen. Sonst die Startmodule mit ihrer
   * Voreinstellung.
   */
  function standOf(state) {
    if (!isObj(state)) return null;
    if (state.asked) {
      const req = state.request;
      if (!isObj(state.adjust) || !isObj(req) || req.seq !== state.asked) return null;
      const answered = idOf(state.adjust.SKU?.selectedSkuIdStr);
      const skuId = idOf(req.skuId) || answered;
      if (answered && answered !== skuId) return null;
      return { modules: state.adjust, skuId, quantity: positiveInt(req.quantity), option: req.deliveryOption || null };
    }
    const m = state.start;
    if (!isObj(m)) return null;
    return { modules: m, skuId: idOf(m.SKU?.selectedSkuIdStr), quantity: positiveInt(m.QUANTITY_PC?.currentSkuQuantityView?.currentCount), option: null };
  }

  /** bizData der gewählten Lieferoption oder null. option: angefragte Lieferoption. */
  function chosenOption(shipping, option) {
    const code = shipping?.selectedDeliveryOptionCode;
    if (typeof code !== 'string' || !code || (option && option !== code)) return null;
    const layouts = Array.isArray(shipping.deliveryLayoutInfo) ? shipping.deliveryLayoutInfo : [];
    const chosen = layouts.filter((l) => l?.bizData?.deliveryOptionCode === code);
    return chosen.length === 1 ? chosen[0].bizData : null;
  }

  /** Versand der gewählten Lieferoption: Zahl oder null (unbekannt). option: angefragte Lieferoption. */
  function shippingFor(shipping, option, currency) {
    const biz = chosenOption(shipping, option);
    if (!biz) return null;
    if (biz.shippingFee === 'free') return 0;
    if (biz.shippingFee !== 'charge' || biz.displayCurrency !== currency) return null;
    const raw = biz.displayAmount;
    const amount = typeof raw === 'number' ? raw : /^\d{1,7}(\.\d{1,2})?$/.test(String(raw)) ? Number(raw) : NaN;
    return Number.isFinite(amount) && amount >= 0 ? amount : null;
  }

  /**
   * Rechnung für die Seite: state aus der Brücke, page { skuId, quantity, shown } (Auswahl und
   * sichtbarer Hauptpreis). { productId, skuId, quantity, currency, unitPrice, shipping, freeAbove }
   * oder null. freeAbove: Choice-Versand, den AliExpress ab einer Warenkorbgrenze („10,00€“) erlässt.
   */
  function orderOf(state, page) {
    const stand = standOf(state);
    const productId = idOf(state?.productId);
    if (!stand || !productId || !stand.skuId || !stand.quantity) return null;
    const m = stand.modules;
    const dataId = m.GLOBAL_DATA?.globalData?.productId ?? m.PRICE?.productId;
    if (dataId != null && String(dataId) !== productId) return null;
    if (page.skuId !== stand.skuId || page.quantity !== stand.quantity) return null;
    const base = localPrice(m.PRICE?.skuIdStrPriceInfoMap?.[stand.skuId]?.salePriceLocal);
    if (!base) return null;
    let unitPrice = base.amount;
    const ladder = m.LADDER_PRICE?.ladderPriceViewMap?.[stand.skuId];
    for (const step of Array.isArray(ladder) ? ladder : []) {
      const price = localPrice(step?.bulkPrice);
      const from = positiveInt(step?.bulkQuantity);
      if (from && from <= stand.quantity && price?.currency === base.currency && price.amount < unitPrice) unitPrice = price.amount;
    }
    // Die Seite zeigt einen anderen Stückpreis als den gerechneten: Daten veraltet oder nicht verstanden.
    const shown = page.shown;
    if (!shown || shown.currency !== base.currency || !same(shown.amount, unitPrice)) return null;
    const threshold = chosenOption(m.SHIPPING, stand.option)?.logisticsComposeThreshold;
    return { productId, skuId: stand.skuId, quantity: stand.quantity, currency: base.currency, unitPrice,
      shipping: shippingFor(m.SHIPPING, stand.option, base.currency),
      freeAbove: typeof threshold === 'string' && threshold.trim() !== '' };
  }

  /**
   * Einfuhrabgabe für einen Artikel, einmal unabhängig von der Menge: Betrag oder null, wenn
   * nicht alles belegt ist. rules: readRules des Suchdienstes (importFees, dutyDueLabels).
   */
  function importFeeFor({ taxText, shipFrom, shipTo, currency, goods }, rules = {}) {
    const norm = (value) => String(value).replace(/\s+/g, ' ').trim().toLowerCase(); // auch geschützte Leerzeichen
    const text = typeof taxText === 'string' ? norm(taxText) : '';
    const labels = [...DUTY_DUE, ...(rules.dutyDueLabels || [])];
    if (!text || !labels.some((label) => text.includes(norm(label)))) return null;
    if (!/^[A-Z]{2}$/.test(shipFrom) || EU.has(shipFrom) || !/^[A-Z]{2}$/.test(shipTo)) return null;
    const fee = { ...IMPORT_FEES, ...rules.importFees }[shipTo];
    if (!fee || !(fee.amount > 0) || fee.currency !== currency || !(goods > 0 && goods <= GOODS_LIMIT)) return null;
    return fee.amount;
  }

  /** Einfuhrabgabe zur Rechnung order aus demselben Datenstand; Betrag oder null. */
  function importFeeOf(state, order, rules) {
    const stand = order ? standOf(state) : null;
    const biz = stand ? chosenOption(stand.modules.SHIPPING, stand.option) : null;
    if (!biz) return null;
    return importFeeFor({ taxText: stand.modules.PRICE_EXTEND?.taxInfo?.content, shipFrom: biz.shipFromCode,
      shipTo: biz.shipToCode, currency: order.currency, goods: round2(order.unitPrice * order.quantity) }, rules);
  }

  function money(value, currency) {
    return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(value);
  }

  /**
   * Text der Anzeige („8,88 € mit Versand“, mit Abgabe „14,83 € mit Versand und Zoll“, bei
   * kostenlosem Versand „… mit Zoll“) oder null: Versand unbekannt oder nichts kommt hinzu.
   */
  function labelOf(order, shown, fee = null) {
    if (!order || order.shipping === null) return null;
    const total = round2(order.unitPrice * order.quantity + order.shipping + (fee || 0));
    if (shown && same(total, shown.amount)) return null;
    const key = !fee ? 'totalShipping' : order.shipping ? 'totalShippingAndDuty' : 'totalDuty';
    return t(key, { price: money(total, order.currency) });
  }

  /** Tooltip der Anzeige: mit Abgabe deren Betrag, sonst der allgemeine Hinweis. */
  function hintOf(order, fee = null) {
    return order && fee ? t('totalFeeHint', { price: money(fee, order.currency) }) : HINT;
  }

  // ------------------------------------------------------------ Seite lesen

  /** Produktbereich: rechte Spalte (sonst die Seite); Kombi-Seite: das zuletzt geöffnete Pop-up oder null. */
  function scopeOf(doc, kombi = false) {
    if (kombi) return [...doc.querySelectorAll(POPUP_SCOPE)].pop() || null;
    return doc.querySelector(INFO_SCOPE) || doc;
  }

  /**
   * Menge im Mengenfeld des Produktbereichs oder null. Produktseite: Preisspalte, dann die
   * Kaufspalte daneben (dort steht die Menge auf neueren Seiten); fehlen beide, die Seite.
   */
  function quantityFromDocument(doc, kombi = false) {
    const found = (kombi ? [scopeOf(doc, true)] : [doc.querySelector(INFO_SCOPE), doc.querySelector(BUY_SCOPE)]).filter(Boolean);
    for (const scope of found.length || kombi ? found : [doc]) {
      for (const selector of QUANTITY_INPUTS) {
        for (const input of scope.querySelectorAll(selector)) {
          if (input.closest?.(SIDE_CART)) continue;
          const n = positiveInt(input.value);
          if (n) return n;
        }
      }
    }
    return null;
  }

  /** Liegt el im Lieferbereich? Auch in Pop-ups außerhalb des Produktbereichs. */
  function inDelivery(el) {
    for (let n = el; n && n.getAttribute; n = n.parentElement) {
      if (DELIVERY_CLASS.test(n.getAttribute('class') || '')) return true;
    }
    return false;
  }

  /** Der eine Hauptpreis des Produktbereichs; mehrere oder keiner: null. */
  function mainPrice(scope) {
    const found = [...scope.querySelectorAll(MAIN_PRICE)].filter((el) => !el.closest('[data-zack-billiger]'));
    return found.length === 1 ? found[0] : null;
  }

  /**
   * Datenstand der Seite: hört auf die Brücke und rechnet auf Abruf mit der aktuellen Seite.
   * deps: { window, document, kombi, profile? }. Rückgabe { current(), onChange(fn) → abmelden, order }.
   */
  function createTracker(deps) {
    const win = deps.window;
    const doc = deps.document;
    const kombi = Boolean(deps.kombi);
    const { PDP_STATE } = root.NOCHBILLIGER_SHARED;
    const listeners = new Set();
    let state = null;
    let known = null; // { start, profile }: Varianten der Startmodule für die Auswahl der Seite
    // Nach Klick oder Änderung im Lieferbereich: Versand unbekannt bis zum nächsten neuen Datenstand.
    let deliveryTouched = false;
    const notify = () => { for (const fn of listeners) fn(); };
    const standKey = (s) => `${s?.productId}|${s?.asked}|${s?.adjust ? s.request?.seq : '-'}`;

    win.addEventListener('message', (event) => {
      if (event.source !== win || event.data?.type !== PDP_STATE.STATE) return;
      if (standKey(event.data) !== standKey(state)) deliveryTouched = false;
      state = event.data;
      notify();
    });
    win.postMessage({ type: PDP_STATE.REQUEST }, win.location?.origin || '*');
    const touch = (event) => {
      if (deliveryTouched || !inDelivery(event.target)) return;
      deliveryTouched = true;
      notify();
    };
    for (const type of ['click', 'change']) doc.addEventListener?.(type, touch, true);

    function skusOf() {
      const P = deps.profile || root.NOCHBILLIGER_PROFILE;
      if (!P || !isObj(state?.start)) return null;
      if (known?.start !== state.start) known = { start: state.start, profile: P.profileFromPdpResult(state.start, { source: 'page' }) };
      return { P, profile: known.profile };
    }

    /** { order, anchor, shown, fee } für die Seite, wie sie gerade ist, oder null. rules: readRules. */
    function current(rules) {
      const scope = state && scopeOf(doc, kombi);
      const anchor = scope ? mainPrice(scope) : null;
      const shown = anchor ? moneyOf(anchor.textContent) : null;
      const skus = shown ? skusOf() : null;
      if (!skus) return null;
      const list = skus.profile.skus;
      const skuId = skus.P.selectedSkuFromDocument(skus.profile, scope) || (list.length === 1 ? list[0].skuId : null);
      const order = orderOf(state, { skuId, quantity: quantityFromDocument(doc, kombi), shown });
      if (order && deliveryTouched) order.shipping = null;
      return order ? { order, anchor, shown, fee: importFeeOf(state, order, rules) } : null;
    }

    return {
      current,
      onChange(fn) { listeners.add(fn); return () => listeners.delete(fn); },
      get order() { return current()?.order || null; },
    };
  }

  /** Die kleine Anzeige hinter dem Hauptpreis. Rückgabe { render(), remove(), host }. */
  function createDisplay({ document: doc, tracker }) {
    let host = null;
    function render(rules) {
      const now = tracker.current(rules);
      const text = now && labelOf(now.order, now.shown, now.fee);
      if (!text) { host?.remove(); return; }
      if (!host) {
        host = doc.createElement('span');
        host.setAttribute('data-zack-billiger', 'price-total');
        host.setAttribute('lang', language);
        host.style.cssText = STYLE;
      }
      const hint = hintOf(now.order, now.fee);
      if (host.getAttribute('title') !== hint) host.setAttribute('title', hint);
      if (host.textContent !== text) host.textContent = text;
      if (now.anchor.nextElementSibling !== host) now.anchor.insertAdjacentElement('afterend', host);
    }
    function remove() {
      host?.remove();
      host = null;
    }
    return { render, remove, get host() { return host; } };
  }

  /** Funktion priceTotal für den Rahmen (register): Anzeige an, solange Schalter, Hauptschalter und Not-Aus es erlauben. */
  function displayFeature({ document: doc, tracker }) {
    const display = createDisplay({ document: doc, tracker });
    let unsubscribe = null;
    let timer = null;
    return {
      display,
      setting: 'priceTotal',
      needs: ['NOCHBILLIGER_PROFILE', 'NOCHBILLIGER_PAGE_WATCH'],
      routes: (loc) => ITEM_PATH.test(loc.pathname),
      start(ctx) {
        // Ändern sich die Regeln des Suchdienstes, startet der Rahmen die Funktion neu.
        const render = ctx.guard(() => display.render(ctx.rules));
        const soon = ctx.guard(() => { clearTimeout(timer); timer = setTimeout(render, SOON_MS); });
        unsubscribe = tracker.onChange(render);
        // Variante, Menge und Lieferoption wechseln per Klick oder Eingabe; Preis und Auswahl baut die Seite um.
        for (const type of ['click', 'input', 'change', 'keyup']) doc.addEventListener(type, soon, { capture: true, signal: ctx.signal });
        ctx.watch({ delay: WATCH_MS, characterData: true, attributes: ['class'], onChange: render });
        render();
      },
      stop() {
        unsubscribe?.();
        unsubscribe = null;
        clearTimeout(timer);
        display.remove();
      },
    };
  }

  const api = { HINT, IMPORT_FEES, moneyOf, localPrice, standOf, shippingFor, orderOf, importFeeFor, importFeeOf, labelOf, hintOf, quantityFromDocument, createTracker, createDisplay, displayFeature };
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else if (root.location && (ITEM_PATH.test(root.location.pathname) || KOMBI_PATH.test(root.location.pathname))) {
    // In Firefox ist event.source das Fenster, nicht das globale Objekt der isolierten Welt.
    const tracker = createTracker({ window: root.window || root, document: root.document, kombi: KOMBI_PATH.test(root.location.pathname) });
    root.NOCHBILLIGER_PRICE_TOTAL = Object.freeze({ quantityFromDocument, get order() { return tracker.order; } });
    root.NOCHBILLIGER_FEATURE.register('priceTotal', displayFeature({ document: root.document, tracker }));
  }
})(globalThis);
