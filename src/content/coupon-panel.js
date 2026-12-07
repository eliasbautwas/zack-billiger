// Gutschein-Codes im Warenkorb und auf der Bezahlseite. AliExpress sammelt die
// Codes einer Aktion auf einer Code-Seite, getrennt nach Ländern ("Codes for
// Germany: DELD02 … DELD60"). Dieses Skript holt die Codes dieser Seite über die
// Brücke im Seitenkontext (src/page/coupon-codes-bridge.js, Abschnitt für
// Abschnitt wie die Code-Seite selbst), merkt sie je Markt (Lieferland und Währung
// aus dem Cookie aep_usuc_f) und zeigt in einem zugeklappten Kästchen die Codes
// des Lieferlands — hervorgehoben den mit dem höchsten Rabatt, dessen
// Mindestbestellwert der Bestellwert der Seite erreicht. Regeln zu Ablauf,
// Höchstalter und Fehlerpause: src/shared/coupon-codes.js.
// Offene Seiten bleiben aktuell: Land und Bestellwert werden laufend gelesen,
// Codes aus anderen Tabs kommen über chrome.storage. Holen darf immer nur ein
// sichtbarer Tab (Sperre im Dienst, MESSAGES.COUPON_FETCH_LOCK).
// Nur anzeigen und kopieren: Das Skript trägt nichts in die Seite ein, klickt
// nichts und ändert keinen Preis. Das Kästchen liegt in einem eigenen Shadow
// DOM. Schalter im Popup: „Gutschein-Codes“ (SETTINGS.couponCodes); Funktion couponCodes
// am Rahmen feature.js. Die Adresse der Code-Seite kann der Dienst ersetzen (rules.couponPage).
// Gestaltung: Designvorgaben von Zack billiger.

