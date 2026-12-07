// Kombi-Feed: lädt auf einer Kombi-Knaller-Seite (/ssr/300000512/BundleDeals…) die Kategorien
// der Seite selbst nach, damit die Kombi-Leiste (bundle-bar.js) in mehr als den gerade
// gezeigten Karten sucht — ohne gemeinsame Datenbank und ohne „Teilen“. Funktion kombiFeed
// am Rahmen (feature.js), Einstellung „Mitlesen“ (recording); der Suchdienst kann sie einzeln
// pausieren (Not-Aus).
//
// Ablauf je Seitenaufruf:
// - Gespeicherten Feed dieser Kombi-Seite im selben Markt (Shop, Währung, Lieferland) sofort
//   anbieten (chrome.storage.local, bundle-deals.js readFeed; Abgelaufenes wird gelöscht); ist
//   sein Durchgang vollständig und frisch, wird nichts nachgeladen.
// - Sonst Kategorien aus den eingebetteten Daten der Seite (Brücke op "init", readTabs) und
//   Seite für Seite über die Bibliothek der Seite (Brücke op "page", campaign.data). Jede Seite
//   gibt der Abrufplaner frei (fetch-client.js bundlePage, Auftragsart bundle): eigenes, kleines
//   Budget, langer Abstand, gemeinsame Sperre bei Sicherheitsabfragen. Der Ausführer prüft vor
//   jedem Abruf, ob die Seite eine Sicherheitsabfrage zeigt.
// - Höchstens SWEEP_PAGES Seiten je Besuch; der nächste Besuch macht weiter. Jede andere
//   Antwort als eine Liste, eine Sicherheitsabfrage oder ein verweigertes Budget beendet das
//   Nachladen für diesen Seitenaufruf, ebenso ein Wechsel von Kombi-Seite oder Markt. Nur
//   solange der Tab sichtbar ist (Planer-Ausführer und Brücke prüfen das noch einmal direkt
//   vor dem Abruf).
// - Nur mit „Teilen“ gehen die nachgeladenen Kombi-Knaller wie beim Mitlesen an die gemeinsame
//   Datenbank (STORE_OFFERS); ohne bleibt alles auf dem Gerät.
//
// NOCHBILLIGER_KOMBI_FEED.subscribe(fn): fn({ path, items, loading, stop }) sofort mit dem
// bisherigen Stand und bei jeder Änderung; Rückgabe meldet ab.

