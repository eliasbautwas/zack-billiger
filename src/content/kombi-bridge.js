// Brücke aus der normalen AliExpress-Suche in die Kombi-Suche: sobald kombiHide auf
// einer Suchseite mindestens einen Kombi-Knaller ausblendet, zeigt sie oben über den
// Suchergebnissen einen Knopf „Diese Suche in Kombi-Knallern (N ausgeblendet)“.
// Ein Klick öffnet die passende Kombi-Knaller-Seite im Tab rechts daneben und übergibt
// Suchbegriff samt der ausgeblendeten Kombi-Karten einmalig (OPEN_BUNDLE_SEARCH /
// TAKE_BUNDLE_SEARCH in bundle-bar.js). Die Übergabe selbst bleibt im Browser; ist
// „Teilen“ aktiv, startet die Kombi-Leiste die Suche mit dem übernommenen
// Begriff anschließend wie nach Enter auch im gemeinsamen Katalog.
//
// Funktion kombiBridge am Rahmen (feature.js), Einstellung „Kombi-Knaller ausblenden“
// (enabled); erscheint nur, wenn Mitlesen (recording) aktiv und die Kombi-Leiste
// (bundleBar) nicht pausiert ist, damit der Suchbegriff dort auch ankommt.

(function () {
  const { MESSAGES } = globalThis.NOCHBILLIGER_SHARED;
  const { language, message: t, html, integer } = globalThis.NOCHBILLIGER_I18N;
  const HOST_ID = 'nochbilliger-kombi-bridge';
  const FEATURE_CONFIG_KEY = 'featureConfig';
  const GRID_SELECTORS = ['#card-list', '[class*="list--gallery--"]', '[class*="list--list--"]'];
  const SEARCH_INPUTS = '#search-words, input[name="SearchText"], [class*="pc-header--search"] input[type="text"], [class*="pc-header--search"] input[type="search"]';
  const HEADER = '[class*="pc-header--"]';
  const LANDMARKS = 'header, nav, footer, aside';
  const PLACE_MS = 300;
  const MAX_REMOUNTS = 3;
  const FLOAT_GAP = 8;
  const FLOAT_TOP_DEFAULT = 12;
  const LAYER = 950;

  const ARROW_ICON = '<svg class="arrow" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>';

  const css = (THEME) => `
    :host { all: initial; }
    * { box-sizing: border-box; }
    ${THEME.css('.wrap')}
    .wrap {
      display: inline-flex; align-items: center; max-width: 100%;
      font: 400 var(--ca-fs-base)/1.4 var(--ca-font); color: rgb(var(--ca-fg)); -webkit-font-smoothing: antialiased;
    }
    :host(.floating) .wrap {
      position: fixed; top: var(--float-top, ${FLOAT_TOP_DEFAULT}px); left: 50%; transform: translateX(-50%);
      z-index: ${LAYER}; max-width: calc(100vw - 32px);
    }
    button.bridge {
      display: inline-flex; align-items: center; gap: 8px; max-width: 100%; height: 40px;
      margin: 0; padding: 0 14px 0 12px; border: 0; border-radius: var(--ca-r-pill);
      background: rgb(var(--ca-bg)); color: rgb(var(--ca-fg));
      font: inherit; cursor: pointer; white-space: nowrap;
      box-shadow: 0 1px 4px rgb(0 0 0 / .08), 0 0 0 1px rgb(var(--ca-edge));
      transition: background-color .15s, box-shadow .15s, transform .15s;
    }
    :host(.floating) button.bridge {
      box-shadow: 0 4px 16px rgb(0 0 0 / .16), 0 0 0 1px rgb(var(--ca-edge));
    }
    button.bridge:hover {
      background: rgb(var(--ca-surface));
      box-shadow: 0 2px 10px rgb(var(--ca-accent) / .18), 0 0 0 1.5px rgb(var(--ca-accent));
    }
    button.bridge:active { transform: scale(.985); }
    button.bridge:focus-visible { outline: 2px solid rgb(var(--ca-focus)); outline-offset: 2px; }
    .zmark { flex: none; width: 22px; height: 22px; }
    .label { font-size: 14.5px; font-weight: 600; overflow: hidden; text-overflow: ellipsis; }
    .count { flex: none; font-size: 13.5px; font-weight: 500; color: rgb(var(--ca-fg-muted)); font-variant-numeric: tabular-nums; }
    .arrow { flex: none; color: rgb(var(--ca-fg-muted)); transition: transform .15s, color .15s; }
    button.bridge:hover .arrow { color: rgb(var(--ca-accent)); transform: translateX(2px); }
    @media (prefers-reduced-motion: reduce) {
      button.bridge, .arrow { transition: none; }
      button.bridge:hover .arrow, button.bridge:active { transform: none; }
    }
  `;

  function isSafeInlineParent(parent) {
    if (!parent || /^(BODY|HTML|HEADER|NAV|FOOTER|ASIDE)$/.test(parent.tagName)) return false;
    if (typeof getComputedStyle === 'function') {
      try {
        const cs = getComputedStyle(parent);
        if (cs && (cs.display === 'flex' || cs.display === 'inline-flex')
          && String(cs.flexDirection || '').startsWith('row') && cs.flexWrap === 'nowrap') return false;
      } catch { /* Testumgebung ohne vollständiges CSSOM */ }
    }
    return true;
  }

  // Anker über den Suchergebnissen: erst bekannte Raster-Container, sonst der gemeinsame
  // Behälter der ausgeblendeten Kacheln im Inhaltsbereich (falls dessen Eltern nicht ein
  // waagerechtes Spalten-Layout sprengt).
  function findGridAnchor(tiles) {
    for (const sel of GRID_SELECTORS) {
      const el = document.querySelector(sel);
      if (el && !el.closest?.(LANDMARKS) && isSafeInlineParent(el.parentElement)) return el;
    }
    const parents = new Map();
    for (const tile of tiles) {
      const p = tile?.parentElement;
      if (!p || p.closest?.(LANDMARKS) || !isSafeInlineParent(p.parentElement)) continue;
      parents.set(p, (parents.get(p) || 0) + 1);
    }
    let best = null;
    let bestCount = 0;
    for (const [el, count] of parents) {
      if (count > bestCount) { best = el; bestCount = count; }
    }
    if (best && (bestCount >= 2 || best.querySelector?.('a[href*="/item/"]'))) return best;
    return null;
  }

  // Artikelnummern, gültige Kombi-Adressen (höchstens eine je Kachel ohne Produkt-ID)
  // und DOM-Angebote direkt aus jeder ausgeblendeten Kachel — niemals dokumentweit.
  function inspectHiddenTiles(tiles, filter, reader, bundle, baseHref) {
    const ids = new Set();
    const urls = [];
    const domById = new Map();
    const badgeById = new Map();
    for (const tile of tiles) {
      if (!tile) continue;
      const tileIds = new Set();
      const links = tile.matches?.('a[href]') ? [tile] : [];
      if (typeof tile.querySelectorAll === 'function') links.push(...tile.querySelectorAll('a[href]'));
      let tileAnonUrl = null;
      let tileHasBundleLink = false;
      for (const a of links) {
        const href = a.getAttribute?.('href');
        if (!href) continue;
        const key = filter.productKey(href);
        if (key) { tileIds.add(key); ids.add(key); }
        if (filter.isBundleLink(href) && bundle.bridgeBundlePath(href)) {
          tileHasBundleLink = true;
          if (key) urls.push(href);
          else if (!tileAnonUrl) tileAnonUrl = href;
        }
      }
      if (tileAnonUrl) urls.push(tileAnonUrl);
      const dataId = tile.getAttribute?.('data-product-ids')
        || tile.querySelector?.('[data-product-ids]')?.getAttribute?.('data-product-ids');
      if (dataId && /^\d{6,20}$/.test(dataId.trim())) {
        const cleanId = dataId.trim();
        tileIds.add(cleanId);
        ids.add(cleanId);
      }

      const offers = typeof reader?.readOfferCards === 'function' ? reader.readOfferCards(tile, baseHref) : [];
      const hasBadge = !tileHasBundleLink && typeof filter.hasBundleBadge === 'function' && filter.hasBundleBadge(tile);
      for (const offer of offers) {
        const id = offer?.id ? String(offer.id) : '';
        if (!id || !tileIds.has(id)) continue;
        if (offer.bundle === true && bundle.bridgeBundlePath(offer.url)) {
          if (!domById.has(id)) domById.set(id, offer);
        } else if (hasBadge && !domById.has(id) && !badgeById.has(id)) {
          // Badge-Kachel ohne Kombi-Link: Preis und Titel kommen direkt aus derselben
          // Kachel mit erkanntem Kombi-Badge; sie stimmt nicht für den Zielkanal mit.
          badgeById.set(id, { ...offer, bundle: true, badgeOnly: true, shipping: null });
        }
      }
    }
    return { ids, urls, domById, badgeById };
  }

  let teardown = null;

  function start(ctx) {
    const B = globalThis.NOCHBILLIGER_BUNDLE;
    const THEME = globalThis.NOCHBILLIGER_THEME;
    const R = globalThis.NOCHBILLIGER_READ;
    const F = globalThis.NOCHBILLIGER_FILTER;

    let hiddenCount = 0;
    let hiddenTiles = [];
    let recordingOn = ctx.setting('recording') === true;
    let sharingOn = ctx.setting('saveOffers') === true;
    let bundleBarPaused = null; // unbekannt, bis storage antwortet: kein kurzes Aufblitzen
    let opening = false; // Übergabe läuft: ein Doppelklick öffnet keinen zweiten Tab
    let mounted = false;
    let remounts = 0;
    let lastHref = location.href;

    const currentQuery = () => B.searchQueryFromUrl(location.href, document.querySelector?.(SEARCH_INPUTS)?.value || '');
    const shouldShow = () => hiddenCount > 0 && Boolean(currentQuery()) && recordingOn && bundleBarPaused === false;
    const buttonTitle = () => (sharingOn
      ? t('bridgeSharedTip')
      : t('bridgeLocalTip'));

    THEME.ensureFonts(document);
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.setAttribute('data-zack-billiger', 'kombi-bridge');
    host.setAttribute('lang', language);
    const shadow = host.attachShadow({ mode: 'open' });
    shadow.innerHTML = `<style>${css(THEME)}</style><div class="wrap" role="region" aria-label="${html('bridgeRegion')}">
      <button type="button" class="bridge">
        ${THEME.LOGO}<span class="label">${html('bundleSearchHere')}</span><span class="count"></span>${ARROW_ICON}
      </button></div>`;
    const button = shadow.querySelector('button.bridge');
    const countEl = shadow.querySelector('.count');
    button.setAttribute('title', buttonTitle());

    function updateFloatTop() {
      if (!host.classList.contains('floating')) return;
      const bottom = document.querySelector(HEADER)?.getBoundingClientRect?.().bottom || 0;
      host.style.setProperty('--float-top', `${Math.round(bottom > 0 ? bottom + FLOAT_GAP : FLOAT_TOP_DEFAULT)}px`);
    }

    function unmount() {
      mounted = false;
      host.remove();
    }

    function place() {
      if (location.href !== lastHref) {
        lastHref = location.href;
        remounts = 0;
      }
      if (!shouldShow()) {
        unmount();
        return;
      }
      if (mounted && !host.isConnected) remounts += 1;
      if (remounts > 2 * MAX_REMOUNTS) { ctx.disable(); return; }
      const text = t('bridgeHidden', { n: integer(hiddenCount) });
      if (countEl.textContent !== text) countEl.textContent = text;
      const anchor = remounts <= MAX_REMOUNTS ? findGridAnchor(hiddenTiles) : null;
      if (anchor) {
        host.classList.remove('floating');
        host.style.cssText = 'display: flex; align-items: center; grid-column: 1 / -1; flex: 0 0 100%; width: 100%; margin: 0 0 12px 0; padding: 0;';
        if (host.nextElementSibling !== anchor) anchor.before(host);
      } else {
        host.classList.add('floating');
        host.style.cssText = '';
        if (host.parentElement !== document.documentElement) document.documentElement.appendChild(host);
        updateFloatTop();
      }
      mounted = true;
    }

    async function openInBundles(background) {
      if (opening) return;
      opening = true;
      try {
        await handOver(background);
      } finally {
        opening = false;
      }
    }

    async function handOver(background) {
      const clickedHref = location.href;
      const query = currentQuery();
      if (!query || !shouldShow() || !MESSAGES.OPEN_BUNDLE_SEARCH) return;
      const { ids, urls, domById, badgeById } = inspectHiddenTiles(hiddenTiles, F, R, B, clickedHref);
      const byId = new Map(domById);
      const embeddedById = new Map();
      // Eingebettete Suchdaten ergänzen fehlende Vorschaubilder und echte Kombi-Links
      // (auch für Badge-Kacheln), aber nur für Artikelnummern ausgeblendeter Kacheln.
      if (ids.size && typeof R.readEmbeddedSearch === 'function') {
        const embedded = await R.readEmbeddedSearch(document, location.origin).catch(() => []);
        if (!ctx.alive() || location.href !== clickedHref || !shouldShow() || currentQuery() !== query) return;
        for (const offer of embedded) {
          const id = offer?.id ? String(offer.id) : '';
          if (!id || !ids.has(id)) continue;
          if (!embeddedById.has(id)) embeddedById.set(id, offer);
          if (offer.bundle !== true || !B.bridgeBundlePath(offer.url)) continue;
          const existing = byId.get(id);
          if (!existing) byId.set(id, offer);
          else if (!existing.thumb && !(existing.images || []).length && (offer.thumb || (offer.images || []).length)) {
            byId.set(id, { ...existing, thumb: offer.thumb, images: offer.images });
          }
        }
      }
      for (const [id, badgeOffer] of badgeById) {
        if (byId.has(id)) continue;
        const extra = embeddedById.get(id);
        if (extra && !badgeOffer.thumb && !(badgeOffer.images || []).length && (extra.thumb || (extra.images || []).length)) {
          byId.set(id, { ...badgeOffer, thumb: extra.thumb, images: extra.images });
        } else {
          byId.set(id, badgeOffer);
        }
      }
      if (!ctx.alive() || location.href !== clickedHref || !shouldShow() || currentQuery() !== query) return;
      // Nie aus einer Ruheseite (rules.quietPaths, Warenkorb …): der Suchbegriff bliebe sonst als Marke.
      if (globalThis.NOCHBILLIGER_POPUP.isQuietPage(location, ctx.rules.quietPaths)) return;
      const req = B.bridgeRequest(location.origin, query, [...byId.values()], urls);
      if (!req) return;
      try {
        await chrome.runtime.sendMessage({
          type: MESSAGES.OPEN_BUNDLE_SEARCH,
          url: req.url,
          query: req.query,
          items: req.items,
          ...(background ? { active: false } : {}),
        });
      } catch { /* Erweiterung neu geladen oder Dienst nicht erreichbar */ }
    }

    button.addEventListener('click', ctx.guard((event) => {
      // Nur echte Klicks: die Seite soll selbst keine Tabs öffnen können.
      if (!event.isTrusted || event.button !== 0) return;
      event.preventDefault();
      return openInBundles(Boolean(event.ctrlKey || event.metaKey));
    }));
    // Mittlere Taste: Ohne preventDefault beim Drücken startet Chrome unter Windows das
    // Auto-Scrollen und schickt danach kein auxclick (live belegt am 29.11.2026).
    button.addEventListener('mousedown', ctx.guard((event) => {
      if (event.button === 1) event.preventDefault();
    }));
    button.addEventListener('auxclick', ctx.guard((event) => {
      if (!event.isTrusted || event.button !== 1) return;
      event.preventDefault();
      return openInBundles(true);
    }));

    const onHidden = ctx.guard(({ count, tiles }) => {
      hiddenCount = Number(count) || 0;
      hiddenTiles = Array.isArray(tiles) ? tiles : [];
      place();
    });
    const unsubscribe = globalThis.NOCHBILLIGER_KOMBI_HIDDEN.subscribe(onHidden);

    const onStorage = ctx.guard((changes, area) => {
      if (area !== 'local') return;
      if ('recording' in changes) recordingOn = changes.recording.newValue === true;
      if ('saveOffers' in changes) {
        sharingOn = changes.saveOffers.newValue === true;
        button.setAttribute('title', buttonTitle());
      }
      if (FEATURE_CONFIG_KEY in changes) bundleBarPaused = changes[FEATURE_CONFIG_KEY].newValue?.features?.bundleBar === false;
      if ('recording' in changes || FEATURE_CONFIG_KEY in changes) place();
    });
    chrome.storage?.onChanged?.addListener(onStorage);
    chrome.storage?.local?.get({ [FEATURE_CONFIG_KEY]: null }).then(ctx.guard((stored) => {
      bundleBarPaused = stored?.[FEATURE_CONFIG_KEY]?.features?.bundleBar === false;
      place();
    })).catch(ctx.guard(() => {
      bundleBarPaused = false;
      place();
    }));

    const listen = { signal: ctx.signal };
    window.addEventListener('resize', ctx.guard(updateFloatTop), listen);
    window.addEventListener('scroll', ctx.guard(updateFloatTop), { ...listen, passive: true });
    ctx.watch({ delay: PLACE_MS, onChange: place });

    teardown = () => {
      unsubscribe();
      chrome.storage?.onChanged?.removeListener(onStorage);
      unmount();
    };
  }

  globalThis.NOCHBILLIGER_FEATURE.register('kombiBridge', {
    setting: 'enabled',
    needs: ['NOCHBILLIGER_BUNDLE', 'NOCHBILLIGER_THEME', 'NOCHBILLIGER_READ', 'NOCHBILLIGER_FILTER', 'NOCHBILLIGER_KOMBI_HIDDEN', 'NOCHBILLIGER_POPUP'],
    routes: (loc, rules) => Boolean(globalThis.NOCHBILLIGER_BUNDLE.searchQueryFromUrl(loc.href))
      && !globalThis.NOCHBILLIGER_POPUP.isQuietPage(loc, rules.quietPaths),
    start,
    stop() {
      teardown?.();
      teardown = null;
    },
  });
})();
