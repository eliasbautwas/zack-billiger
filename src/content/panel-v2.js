// Panel des Preisvergleichs: zwei Reihen aus der Antwort von POST /v2/compare
// („Dasselbe Produkt“ und „Ähnliche Produkte“, je bis zu drei Kacheln nebeneinander, alle sechs
// ohne Rollen sichtbar). Je Kachel nur Bild, Preis, Ersparnis, Preis je Einheit und Titel.
// Gestaltung und Texte: Designvorgaben von Zack billiger, „Preisvergleich“.
//
// Reine Darstellung: keine Suchlogik, kein Netz, kein chrome.* — alles kommt über
// createPanel({ host, document }) und render(runView) herein, hinaus gehen nur onOpen,
// onClose, onConsent und onExplain. Reihenfolge und Rechnung kommen fertig vom Suchdienst; das Panel sortiert nicht
// und rechnet nur die Zahl der Packungen für die Anzeige zurück.
//
// runView: { phase: "start" | "understanding" | "collecting" | "judging" | "reading" | "done" |
// "failed" | "consent", answer: COMPARE_RESPONSE | null, reading?: true (Nachlesen läuft),
// readFailed?: "blocked" | "error" | "rate_limit", failure?: Schlüssel von TEXTS.failures, quantity?: eigene
// Stückzahl }. reading und readFailed zeigt das Panel nicht als Text (beim Nachlesen läuft nur
// der Balken), außer rate_limit: dann steht der Hinweis unter den vorläufigen Treffern (ohne Treffer nicht). "consent": Teilen ist aus — statt eines Laufs die Bitte, Teilen einzuschalten
// (onConsent, nur nach echtem Klick) oder die Erklärung zu öffnen (onExplain).
//
// Das Panel sendet nie Formulare der Seite, bestellt nichts und ändert keine Preise der Seite.
// Links auf Angebote öffnen einen neuen Tab. Der Suchdienst liefert sie fertig (meist als
// Affiliate-Link); das Panel übernimmt nur https-Links zu AliExpress, sonst die Artikeladresse.
//
// Klassisches Skript (Seitenkontext lädt keine Module). Braucht vorher
// src/shared/theme.js (NOCHBILLIGER_THEME). Legt NOCHBILLIGER_PANEL_V2
// global ab; Node-Tests holen es per require.