(function () {
  const { MESSAGES, BUNDLE_BRIDGE } = globalThis.NOCHBILLIGER_SHARED;
  const START_DELAY_MS = 3000; // erst nach dem Laden der Seite, nie im selben Atemzug
  const BRIDGE_WAIT_MS = 2000;
  const BRIDGE_TRIES = 3; // die Brücke läuft im selben Moment an wie dieses Skript
  const PAGE_DEADLINE_MS = 30000; // Frist je Seite beim Planer (inklusive Warten auf den Abstand)
  const SAVE_EVERY = 5; // Seiten zwischen zwei Speicherungen
  const SHARE_MAX = 200; // Kombi-Knaller je Nachricht an den Dienst

  // Stand für die Kombi-Leiste; ein Abonnent, aber als Liste wie NOCHBILLIGER_PAGE_OFFERS.
  let state = { path: null, items: [], loading: false, stop: null };
  const listeners = new Set();
  function publish(next) {
    state = { ...state, ...next };
    for (const listener of listeners) {
      try { listener(state); } catch (err) { console.error('[Zack billiger]', err); }
    }
  }

  globalThis.NOCHBILLIGER_KOMBI_FEED = Object.freeze({
    subscribe(listener) {
      listeners.add(listener);
      if (state.path) listener(state);
      return () => listeners.delete(listener);
    },
  });

  function askBridge(request, signal) {
    // Nicht erratbar: die Seite sieht die Anfrage und soll keine Antwort vorwegnehmen.
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const done = (answer) => {
        window.removeEventListener('message', onMessage);
        signal.removeEventListener('abort', onAbort);
        clearTimeout(timer);
        resolve(answer);
      };
      const onMessage = (event) => {
        if (event.source === window && event.data?.type === BUNDLE_BRIDGE.ANSWER && event.data.id === id) done(event.data);
      };
      const onAbort = () => done(null);
      const timer = setTimeout(() => done(null), BRIDGE_WAIT_MS);
      window.addEventListener('message', onMessage);
      signal.addEventListener('abort', onAbort);
      window.postMessage({ type: BUNDLE_BRIDGE.REQUEST, id, ...request }, location.origin);
    });
  }

  const wait = (ms, signal) => new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
  });

  // Nur im sichtbaren Tab nachladen: ein Hintergrund-Tab soll nicht blättern.
  const visible = (signal) => new Promise((resolve) => {
    if (document.visibilityState === 'visible' || signal.aborted) { resolve(); return; }
    const on = () => {
      if (document.visibilityState !== 'visible' && !signal.aborted) return;
      document.removeEventListener('visibilitychange', on);
      resolve();
    };
    document.addEventListener('visibilitychange', on, { signal });
    signal.addEventListener('abort', on, { once: true });
  });

  async function start(ctx) {
    const B = globalThis.NOCHBILLIGER_BUNDLE;
    const fetcher = globalThis.NOCHBILLIGER_FETCH;
    const path = B.bundlePath(location.href);
    const origin = location.origin;
    const { signal } = ctx;
    const sharing = () => ctx.setting('saveOffers') === true;
    const marketNow = () => B.feedMarket(fetcher.context());
    // Kombi-Seite oder Markt (Shop, Währung, Lieferland) gewechselt: dieser Durchgang gilt nicht mehr.
    const moved = () => B.bundlePath(location.href) !== path || marketNow() !== market;

    const stored = async () => (await chrome.storage.local.get(B.FEED_KEY))[B.FEED_KEY];
    const now = Date.now();
    const market = marketNow();
    if (!market) { publish({ path, items: [], loading: false, stop: 'no-market' }); return; }
    const before = await stored();
    if (!ctx.alive()) return;
    const pruned = B.pruneFeed(before, now);
    if (pruned) await chrome.storage.local.set({ [B.FEED_KEY]: pruned });
    const saved = B.readFeed(before, path, origin, now, market);
    if (!ctx.alive()) return;
    const keep = saved?.fresh ? saved : null; // ein alter Durchgang zählt nur noch für diesen Besuch
    const items = new Map((saved?.items || []).map((item) => [item.id, item]));
    const list = () => [...items.values()];
    publish({ path, items: list(), loading: !keep?.complete, stop: null });
    if (keep?.complete) { publish({ loading: false }); return; }

    await wait(START_DELAY_MS, signal);
    await visible(signal);
    if (!ctx.alive()) return;

    let init = null;
    for (let i = 0; i < BRIDGE_TRIES && !init && ctx.alive(); i++) {
      const answer = await askBridge({ op: 'init' }, signal);
      if (answer?.ok) init = answer.init;
      else if (answer) break; // Brücke da, aber keine Daten
    }
    if (!ctx.alive()) return;
    const tabs = init ? B.readTabs(init) : [];
    if (!tabs.length) { publish({ loading: false, stop: 'no-data' }); return; }

    const pageCtx = fetcher.context() || {};
    const itemCtx = { origin, path, currency: pageCtx.currency || null };
    // Nur in diesem Durchgang Gelesenes zählt als neu: es überschreibt gespeicherte Preise,
    // und nur es geht mit „Teilen“ an den Dienst (mit der Stunde dieser Lesung).
    const seen = new Set();
    const fresh = new Map(keep ? keep.items.map((item) => [item.id, item]) : []);
    const startedAt = keep?.startedAt || now;
    const entries = B.resumeSweep(tabs.map((tab) => B.sweepEntry({ ...tab, path })), keep?.progress);
    const share = (found) => {
      if (!sharing() || !found.length) return;
      for (let i = 0; i < found.length; i += SHARE_MAX) {
        chrome.runtime.sendMessage({ type: MESSAGES.STORE_OFFERS, offers: found.slice(i, i + SHARE_MAX).map(B.toPageOffer) })
          .catch(() => { /* Dienst gerade nicht erreichbar: der nächste Besuch teilt erneut */ });
      }
    };
    const add = (found) => {
      for (const item of found) { items.set(item.id, item); fresh.set(item.id, item); }
      share(found);
      if (found.length) publish({ items: list() });
    };
    const save = async () => {
      const complete = entries.every((e) => e.finished);
      const next = B.mergeFeed(await stored(), path, { startedAt, market, items: [...fresh.values()], progress: B.sweepProgress(entries), complete }, Date.now());
      if (next && ctx.alive() && !moved()) await chrome.storage.local.set({ [B.FEED_KEY]: next });
    };
    add(B.normalizeItems(tabs.flatMap((tab) => tab.products), itemCtx).filter((item) => !seen.has(item.id) && seen.add(item.id)));

    let loaded = 0;
    let stop = null;
    for (;;) {
      await visible(signal);
      if (!ctx.alive()) return;
      if (moved()) { stop = 'moved'; break; }
      const entry = B.nextEntry(entries, loaded);
      if (!entry) break;
      const page = entry.next;
      const params = B.campaignParams(entry.tab, page, {
        url: origin + path, lang: pageCtx.lang, currency: pageCtx.currency, shipTo: pageCtx.shipTo, scene: path.split('/')[2],
      });
      const result = await fetcher.bundlePage({ path, resource: entry.tab.key, page, params }, {
        // extra: hinter dem Preisvergleich; ohne Budget sofort beendet statt zu warten.
        priority: 'extra', signal, deadlineMs: PAGE_DEADLINE_MS, runId: 'kombi-feed',
      });
      if (!ctx.alive()) return;
      // Antwort aus einem anderen Markt: weder zeigen noch speichern noch teilen.
      if (result?.evidence?.contextChanged === true || moved()) { stop = 'moved'; break; }
      const taken = B.takePage(entry, result, itemCtx, seen);
      loaded += 1;
      add(taken.items);
      if (taken.stop) { stop = taken.stop; break; }
      if (loaded % SAVE_EVERY === 0) await save();
    }
    await save();
    if (ctx.alive()) publish({ loading: false, stop });
  }

  globalThis.NOCHBILLIGER_FEATURE.register('kombiFeed', {
    setting: 'recording',
    needs: ['NOCHBILLIGER_BUNDLE', 'NOCHBILLIGER_FETCH'],
    // Nur Kombi-Seiten mit Artikelliste (BundleDeals3 ist nur ein Warenkorb).
    routes: (loc) => {
      const path = globalThis.NOCHBILLIGER_BUNDLE.bundlePath(loc.href);
      return Boolean(path) && globalThis.NOCHBILLIGER_BUNDLE.DEFAULT_PATHS.includes(path);
    },
    start,
    stop() {
      publish({ path: null, items: [], loading: false, stop: null });
    },
  });
})();