(function () {
  const { MESSAGES, COUPON_BRIDGE } = globalThis.NOCHBILLIGER_SHARED;
  // Abhängigkeiten liest start (feature.js prüft needs).
  let coupons, THEME, ctx;
  // Eigene Oberfläche (page-watch.js, OWN_UI): Pop-up-Blocker, AliExpress aufräumen
  // und Ausblenden lassen das Kästchen in Ruhe, Änderungen darin zählen nicht.
  const { language, locale, message: t, html } = globalThis.NOCHBILLIGER_I18N;
  const HOST_ID = 'nochbilliger-coupon-codes';
  const MAX_SECTIONS = 12; // Abschnitte der Code-Seite (zuletzt 6)
  const SECTION_GAP_MS = 400;
  const BRIDGE_TIMEOUT_MS = 9000; // die Brücke antwortet nach 7,5 s selbst
  const CHALLENGE = /RGV587|FAIL_SYS_USER_VALIDATE|punish|captcha/i;
  const VIEW_CHECK_MS = 800; // nach Änderungen der Seite gebündelt neu lesen
  const REGION_CHECK_MS = 5000; // das Lieferland steht nur im Cookie: so oft nachsehen

  const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });
  const codePage = () => ctx?.rules.couponPage || coupons.CODE_PAGE_DEFAULT;

  // Laufender Start: { cache, lockedUntil, open, lastView, timer, interval, loading }; null = aus.
  // Jede verspätete Antwort prüft, ob ihr Start noch gilt.
  let session = null;

  // ------------------------------------------------------------ Codes holen

  let bridgeSeq = 0;
  function askBridge(request) {
    const id = `c${Date.now()}-${++bridgeSeq}`;
    return new Promise((resolve) => {
      const done = (answer) => {
        window.removeEventListener('message', onMessage);
        clearTimeout(timer);
        resolve(answer);
      };
      const onMessage = (event) => {
        if (event.source === window && event.data?.type === COUPON_BRIDGE.ANSWER && event.data.id === id) done(event.data);
      };
      const timer = setTimeout(() => done({ ok: false, error: 'no-bridge' }), BRIDGE_TIMEOUT_MS);
      window.addEventListener('message', onMessage);
      window.postMessage({ type: COUPON_BRIDGE.REQUEST, id, ...request }, location.origin);
    });
  }

  // Alle Abschnitte der Code-Seite, bis keiner mehr Neues bringt. complete = false bei
  // Fehler, Sicherheitsabfrage oder wenn der Start nicht mehr gilt.
  async function fetchGroups(s, url, market) {
    const [region, currency] = market.split('|');
    const seen = new Set();
    const groups = [];
    for (let sequence = 1; sequence <= MAX_SECTIONS; sequence++) {
      if (sequence > 1) await sleep(SECTION_GAP_MS);
      if (s !== session) return { groups, complete: false };
      const answer = await askBridge({ url, sequence, excludes: [...seen].sort().join(';'), region, currency });
      const ret = (answer.ret || []).join(' ');
      if (!answer.ok || CHALLENGE.test(ret) || !/SUCCESS/.test(ret)) return { groups, complete: false };
      const fresh = Object.fromEntries(Object.entries(answer.data || {}).filter(([id]) => !seen.has(id)));
      if (!Object.keys(fresh).length) break;
      const parsed = coupons.parseCampaignData(fresh);
      parsed.ids.forEach((id) => seen.add(id));
      groups.push(...parsed.groups);
    }
    return { groups, complete: true };
  }

  async function ask(type) {
    try { return await chrome.runtime.sendMessage({ type }); } catch { return null; }
  }

  const readCache = async () => (await chrome.storage.local.get('couponCodesCache')).couponCodesCache || null;

  // Holen mit Sperre: erneut lesen (ein anderer Tab kann gerade fertig geworden sein),
  // dann abrufen und das Ergebnis für alle Tabs speichern. Keine Codes gilt als Fehler.
  async function fetchIntoCache(s, url, market) {
    let cache = await readCache();
    const now = Date.now();
    if (s !== session || now < coupons.cacheDueAt(cache, url, market)) return cache;
    const { groups, complete } = await fetchGroups(s, url, market);
    if (s !== session) return cache;
    const same = cache?.url === url && cache.market === market;
    cache = complete && groups.some((g) => g.codes.length)
      ? { url, market, fetchedAt: now, groups }
      : { ...(same ? cache : { url, market, groups: [] }), failedAt: now, failures: (same ? cache.failures || 0 : 0) + 1 };
    await chrome.storage.local.set({ couponCodesCache: cache });
    return cache;
  }

  // Gemerkte Codes lesen; sind sie fällig, holt sie nur ein sichtbarer Tab mit Sperre.
  // Die anderen erfahren das Ergebnis über chrome.storage.onChanged oder versuchen
  // es, wenn die Sperre abläuft (lockedUntil).
  async function refresh(s) {
    if (s.loading) return;
    s.loading = true;
    try {
      const url = codePage();
      const market = currentMarket();
      s.cache = await readCache();
      s.lockedUntil = 0;
      if (s === session && market && !document.hidden && Date.now() >= coupons.cacheDueAt(s.cache, url, market)) {
        const lock = await ask(MESSAGES.COUPON_FETCH_LOCK);
        if (!lock?.granted) s.lockedUntil = lock?.until || 0;
        else {
          try { s.cache = await fetchIntoCache(s, url, market); } finally { ask(MESSAGES.COUPON_FETCH_DONE); }
        }
      }
    } catch { /* Erweiterung neu geladen oder Speicher nicht erreichbar: alter Stand bleibt */ } finally {
      s.loading = false;
    }
    if (s !== session) return;
    render();
    schedule();
  }

  // Ein Zeitgeber für den nächsten fälligen Blick (coupons.nextCheckAt).
  function schedule() {
    const s = session;
    clearTimeout(s.timer);
    const at = coupons.nextCheckAt(s.cache, codePage(), currentMarket(), s.lockedUntil);
    s.timer = at ? setTimeout(() => { if (s === session) refresh(s); }, Math.min(Math.max(at - Date.now(), 1000), 2 ** 31 - 1)) : null;
  }

  // ------------------------------------------------------------ Anzeige

  // "DE|EUR" aus dem Cookie; ohne Land oder Währung "" (nicht raten, nichts zeigen).
  function currentMarket() {
    const match = document.cookie.match(/(?:^|;\s*)aep_usuc_f=([^;]*)/);
    if (!match) return '';
    const params = new URLSearchParams(decodeURIComponent(match[1]));
    const region = (params.get('region') || '').toUpperCase();
    const currency = (params.get('c_tp') || '').toUpperCase();
    return /^[A-Z]{2}$/.test(region) && /^[A-Z]{3}$/.test(currency) ? `${region}|${currency}` : '';
  }

  const money = (m, fallback) => {
    if (!m) return fallback;
    const fraction = Number.isInteger(m.value) ? 0 : 2;
    try {
      return new Intl.NumberFormat(locale, { style: 'currency', currency: m.currency, minimumFractionDigits: fraction, maximumFractionDigits: fraction }).format(m.value);
    } catch {
      return fallback || `${m.value} ${m.currency}`;
    }
  };
  const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

  // Variablen und gemeinsame Bausteine (Knopf, Kopf, Kästchen) aus theme.js.
  const css = () => `
    :host { all: initial; }
    * { box-sizing: border-box; }
    ${THEME.css('.wrap')}
    .wrap {
      position: fixed; left: 20px; bottom: 20px; z-index: 2147483000;
      font: 400 15px/1.4 var(--ca-font); color: rgb(var(--ca-fg)); -webkit-font-smoothing: antialiased;
    }
    button { font: inherit; color: inherit; cursor: pointer; }
    button:focus-visible, a:focus-visible { outline: 2px solid rgb(var(--ca-focus)); outline-offset: 2px; }
    ${THEME.BRAND_CSS}
    .card { width: min(300px, calc(100vw - 40px)); max-height: calc(100vh - 40px); }
    .body { overflow-y: auto; padding: 0 12px 12px; scrollbar-width: thin; scrollbar-color: rgb(var(--ca-scrollbar)) transparent; }
    .code { font: 700 15px/1.2 var(--ca-font-mono); letter-spacing: .03em; }
    .act { flex: none; border-radius: var(--ca-r-pill); padding: 7px 14px; font-size: 13.5px; font-weight: 600; line-height: 1.2; white-space: nowrap; transition: background-color .15s, color .15s; }

    .hero { display: flex; align-items: center; gap: 12px; width: 100%; border: 0; border-radius: 16px; padding: 14px 14px 14px 16px; background: rgb(var(--ca-ok-soft)); text-align: left; transition: transform .15s; }
    .hero:active { transform: scale(.98); }
    .hero .what { flex: 1; min-width: 0; }
    .hero .save { display: block; font-size: 22px; font-weight: 700; line-height: 1.2; letter-spacing: -.01em; color: rgb(var(--ca-ok)); }
    .hero .code { display: block; margin-top: 3px; font-size: 16px; }
    .hero .act { background: rgb(var(--ca-accent)); color: rgb(var(--ca-on-accent)); }
    .hero:hover .act { background: rgb(var(--ca-accent-hover)); }
    .next { margin: 8px 6px 0; font-size: 13.5px; color: rgb(var(--ca-fg-muted)); }
    .next.lead { margin: 0; border-radius: 16px; padding: 14px 16px; background: rgb(var(--ca-surface)); font-size: 16px; font-weight: 500; color: rgb(var(--ca-fg)); }
    .copied .act, .copied:hover .act { background: rgb(var(--ca-ok)); color: rgb(var(--ca-bg)); }

    .foot { margin: 8px 0 0; text-align: center; }
    .foot a { display: inline-block; border-radius: var(--ca-r-pill); padding: 5px 12px; font-size: 12.5px; color: rgb(var(--ca-fg-muted)); text-decoration: none; transition: background-color .15s, color .15s; }
    .foot a:hover { background: rgb(var(--ca-surface)); color: rgb(var(--ca-fg)); }
    .sr { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); }
    @media (prefers-reduced-motion: reduce) { .hero, .act, .foot a { transition: none; } }
  `;

  let ui = null;

  function mount() {
    if (ui) return ui;
    THEME.ensureFonts(document);
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-zack-billiger', 'coupon-codes');
    host.setAttribute('lang', language);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${css()}</style><div class="wrap" role="region" aria-label="${html('couponCodes')}"></div><p class="sr" aria-live="polite"></p>`;
    document.body.appendChild(host);
    ui = { host, wrap: shadow.querySelector('.wrap'), live: shadow.querySelector('.sr') };
    ui.wrap.addEventListener('click', onClick);
    return ui;
  }

  function unmount() {
    ui?.host.remove();
    ui = null;
  }

  // Ein Klick auf die ganze Fläche kopiert; die Rückmeldung steht kurz im Feld rechts.
  async function copy(button, code) {
    const act = button.querySelector('.act') || button;
    let done = t('couponCopied');
    try {
      await navigator.clipboard.writeText(code);
      if (ui) ui.live.textContent = t('couponCodeCopied', { code });
    } catch {
      // Ohne Zugriff auf die Zwischenablage: Code markieren, Strg+C genügt.
      if (!ui) return;
      const range = document.createRange();
      range.selectNodeContents(button.querySelector('.code'));
      const selection = ui.host.shadowRoot.getSelection?.() || window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      done = t('couponSelected');
    }
    act.textContent = done;
    button.classList.add('copied');
    setTimeout(() => { act.textContent = t('couponCopy'); button.classList.remove('copied'); }, 1600);
  }

  function onClick(event) {
    const button = event.target.closest('button');
    if (!button || !session) return;
    if (button.dataset.code) { copy(button, button.dataset.code); return; }
    if (button.dataset.open !== undefined) {
      session.open = button.dataset.open === '1';
      chrome.storage.local.set({ couponBoxOpen: session.open }).catch(() => {}); // sonst nur für diese Seite
      render();
      ui?.wrap.querySelector(session.open ? '.close' : '.toggle')?.focus();
    }
  }

  const viewKey = (market, total) => `${market}#${total ? `${total.value}|${total.currency}` : ''}`;

  function render() {
    const s = session;
    if (!s) { unmount(); return; }
    const market = currentMarket();
    const total = coupons.findOrderTotal(document.body.innerText.split('\n'));
    s.lastView = viewKey(market, total);
    const country = market.split('|')[0];
    const group = market ? coupons.groupForRegion(coupons.usableGroups(s.cache, codePage(), market), country) : null;
    const { codes, best, comparable } = coupons.pickCodes(group, total);
    if (!codes.length) { unmount(); return; }
    const { wrap } = mount();
    const amount = (c) => money(c.discount, c.discountText);
    if (!s.open) {
      wrap.innerHTML = `<button type="button" class="toggle zpill" data-open="1" aria-label="${html('couponOpen')}">${THEME.CHIP}${best
        ? `<span>${html('couponSave', { amount: amount(best) })}</span><code class="zbadge">${esc(best.code)}</code>` : `<span>${html('coupons')}</span>`}</button>`;
      return;
    }
    // Nur der eine Code, der jetzt gilt: der beste erreichte. Darunter klein, wie viel bis zum
    // nächsten höheren Rabatt fehlt; ohne erreichten Code steht das oben. Ist der Bestellwert
    // 0 € oder unbekannt, nennt die Zeile den kleinsten Rabatt und seinen Mindestwert.
    const higher = comparable && total.value > 0
      ? codes.find((c) => c.reachable === false && c.missing > 0 && (!best || (c.discount?.value ?? 0) > (best.discount?.value ?? 0))) : null;
    const next = higher ? `<p class="next${best ? '' : ' lead'}">${html('couponHigher', { missing: money({ value: higher.missing, currency: total.currency }), amount: amount(higher) })}</p>`
      : best ? '' : `<p class="next lead">${html('couponMinimum', { discount: amount(codes[0]), minimum: money(codes[0].minimum, codes[0].minimumText) })}</p>`;
    const hero = best ? `<button type="button" class="hero" data-code="${esc(best.code)}" aria-label="${html('couponCopyCode', { code: best.code })}">`
      + `<span class="what"><span class="save">${html('couponSave', { amount: amount(best) })}</span><code class="code">${esc(best.code)}</code></span><span class="act">${html('couponCopy')}</span></button>` : '';
    wrap.innerHTML = `<div class="card zcard">
      <div class="zhead">${THEME.LOGO}<h2>${html('coupons')}</h2>
        <button type="button" class="close zclose" data-open="0" aria-label="${html('couponCollapse')}">${THEME.CLOSE_ICON}</button></div>
      <div class="body">${hero}${next}
        <p class="foot"><a href="${esc(codePage())}" target="_blank" rel="noopener">${html('couponPage')}</a></p>
      </div></div>`;
  }

  // ------------------------------------------------------------ Aktuell halten

  // Land und Bestellwert ändern sich mit Auswahl und Lieferadresse im Warenkorb.
  // innerText zwingt den Browser zum Layout: nur im sichtbaren Tab lesen — beim
  // Sichtbarwerden wird ohnehin neu gezeichnet. Ein neuer Markt braucht eigene Codes.
  function checkView() {
    const s = session;
    if (!s || document.hidden) return;
    const market = currentMarket();
    const key = viewKey(market, coupons.findOrderTotal(document.body.innerText.split('\n')));
    if (key === s.lastView) return;
    const marketChanged = !s.lastView.startsWith(`${market}#`);
    render();
    if (marketChanged) refresh(s);
  }

  function onVisible() {
    if (document.hidden || !session) return;
    checkView();
    refresh(session);
  }

  // Ein anderer Tab hat Codes geholt oder ist gescheitert: übernehmen.
  function onStorage(changes, area) {
    if (area !== 'local' || !session || !('couponCodesCache' in changes)) return;
    session.cache = changes.couponCodesCache.newValue || null;
    session.lockedUntil = 0;
    render();
    schedule();
  }

  function start(context) {
    coupons = globalThis.NOCHBILLIGER_COUPONS;
    THEME = globalThis.NOCHBILLIGER_THEME;
    ctx = context;
    const s = { cache: null, lockedUntil: 0, open: false, lastView: '', timer: null, interval: null, loading: false };
    session = s;
    // Gebündelt über page-watch.js (ohne Änderungen im eigenen Kästchen).
    ctx.watch({ characterData: true, delay: VIEW_CHECK_MS, onChange: checkView });
    // Das Cookie kann sich ohne Umbau der Seite ändern; das Land allein ist billig zu lesen.
    s.interval = setInterval(ctx.guard(() => { if (!s.lastView.startsWith(`${currentMarket()}#`)) checkView(); }), REGION_CHECK_MS);
    // Hintergrund-Tabs holen und lesen nicht; beim Sichtbarwerden nachsehen.
    document.addEventListener('visibilitychange', ctx.guard(onVisible), { signal: ctx.signal });
    chrome.storage.onChanged.addListener(onStorage);
    return (async () => {
      s.open = (await chrome.storage.local.get({ couponBoxOpen: false })).couponBoxOpen === true;
      if (s === session) refresh(s);
    })();
  }

  // Nimmt Kästchen und Zeitgeber zurück; laufende Antworten verwirft der Startvergleich.
  function stop() {
    const s = session;
    if (!s) return;
    session = null;
    ctx = null;
    clearTimeout(s.timer);
    clearInterval(s.interval);
    chrome.storage.onChanged.removeListener(onStorage);
    unmount();
  }

  globalThis.NOCHBILLIGER_FEATURE.register('couponCodes', {
    setting: 'couponCodes',
    needs: ['NOCHBILLIGER_COUPONS', 'NOCHBILLIGER_THEME'],
    routes: (loc) => globalThis.NOCHBILLIGER_COUPONS.isCouponPage(loc.pathname),
    start,
    stop,
  });
})();