(function (root) {
  // Alle Klartexte (deutsch). {name} wird ersetzt.
  const TEXTS = Object.freeze({
    panelLabel: 'Zack billiger Preisvergleich',
    button: 'Zack billiger?',
    buttonTip: 'Preis vergleichen',
    buttonBusy: 'Zack, zack …',
    buttonFound: '{n} billiger',
    buttonNone: 'Schon der beste Preis',
    close: 'Schließen',
    // Bezug, wenn der Vergleich aus „Billiger finden“ einer Kombi-Seite startet.
    reference: 'Kombi-Knaller {price}',
    referenceDuty: 'ohne Zoll',
    lists: Object.freeze({ same: 'Dasselbe Produkt', alternative: 'Ähnliche Produkte' }),
    // Nach der Suche (ohne Lesefehler) nur Ähnliches gefunden: die erste Reihe bleibt mit diesem Satz stehen, damit
    // Ähnliches nicht wie ein falscher Treffer für dasselbe Produkt aussieht.
    sameNone: 'Nirgends billiger gefunden.',
    waiting: 'Gleich wird’s <b>billiger</b>',
    // Mitte des Panels nach jeder brauchbaren Antwort ohne Treffer, auch mit Lücke: Nutzer wollen
    // ein Ergebnis, keine Technik. Was wirklich scheitert, kommt als Fehler (failures).
    none: Object.freeze({ title: 'Du hast schon den besten Preis.', sub: null }),
    failureTitle: 'Das hat nicht geklappt',
    failures: Object.freeze({
      default: 'Gerade nicht verfügbar – später noch mal versuchen.',
      budget: 'Tagesbudget erreicht – bitte morgen erneut suchen.',
      rate_limit: 'Zu viele Vergleiche – bitte kurz warten.',
      timeout: 'Hat zu lange gedauert – noch mal versuchen.',
      no_profile: 'Artikeldaten nicht lesbar – Seite neu laden.',
      no_context: 'Land oder Währung nicht lesbar – Seite neu laden.',
      own_missing: 'Artikel nicht gefunden – Seite neu laden.',
      blocked: 'AliExpress verlangt eine Sicherheitsprüfung.',
    }),
    price: Object.freeze({
      upTo: 'bis {amount}',
      per: '/ {unit}',
      // Nur im Tooltip der Kachel (Rechnung zum Nachlesen).
      shipping: '{amount} Versand',
      shippingSpan: 'Versand {low} bis {high}',
      free: 'Versand frei',
    }),
    units: Object.freeze({ piece: 'Stück', m: 'm', g: 'g', ml: 'ml' }),
    affiliate: 'Enthält Affiliate-Links',
    // Teilen aus: der Vergleich braucht die Zustimmung (Willkommensseite erklärt mehr).
    consent: Object.freeze({
      title: 'Preisvergleich braucht Teilen',
      sub: 'Geteilt werden Angebote, die du ansiehst, dieser Artikel mit den Treffern, die der Vergleich dafür in deinem Browser bei AliExpress abruft, und deine Kombi-Suchen. Nie Konto, Bestellungen oder Warenkorb.',
      enable: 'Teilen einschalten',
      explain: 'Was wird geteilt?',
    }),
  });

  const LIST_KEYS = Object.freeze(['same', 'alternative']);
  const SHOWN = 3; // Einträge je Liste
  const RUNNING = Object.freeze(['start', 'understanding', 'collecting', 'judging', 'reading']);
  const PHASE_PROGRESS = Object.freeze({ start: 0.06, understanding: 0.15, collecting: 0.35, judging: 0.65, reading: 0.85 });

  const isNum = (x) => typeof x === 'number' && Number.isFinite(x);
  const isObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);

  function fill(template, vars = {}) {
    return String(template ?? '').replace(/\{(\w+)\}/g, (match, key) => (key in vars && vars[key] != null ? String(vars[key]) : match));
  }

  function mergeTexts(base, extra) {
    if (!extra || typeof extra !== 'object') return base;
    const out = { ...base };
    for (const [key, value] of Object.entries(extra)) {
      out[key] = value && typeof value === 'object' && base[key] && typeof base[key] === 'object'
        ? mergeTexts(base[key], value) : value;
    }
    return out;
  }

  /** Nachkommastellen für Preise je Einheit unter 0,10 €: drei geltende Ziffern, sonst 2. */
  function unitDigits(value) {
    return isNum(value) && value > 0 && value < 0.1 ? Math.min(6, Math.ceil(-Math.log10(value)) + 2) : 2;
  }

  function money(value, currency, digits = 2) {
    if (!isNum(value)) return '';
    if (typeof currency === 'string' && /^[A-Z]{3}$/.test(currency)) {
      try {
        return new Intl.NumberFormat('de-DE', { style: 'currency', currency, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
      } catch { /* unbekannte Währung: unten ohne Zeichen */ }
    }
    const number = new Intl.NumberFormat('de-DE', { minimumFractionDigits: digits, maximumFractionDigits: digits }).format(value);
    return currency ? `${number} ${currency}` : number;
  }

  const integer = (n) => new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 }).format(n);
  const percent = (n) => `${new Intl.NumberFormat('de-DE', { maximumFractionDigits: 0 }).format(n)} %`;

  /** Artikeladresse aus Produkt- und Variantennummer; ohne gültige Produktnummer kein Link. */
  function itemUrl(id, skuId) {
    if (!/^\d{6,20}$/.test(String(id ?? ''))) return null;
    const sku = /^\d{1,25}$/.test(String(skuId ?? '')) ? `?sku_id=${skuId}` : '';
    return `https://www.aliexpress.com/item/${id}.html${sku}`;
  }

  /**
   * Link eines Angebots: die Adresse aus der Antwort, wenn sie https zu AliExpress führt (auch
   * Unterdomänen wie s.click.aliexpress.com für Affiliate-Links); sonst die Artikeladresse.
   */
  function offerLink(offer) {
    const text = typeof offer.url === 'string' ? offer.url.trim() : '';
    try {
      const url = new URL(text);
      if (url.protocol === 'https:' && /(^|\.)aliexpress\.com$/i.test(url.hostname) && /^https:\/\/[^\s"<>]+$/.test(text)) return text;
    } catch { /* keine Adresse */ }
    return itemUrl(offer.id, offer.skuId);
  }

  /** Bildadresse nur von den Bildservern von AliExpress (sonst lüde das Panel fremde Bilder) oder aus einer Bildkennung. */
  function defaultImageUrl(image) {
    if (typeof image !== 'string') return null;
    if (/^https:\/\//i.test(image)) {
      try {
        return /(^|\.)(alicdn|aliexpress-media)\.com$/i.test(new URL(image).hostname) ? image : null;
      } catch {
        return null;
      }
    }
    return /^[A-Za-z0-9]{8,64}$/.test(image) ? `https://ae01.alicdn.com/kf/${image}.jpg_220x220.jpg` : null;
  }

  /** Packungsangabe („10 Stück“, „5 m“); eine einzelne Einheit sagt nichts und entfällt. */
  function packText(pack, texts) {
    if (!isObject(pack) || !isNum(pack.count)) return '';
    if (pack.count === 1 && pack.unit === 'piece') return '';
    return `${integer(pack.count)} ${texts.units[pack.unit] || pack.unit}`;
  }

  // Wechselt die Währung zwischen eigenem Preis und Angebot nie (eine Anfrage, eine Währung).
  // Groß steht, worauf sich die Ersparnis bezieht: die Bestellkosten mit Versand, bei nur je
  // Einheit billigeren Packungen der Preis je Einheit (dann klein darunter Packung und Kosten).
  function offerModel(offer, currency, ownPack, texts, imageUrl) {
    const m = (value, digits) => money(value, currency, digits);
    // Packungen zurückgerechnet: orderCost = (Preis + Versand) × Packungen (order-cost.js).
    const each = offer.price + offer.shipping;
    const packs = each > 0 ? Math.max(1, Math.round(offer.orderCost / each)) : 1;
    const span = isNum(offer.orderCostLow) && offer.orderCostLow < offer.orderCost - 0.005;
    const pack = packText(offer.pack, texts);
    const goods = `${packs > 1 ? `${packs} × ` : ''}${m(offer.price)}${pack ? ` (${pack})` : ''}`;
    let shipping;
    if (offer.shipping === 0) shipping = texts.price.free;
    else if (packs > 1) shipping = fill(texts.price.shippingSpan, { low: m(offer.shipping), high: m(offer.shipping * packs) });
    else shipping = fill(texts.price.shipping, { amount: m(offer.shipping) });
    const per = fill(texts.price.per, { unit: texts.units[ownPack?.unit] || texts.units.piece });
    const unit = isNum(offer.unitPrice) ? m(offer.unitPrice, unitDigits(offer.unitPrice)) : '';
    const cost = span ? fill(texts.price.upTo, { amount: m(offer.orderCost) }) : m(offer.orderCost);
    const perUnitOnly = offer.perUnitOnly === true && Boolean(unit);
    // Preis je Einheit nur, wenn er etwas anderes sagt als die Bestellkosten.
    const differs = isNum(offer.unitPrice) && Math.abs(offer.unitPrice - offer.orderCost) > 0.005;
    return {
      key: `${offer.id}:${offer.skuId}`,
      id: offer.id,
      title: offer.title,
      href: offerLink(offer),
      image: offer.image ? imageUrl(offer.image) : null,
      amount: perUnitOnly ? unit : cost,
      amountUnit: perUnitOnly ? per : '',
      sub: perUnitOnly ? [pack, cost].filter(Boolean).join(' · ') : differs ? `${unit} ${per}` : '',
      pct: offer.savingPct > 0 ? `−${percent(offer.savingPct)}` : '',
      tip: [offer.title, offer.variant || '', `${goods} + ${shipping}`].filter(Boolean).join('\n'),
      perUnitOnly,
    };
  }

  /**
   * Anzeigezustand aus runView (oben). Rückgabe { state, button: { label, badge, busy },
   * progress, stage, lists: [{ key, title, entries }], found }. state: "idle" | "waiting"
   * (erster Aufruf läuft) | "found" | "none" | "error" | "consent" (Teilen aus).
   * stage: Mitte des Panels ohne Treffer ({ title, sub, run, consent? }) oder null. Leere
   * Listen entfallen; nur „Dasselbe Produkt“ bleibt nach der Suche mit einem Satz (note) stehen,
   * wenn es allein Ähnliches gibt.
   */
  function viewModel(runView, view = {}) {
    const texts = view.texts || TEXTS;
    const imageUrl = typeof view.imageUrl === 'function' ? view.imageUrl : defaultImageUrl;
    const rv = isObject(runView) ? runView : {};
    const phase = typeof rv.phase === 'string' ? rv.phase : 'idle';
    const answer = isObject(rv.answer) ? rv.answer : null;
    const usable = answer && answer.live !== false ? answer : null;
    const running = RUNNING.includes(phase);
    const currency = rv.currency || null;
    const failure = phase === 'failed' ? (texts.failures[rv.failure] || texts.failures.default) : null;
    const ownPack = usable?.own?.pack || null;

    const lists = LIST_KEYS.map((key) => {
      const offers = usable && !failure && Array.isArray(usable[key]) ? usable[key].slice(0, SHOWN) : [];
      return { key, title: texts.lists[key], entries: offers.map((offer) => offerModel(offer, currency, ownPack, texts, imageUrl)), best: Math.max(0, ...offers.map((o) => o.savingPct).filter(isNum)) };
    });
    const found = lists.reduce((n, list) => n + list.entries.length, 0);
    const bestPct = Math.max(0, ...lists.map((list) => list.best));

    let state = 'idle';
    let label = texts.button;
    let badge = '';
    let stage = null;
    if (phase === 'consent') {
      return {
        state: 'consent',
        button: { label, badge, busy: false },
        progress: null,
        failure: null,
        stage: { title: texts.consent.title, sub: texts.consent.sub, run: false, consent: true },
        lists: lists.map(({ key, title }) => ({ key, title, entries: [] })),
        found: 0,
      };
    }
    if (failure) {
      state = 'error';
      stage = { title: texts.failureTitle, sub: failure, run: false };
    } else if (found) {
      state = 'found';
      label = fill(texts.buttonFound, { n: found });
      badge = bestPct > 0 ? `−${percent(bestPct)}` : '';
    } else if (running) {
      state = 'waiting';
      label = texts.buttonBusy;
      stage = { title: texts.waiting, sub: null, run: true };
    } else if (usable) {
      state = 'none';
      label = texts.buttonNone;
      stage = { ...texts.none, run: false };
    }

    return {
      state,
      button: { label, badge, busy: running },
      progress: running ? { phase: phase === 'reading' ? 'reading' : phase, ratio: PHASE_PROGRESS[phase] ?? 0.06 } : null,
      failure,
      notice: found && !running && rv.readFailed === 'rate_limit' ? texts.failures.rate_limit : null,
      stage,
      lists: lists.map(({ key, title, entries }) => ({ key, title, entries, note: key === 'same' && found && !entries.length && !running && !rv.readFailed ? texts.sameNone : '' })),
      found,
    };
  }

  // ---------------------------------------------------------------------------
  // DOM

  const EDGE = 20; // Abstand des Knopfs zur Ecke (Fenster oder Pop-up-Rahmen), wie in css()
  // Variablen und gemeinsame Bausteine (Knopf, Kopf, Wartebild) aus theme.js.
  // placement: 'fixed' (unten links am Fenster), 'inline' (Vorschau) oder 'popup' (wie 'fixed',
  // aber unten links am Rahmen des Produkt-Pop-ups einer Kombi-Seite; positionWrap setzt die Lage).
  // Das Bild schrumpft mit der Fensterhöhe (--thumb), damit beide Reihen ohne Rollen passen.
  function css(theme, placement) {
    const inline = placement === 'inline';
    const wrapCss = inline ? 'position: relative; display: inline-block; vertical-align: top; min-height: 60px;'
      : 'position: fixed; left: 20px; bottom: 20px; z-index: 2147483000;';
    const panelCss = inline ? 'position: relative; margin-bottom: 12px;'
      : 'position: absolute; left: 0; bottom: 60px;';
    return `
    :host { all: initial; }
    * { box-sizing: border-box; }
    ${theme.css('.wrap')}
    .wrap { ${wrapCss}
      font: 400 15px/1.4 var(--ca-font); color: rgb(var(--ca-fg)); -webkit-font-smoothing: antialiased; }
    [hidden] { display: none !important; }
    button { font: inherit; color: inherit; cursor: pointer; }
    button:focus-visible, a:focus-visible { outline: 2px solid rgb(var(--ca-focus)); outline-offset: 2px; }
    ${theme.BRAND_CSS}

    .panel { ${panelCss} --thumb: clamp(84px, calc(50vh - 236px), 172px); width: min(580px, calc(100vw - 40px)); max-height: calc(100vh - 100px); }
    .head.bare > .zmark, .head.bare h2 { opacity: 0; }
    .ref { flex: none; margin: 0; border-radius: var(--ca-r-pill); padding: 3px 10px; background: rgb(var(--ca-surface)); font-size: 12.5px; color: rgb(var(--ca-fg-muted)); white-space: nowrap; }
    .progress { flex: none; height: 3px; background: rgb(var(--ca-surface-2)); overflow: hidden; }
    .progress.off { visibility: hidden; }
    .bar { display: block; height: 100%; width: 0; border-radius: 0 3px 3px 0; background: rgb(var(--ca-accent)); transition: width .6s cubic-bezier(.2,.8,.2,1); }
    .body { overflow-y: auto; padding: 0 12px 12px; scrollbar-width: thin; scrollbar-color: rgb(var(--ca-scrollbar)) transparent; }
    .hint { color: rgb(var(--ca-fg-muted)); }

    .group-note { margin: 0 6px 6px; font-size: 13.5px; color: rgb(var(--ca-fg-muted)); }
    .group-head { margin: 8px 6px 4px; font-size: 14px; font-weight: 600; line-height: 1.4; color: rgb(var(--ca-fg)); }
    ul { list-style: none; margin: 0; padding: 0; display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 4px; }

    .offer { position: relative; min-width: 0; padding: 6px 6px 8px; border-radius: 16px; transition: background-color .15s; }
    .offer:hover, .offer:focus-within { background: rgb(var(--ca-surface)); }
    .thumb { position: relative; height: var(--thumb); border-radius: 12px; background: #fff; box-shadow: inset 0 0 0 1px rgb(var(--ca-edge)); overflow: hidden; }
    .thumb img { display: block; width: 100%; height: 100%; object-fit: contain; }
    .pct { position: absolute; left: 6px; top: 6px; border-radius: var(--ca-r-pill); padding: 3px 9px; font-size: 14px; font-weight: 700; line-height: 1.3; font-variant-numeric: tabular-nums; color: #fff; background: #188038; }
    .line { display: flex; align-items: baseline; gap: 5px; min-width: 0; margin-top: 7px; white-space: nowrap; }
    .amount { min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: 22px; font-weight: 700; line-height: 1.2; letter-spacing: -.01em; font-variant-numeric: tabular-nums; }
    .per { flex: none; font-size: 13.5px; color: rgb(var(--ca-fg-muted)); }
    .sub { font-size: 13.5px; color: rgb(var(--ca-fg-muted)); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-variant-numeric: tabular-nums; }
    .title { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 2; overflow: hidden; margin-top: 3px; font-size: 13px; line-height: 1.3; color: rgb(var(--ca-fg-muted)); text-decoration: none; overflow-wrap: anywhere; }
    a.title::after { content: ""; position: absolute; inset: 0; border-radius: 16px; }
    a.title:focus-visible { outline: none; }
    a.title:focus-visible::after { outline: 2px solid rgb(var(--ca-focus)); outline-offset: -2px; }
    .offer:hover a.title { color: rgb(var(--ca-fg)); }

    .consent { display: flex; flex-direction: column; align-items: center; gap: 10px; max-width: 420px; margin-top: 12px; }
    .consent-on { height: 40px; padding: 0 20px; border: 0; border-radius: var(--ca-r-pill); background: rgb(var(--ca-accent)); color: rgb(var(--ca-on-accent)); font-weight: 600; transition: background-color .15s; }
    .consent-on:hover { background: rgb(var(--ca-accent-hover)); }
    .consent-on:disabled { opacity: .6; cursor: default; }
    .consent-why { padding: 4px 8px; border: 0; background: none; color: rgb(var(--ca-fg-muted)); font-size: 13.5px; text-decoration: underline; text-underline-offset: 2px; }
    .consent-why:hover { color: rgb(var(--ca-fg)); }
    .zload-sub.consent-text { max-width: 420px; }

    .affiliate { margin: 0; padding: 6px 6px 0; font-size: 11.5px; color: rgb(var(--ca-fg-subtle)); text-align: right; }
    @media (prefers-reduced-motion: reduce) { .bar, .offer { transition: none; } }
  `;
  }

  /**
   * Panel anlegen. options: { host (Element, bekommt das Shadow DOM), document,
   * texts? (überschreibt TEXTS teilweise), imageUrl?(Bild) → Adresse | null,
   * startOpen?, inline? (Vorschau: nicht fest am Rand), placement? ("popup": unten links am
   * Rahmen des Produkt-Pop-ups einer Kombi-Seite) }.
   */
  function createPanel(options) {
    const { host } = options || {};
    const doc = (options && options.document) || (host && host.ownerDocument);
    if (!host || !doc) throw new Error('createPanel braucht host und document');
    const theme = root.NOCHBILLIGER_THEME;
    if (!theme) throw new Error('theme.js muss vor panel-v2.js geladen sein');
    if (typeof theme.ensureFonts === 'function') theme.ensureFonts(doc);
    const texts = mergeTexts(TEXTS, options.texts);
    const imageUrl = typeof options.imageUrl === 'function' ? options.imageUrl : defaultImageUrl;
    const placement = options.placement === 'popup' ? 'popup' : options.inline ? 'inline' : 'fixed';
    const win = doc.defaultView || root;

    const handlers = { open: [], close: [], consent: [], explain: [] };
    const emit = (name) => { for (const fn of handlers[name]) { try { fn(); } catch (err) { setTimeout(() => { throw err; }); } } };
    const on = (name) => (fn) => {
      if (typeof fn !== 'function') return () => {};
      handlers[name].push(fn);
      return () => { handlers[name] = handlers[name].filter((f) => f !== fn); };
    };
    let destroyed = false;

    function el(tag, attrs = {}, ...children) {
      const node = doc.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) {
        if (value == null) continue;
        if (key === 'class') node.className = value;
        else if (key === 'text') node.textContent = value;
        else if (key === 'html') node.innerHTML = value;
        else if (key.startsWith('on')) node.addEventListener(key.slice(2), value);
        else node.setAttribute(key, value);
      }
      for (const child of children) if (child != null) node.append(child);
      return node;
    }
    const setText = (node, text) => { const value = String(text ?? ''); if (node.textContent !== value) node.textContent = value; };
    const setHidden = (node, flag) => { if (node.hidden !== !!flag) node.hidden = !!flag; };
    const setAttr = (node, name, value) => {
      if (value == null || value === false) { if (node.getAttribute(name) != null) node.removeAttribute(name); }
      else if (node.getAttribute(name) !== String(value)) node.setAttribute(name, String(value));
    };
    const setClass = (node, name, flag) => { if (node.classList.contains(name) !== !!flag) node.classList.toggle(name, !!flag); };
    const showText = (node, text) => { setText(node, text || ''); setHidden(node, !text); };

    // ---- Gerüst
    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const bar = el('i', { class: 'bar' });
    const progress = el('div', { class: 'progress off' }, bar);
    const reference = el('p', { class: 'ref' });
    const heading = el('h2', { tabindex: '-1', html: theme.WORDMARK });
    const closeButton = el('button', { class: 'close zclose', type: 'button', 'aria-label': texts.close, onclick: () => setOpen(false, true) }, el('span', { html: theme.CLOSE_ICON }));
    // Mitte ohne Treffer: Zeichen (beim Warten fällt der Pfeil), Zeile, darunter Wartespruch oder Unterzeile.
    const stageTitle = el('p', { class: 'zload-title' });
    const failure = el('p', { class: 'zload-sub hint error', role: 'alert' });
    const stageSub = el('p', { class: 'zload-sub hint' });
    const tick = el('p', { class: 'zload-sub tick', 'aria-hidden': 'true' });
    const ticker = theme.ticker(tick);
    const stageBar = el('i');
    const stageProgress = el('div', { class: 'zbar' }, stageBar);
    // Teilen aus: Bitte um Zustimmung. Nur echte Klicks zählen — die Seite erreicht das offene
    // Shadow DOM und könnte sonst Teilen per Skript einschalten.
    const consentOn = el('button', { class: 'consent-on', type: 'button', text: texts.consent.enable,
      onclick: (event) => { if (event.isTrusted !== false && !consentOn.disabled) { consentOn.disabled = true; emit('consent'); } } });
    const consentWhy = el('button', { class: 'consent-why', type: 'button', text: texts.consent.explain,
      onclick: (event) => { if (event.isTrusted !== false) emit('explain'); } });
    const consentBox = el('div', { class: 'consent' }, consentOn, consentWhy);
    const stage = el('div', { class: 'zload', role: 'status' }, el('div', { class: 'zload-mark', html: theme.LOGO }), stageTitle, failure, stageSub, tick, stageProgress, consentBox);
    const listsBox = el('div', { class: 'results' });
    const affiliateNote = el('p', { class: 'affiliate', text: texts.affiliate });
    const notice = el('p', { class: 'zload-sub hint notice', role: 'status' });

    const headBox = el('div', { class: 'head zhead', html: theme.LOGO });
    headBox.append(heading, reference, closeButton);
    const panel = el('section', { class: 'panel zcard', 'aria-label': texts.panelLabel, 'data-state': 'idle' },
      headBox, progress, el('div', { class: 'body' }, stage, listsBox, notice, affiliateNote));
    const toggleLabel = el('span', { class: 'label' });
    const toggleBadge = el('span', { class: 'zbadge' });
    const toggle = el('button', { class: 'toggle zpill', type: 'button', title: texts.buttonTip, 'aria-expanded': 'false', onclick: () => setOpen(panel.hidden, true) },
      el('span', { class: 'zchip', html: theme.LOGO }), toggleLabel, toggleBadge);
    let labelText = null; // zuletzt geschriebene Beschriftung (der Schriftzug steht als Markup da)
    const setLabel = (text) => {
      if (text === labelText) return;
      labelText = text;
      if (text === texts.button && text === TEXTS.button) toggleLabel.innerHTML = `${theme.WORDMARK}?`;
      else toggleLabel.textContent = text;
    };
    setLabel(texts.button);
    const wrap = el('div', { class: 'wrap' }, panel, toggle);
    shadow.append(el('style', { text: css(theme, placement) }), wrap);
    const onKey = (event) => { if (event.key === 'Escape' && !panel.hidden) setOpen(false, true); };
    shadow.addEventListener('keydown', onKey);
    panel.hidden = !options.startOpen;
    toggle.setAttribute('aria-expanded', String(!!options.startOpen));
    for (const node of [reference, failure, stageSub, tick, stageProgress, stage, toggleBadge, affiliateNote, notice, consentBox]) node.hidden = true;

    // ---- Listen (bleiben bestehen; nur Inhalt und Sichtbarkeit ändern sich)
    const listNodes = new Map();
    for (const key of LIST_KEYS) {
      const list = el('ul');
      const box = el('section', { class: `group ${key}`, 'aria-label': texts.lists[key] },
        el('h3', { class: 'group-head', text: texts.lists[key] }), list);
      const note = el('p', { class: 'group-note' });
      note.hidden = true;
      box.append(note);
      box.hidden = true;
      listsBox.append(box);
      listNodes.set(key, { box, list, note });
    }

    // ---- Einträge: ein Knoten je Angebot und Variante über alle render()-Aufrufe (die zweite
    // Antwort nach dem Nachlesen ordnet neu, ohne dass schon Gezeigtes flackert).
    const rows = new Map();

    function buildRow(key, id) {
      const img = el('img', { alt: '', decoding: 'async' });
      img.addEventListener('error', () => { img.hidden = true; });
      img.addEventListener('load', () => { img.hidden = false; });
      const link = el('a', { class: 'title', target: '_blank', rel: 'noopener noreferrer' });
      const amount = el('span', { class: 'amount' });
      const per = el('span', { class: 'per' });
      const pct = el('span', { class: 'pct' });
      const sub = el('div', { class: 'sub' });
      const li = el('li', { class: 'offer', 'data-id': id, 'data-key': key },
        el('div', { class: 'thumb' }, img, pct), el('div', { class: 'line' }, amount, per), sub, link);
      return { li, img, link, amount, per, pct, sub };
    }

    function updateRow(row, m) {
      if (m.image) {
        if (row.img.getAttribute('src') !== m.image) { row.img.hidden = false; row.img.setAttribute('src', m.image); }
      } else {
        setAttr(row.img, 'src', null);
        setHidden(row.img, true);
      }
      setAttr(row.link, 'href', m.href);
      setAttr(row.li, 'title', m.tip);
      setText(row.link, m.title);
      setText(row.amount, m.amount);
      showText(row.per, m.amountUnit);
      showText(row.pct, m.pct);
      showText(row.sub, m.sub);
    }

    /** Liste auf die gewünschte Reihenfolge bringen: Entfernte raus, Neue an ihre Stelle, Vorhandene bleiben stehen. */
    function syncList(list, models) {
      const wanted = models.map((m) => {
        let row = rows.get(m.key);
        if (!row) { row = buildRow(m.key, m.id); rows.set(m.key, row); }
        updateRow(row, m);
        return row.li;
      });
      const keep = new Set(wanted);
      for (const child of [...list.children]) if (!keep.has(child)) child.remove();
      wanted.forEach((li, i) => {
        const at = list.children[i];
        if (at !== li) list.insertBefore(li, at || null);
      });
    }

    // Sichtfläche ohne Scrollleisten: daran misst fixed, und die Abdunklung spart die Leiste aus.
    const viewWidth = () => doc.documentElement.clientWidth || win.innerWidth || 0;
    const viewHeight = () => doc.documentElement.clientHeight || win.innerHeight || 0;

    /**
     * Rahmen des Pop-ups: der größte Vorfahre des Knopfs, der das Fenster nicht ganz deckt
     * (die Abdunklung schon). Das Pop-up rollt in sich, der Rahmen bleibt stehen.
     */
    function frameRect() {
      const vw = viewWidth();
      const vh = viewHeight();
      let box = null;
      for (let node = host.parentElement; node && node !== doc.body && node !== doc.documentElement; node = node.parentElement) {
        const r = node.getBoundingClientRect();
        if (r.width >= vw - 1 && r.height >= vh - 1) break;
        if (r.width > 0 && r.height > 0) box = r;
      }
      return box;
    }

    /** Pop-up: Knopf unten links am Rahmen, mit dem Abstand wie unten links am Fenster. */
    function positionWrap() {
      if (placement !== 'popup' || destroyed) return;
      const box = frameRect();
      if (!box) return;
      const vh = viewHeight();
      const left = Math.max(0, box.left) + EDGE;
      const bottom = Math.min(vh, box.bottom) - EDGE;
      wrap.style.left = `${Math.round(left)}px`;
      wrap.style.bottom = `${Math.round(vh - bottom)}px`;
      // Mit transform an einem Vorfahren bezieht sich fixed auf ihn: Abweichung nachmessen.
      const got = wrap.getBoundingClientRect();
      if (Math.abs(left - got.left) > 0.5) wrap.style.left = `${Math.round(2 * left - got.left)}px`;
      if (Math.abs(bottom - got.bottom) > 0.5) wrap.style.bottom = `${Math.round(vh - 2 * bottom + got.bottom)}px`;
    }
    let positionFrame = null;
    const schedulePosition = () => {
      if (positionFrame !== null || placement !== 'popup') return;
      positionFrame = setTimeout(() => { positionFrame = null; positionWrap(); }, 50);
    };
    let frameObserver = null;
    if (placement === 'popup') {
      win.addEventListener?.('resize', schedulePosition);
      // Das Pop-up rollt in sich: Ereignis im Einfangen, es steigt nicht auf.
      win.addEventListener?.('scroll', schedulePosition, true);
      // Das Pop-up wächst beim Laden und blendet sich ein.
      if (typeof win.ResizeObserver === 'function' && host.parentElement) {
        frameObserver = new win.ResizeObserver(schedulePosition);
        frameObserver.observe(host.parentElement);
      }
      positionWrap();
      setTimeout(schedulePosition, 300);
    }

    function setOpen(open, byUser) {
      if (destroyed || panel.hidden === !open) return;
      panel.hidden = !open;
      if (open) positionWrap();
      toggle.setAttribute('aria-expanded', String(open));
      if (open) heading.focus(); else toggle.focus();
      if (byUser) emit(open ? 'open' : 'close');
    }

    function render(runView) {
      if (destroyed) return;
      const view = viewModel(runView, { texts, imageUrl });
      setAttr(panel, 'data-state', view.progress ? 'searching' : view.failure ? 'error' : runView?.phase === 'done' ? 'done' : 'idle');
      setClass(toggle, 'busy', view.button.busy);
      setLabel(view.button.label);
      showText(toggleBadge, view.button.badge);
      const width = view.progress ? `${Math.round(view.progress.ratio * 100)}%` : '0%';
      // Mit Treffern läuft beim Nachlesen nur der schmale Balken unter dem Kopf.
      setClass(progress, 'off', !view.progress || !!view.stage);
      bar.style.width = width;
      stageBar.style.width = width;

      const run = !!view.stage?.run;
      setHidden(stage, !view.stage);
      setClass(stage, 'run', run);
      setClass(headBox, 'bare', !!view.stage); // die Marke steht dann schon in der Mitte
      if (view.stage && stageTitle.innerHTML !== view.stage.title) stageTitle.innerHTML = view.stage.title;
      ticker.set(run && view.progress ? view.progress.phase : null);
      setHidden(tick, !run);
      setHidden(stageProgress, !run);
      showText(failure, view.failure);
      showText(notice, view.notice);
      showText(stageSub, !run && !view.failure ? view.stage?.sub : '');
      const asking = !!view.stage?.consent;
      setClass(stageSub, 'consent-text', asking);
      setHidden(consentBox, !asking);
      consentOn.disabled = false; // gesperrt nur bis zur Antwort auf den Klick

      const present = new Set();
      for (const list of view.lists) {
        const nodes = listNodes.get(list.key);
        setHidden(nodes.box, !list.entries.length && !list.note);
        showText(nodes.note, list.note);
        syncList(nodes.list, list.entries);
        list.entries.forEach((m) => present.add(m.key));
      }
      for (const key of [...rows.keys()]) if (!present.has(key)) rows.delete(key);
      setHidden(affiliateNote, !view.lists.some((list) => list.entries.some((entry) => entry.href)));
    }

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (placement === 'popup') {
        win.removeEventListener?.('resize', schedulePosition);
        win.removeEventListener?.('scroll', schedulePosition, true);
        frameObserver?.disconnect();
        clearTimeout(positionFrame);
      }
      ticker.set(null);
      shadow.removeEventListener('keydown', onKey);
      shadow.replaceChildren();
      rows.clear();
      for (const name of Object.keys(handlers)) handlers[name] = [];
    }

    /** Bezugszeile { price, currency, dutyIncluded } oder null; bleibt über Läufe stehen. */
    function setReference(ref) {
      const text = ref && isNum(ref.price) ? [fill(texts.reference, { price: money(ref.price, ref.currency) }), ref.dutyIncluded ? texts.referenceDuty : ''].filter(Boolean).join(' · ') : '';
      showText(reference, text);
    }

    return {
      render,
      setReference,
      // Öffnen wie per Klick auf den Knopf (Autostart nach „Billiger finden“).
      open: () => setOpen(true, true),
      onOpen: on('open'),
      onClose: on('close'),
      // Teilen aus: „Teilen einschalten“ (echter Klick) bzw. „Was wird geteilt?“.
      onConsent: on('consent'),
      onExplain: on('explain'),
      destroy,
    };
  }

  const api = Object.freeze({ TEXTS, createPanel, viewModel, defaultImageUrl, fill });
  root.NOCHBILLIGER_PANEL_V2 = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
