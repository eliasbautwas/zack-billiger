// Preisvergleich je Klick und Variante als dünner Aufruf des Suchdienstes (POST /v2/compare,
// Vertrag compare-contracts.js). Die Seite liefert das eigene Produkt (Seitendaten oder Brücke,
// Auswahl der Seite, Preis mit Versand aus price-total.js); suchen, prüfen und rechnen tut der
// Dienst. Nennt die Antwort Angebote mit gekappter Matrix (readPages), liest die Erweiterung
// höchstens fünf davon über den Abrufplaner nach und fragt genau einmal erneut. Danach ist der
// Lauf zu Ende. Die Links der Treffer kommen fertig mit der Antwort (meist Affiliate-Links).
//
// Einstiege: Knopf unten links (Start erst nach Klick), „Billiger finden“ der Kombi-Leiste
// (TAKE_COMPARE auf der Artikelseite, NOCHBILLIGER_KOMBI_COMPARE auf Kombi-Seiten) und der
// Dashboard-Test (DASH_TEST, purpose "test"). Varianten- oder Mengenwechsel, Schließen und
// Neustart brechen den Lauf ab.
//
// Browsersuche: Sagt der Suchdienst sie zu (featureConfig.features.compareSearch === true)
// und gibt es den Abrufplaner, meldet die Anfrage browserSearch. Bringt eine Zwischenantwort eine
// Suchaufgabe (search: token, phrases), sucht das Panel die Begriffe einmal über den Abrufplaner
// (Seite 1, beste Übereinstimmung, frisch aus der Sitzung) und schickt die normalen Angebote in
// Währung und Lieferland der Anfrage als ein Paket (V2_COMPARE_CARDS); derweil fragt es mit
// derselben Anfrage weiter. Der Vergleich wartet nicht auf die Suche.
//
// Der Vergleich braucht die Zustimmung (Schalter „Teilen“). Ohne sie startet kein Lauf: das
// Panel zeigt „Preisvergleich braucht Teilen“; „Teilen einschalten“ schaltet ein und startet
// sofort. Teilen aus beendet einen laufenden Vergleich. Der Hintergrunddienst sperrt ebenso.
//
// Klassisches Skript; braucht vorher messages.js, page-profile.js, page-watch.js, fetch-client.js
// (erster Manifest-Eintrag), compare-contracts.js und panel-v2.js.

(function (root) {
  const VARIANT_DELAY_MS = 600; // nach dem Klick auf eine Variante: Seite wählt erst um
  const COMPARE_POPUP_MS = 15 * 1000; // Kombi-Seite: „Billiger finden“ öffnet das Panel nur kurz danach
  const OWN_WAIT_MS = 8000; // Brücke: so lange auf die Startmodule der Seite warten
  const TEST_OWN_WAIT_MS = 10000; // Dashboard: Startmodule beim Laden
  const READ_DEADLINE_MS = 15000; // Nachlesen: Wartefrist je Seite im Abrufplaner
  // Browsersuche: so lange nach der Aufgabe, dann geht das Paket mit dem bis dahin Gefundenen.
  const SEARCH_LIMIT_MS = 10000;
  // Aufrufe je Antwort: Zwischenantworten mit Suchaufgabe und ein Neuversuch nach einem Neustart
  // des Hintergrunddienstes (keine Antwort); dieselbe Anfrage hängt sich beim Dienst wieder an.
  const CALL_ROUNDS = 6;
  // Anzeige während des einen Aufrufs: Schritte nach Zeit (der Dienst meldet keinen Zwischenstand).
  const PHASES = Object.freeze([[0, 'start'], [1500, 'understanding'], [5000, 'collecting'], [16000, 'judging']]);
  const HOST_ID = 'nochbilliger-v2';
  const ITEM_PATH = /\/item\/(\d{1,24})\.html/;
  const KOMBI_PATH = /^\/ssr\/\d{1,12}\/BundleDeals/;
  const POPUP = '.pdp-mini-wrap';
  const BUDGET_REASON = 'Tagesbudget erreicht'; // V2_REASONS.BUDGET (extension-contracts.js)

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  const round2 = (n) => Math.round(n * 100) / 100;
  const clip = (text, max) => String(text ?? '').trim().slice(0, max);
  const positiveInt = (n) => (Number.isInteger(n) && n >= 1 ? n : null);

  /** Merkmale in Vertragsform (Name ≤ 80, Wert ≤ 200, höchstens max); leere fallen weg. */
  function attributesOf(list, max) {
    return (Array.isArray(list) ? list : [])
      .map((a) => ({ name: clip(a?.name, 80), value: clip(a?.value, 200) }))
      .filter((a) => a.name && a.value)
      .slice(0, max);
  }

  /** Bild als https-Adresse oder null (Seitendaten nennen oft „//…“). */
  function httpsImage(url) {
    let text = String(url ?? '').trim();
    if (text.startsWith('//')) text = `https:${text}`;
    return /^https:\/\/[^\s"<>]{1,1990}$/.test(text) ? text : null;
  }

  /**
   * Eigene Angaben für die Anfrage aus Profil (Vertragsform), gewählter SKU und der Rechnung der
   * Seite (price-total.js order, nur wenn sie dasselbe Produkt, dieselbe Variante und Währung
   * meint). Ohne Preis kein own: dann liest der Dienst die API. Rückgabe { own?, quantity }.
   * Choice-Versand der Rechnung (order.freeAbove: Gratisgrenze über den Warenkorb) zählt als 0:
   * Verglichen wird mit dem Preis, den die Seite zeigt, und weil Angebote ihren Versand behalten,
   * stimmt „billiger“ auch dann, wenn der Warenkorb unter der Grenze bleibt.
   */
  function ownOf(profile, sku, order, currency, quantity) {
    const title = clip(profile.title, 300);
    if (!title) return {};
    const own = { title, attributes: attributesOf(sku.attributes, 20) };
    const kinds = root.NOCHBILLIGER_CONTRACTS?.PRICE_KINDS || [];
    if (order && order.productId === String(profile.id) && order.skuId === sku.skuId && order.currency === currency
      && positiveInt(order.quantity) && order.unitPrice > 0) {
      own.price = round2(order.unitPrice);
      own.quantity = Math.min(order.quantity, 10000);
      if (order.freeAbove === true) own.shipping = 0;
      else if (typeof order.shipping === 'number' && order.shipping >= 0) own.shipping = order.shipping;
    } else if (typeof sku.price === 'number' && sku.price > 0) {
      // Versand der Seitendaten gilt nur für die vorgewählte Variante und Menge: hier weglassen.
      own.price = sku.price;
      if (positiveInt(quantity)) own.quantity = Math.min(quantity, 10000);
    } else return {};
    if (kinds.includes(sku.priceKind)) own.priceKind = sku.priceKind;
    return { own, quantity: own.quantity || 1 };
  }

  /**
   * Nachgelesene Seite (Vertragsprofil) als COMPARE_PAGE für die Anfrage { currency, shipTo } oder
   * null. Die Seite gilt nur, wenn ihr Profil dieselbe Währung und dasselbe Lieferland nennt (eine
   * Lesung in USD/US darf nie als EUR/DE verrechnet werden). Varianten ohne gewöhnlichen Preis
   * (Neukundenpreis, unklare Preisart; COMPARABLE_PRICE_KINDS) fallen weg. Versand nur, wenn das
   * Profil ihn in dieser Währung für dieses Land nennt, sonst null. Mehr Varianten als der Vertrag
   * erlaubt (PAGE_SKUS_MAX): die ersten, dazu truncated (der Dienst wertet die Seite dann als nicht
   * vollständig gelesen).
   */
  function pageOf(profile, market) {
    if (!isObject(profile) || !/^\d{6,20}$/.test(String(profile.id || ''))) return null;
    if (!market || profile.currency !== market.currency || profile.shipping?.shipTo !== market.shipTo) return null;
    const comparable = root.NOCHBILLIGER_CONTRACTS?.COMPARABLE_PRICE_KINDS || ['normal', 'activity', 'bulk'];
    const title = clip(profile.title, 300);
    const max = root.NOCHBILLIGER_COMPARE?.PAGE_SKUS_MAX ?? 200;
    const usable = (Array.isArray(profile.skus) ? profile.skus : [])
      .filter((s) => /^\d{1,25}$/.test(String(s?.skuId || '')) && typeof s.price === 'number' && s.price > 0 && comparable.includes(s.priceKind));
    const skus = usable.slice(0, max)
      .map((s) => {
        const out = { skuId: String(s.skuId), attributes: attributesOf(s.attributes, 10), price: s.price };
        if (typeof s.available === 'boolean') out.available = s.available;
        if (s.image != null) out.image = httpsImage(s.image);
        if (positiveInt(s.minOrder)) out.minOrder = s.minOrder;
        return out;
      });
    if (!title || !skus.length) return null;
    const page = { id: String(profile.id), title, skus };
    if (usable.length > max) page.truncated = true;
    const images = (profile.images || []).map(httpsImage).filter(Boolean).slice(0, 10);
    if (images.length) page.images = images;
    const ship = profile.shipping.amount;
    const shipCurrency = profile.shipping.currency;
    page.shipping = typeof ship === 'number' && ship >= 0 && (ship === 0 || shipCurrency === market.currency) ? ship : null;
    return page;
  }

  function createController(deps) {
    const shared = root.NOCHBILLIGER_SHARED;
    const P = deps.profile || root.NOCHBILLIGER_PROFILE;
    const K = root.NOCHBILLIGER_COMPARE;
    const { MESSAGES } = shared;
    const win = deps.window;
    const doc = deps.document;
    const loc = deps.location;
    const chrome = deps.chrome;
    const now = deps.now || (() => Date.now());
    const random = deps.random || Math.random;
    const variantDelayMs = deps.variantDelayMs ?? VARIANT_DELAY_MS;
    const phases = deps.phases || PHASES;
    const createPanel = deps.createPanel || ((options) => root.NOCHBILLIGER_PANEL_V2.createPanel(options));
    const client = () => deps.fetchClient || root.NOCHBILLIGER_FETCH;
    const priceTotal = () => deps.priceTotal || root.NOCHBILLIGER_PRICE_TOTAL;
    const readPagesMax = K?.READ_PAGES_MAX ?? 5;
    // Kombi-Seite: eigener Artikel ist der des Produkt-Pop-ups (setPopup).
    const kombi = Boolean(deps.kombi);
    let popupId = null;
    const pageWatch = deps.pageWatch || root.NOCHBILLIGER_PAGE_WATCH;

    let panel = null;
    let host = null;
    let open = false;
    let consent = deps.consent === true; // Teilen an (boot folgt chrome.storage)
    let run = null; // laufender Lauf (ctx) oder null
    let variantTimer = null;
    let idSeq = 0;
    // Start aus „Billiger finden“ einer Kombi-Seite (TAKE_COMPARE): Bezugspreis fürs Panel und die
    // Variante der Kombi-Seite für den ersten Lauf.
    let reference = null;
    let wantSkuId = null;
    // Kombi-Seite: Artikel aus „Billiger finden“ der Kombi-Leiste { id, until } (comparePopup).
    let wanted = null;

    // Wechselt die Seite ohne Neuladen auf eine Ruheseite (Warenkorb, Kasse, Konto …), endet der
    // Lauf, bevor Seitendaten hinausgehen (der Dienst prüft den Absender zusätzlich).
    const PAGE_DATA = new Set([MESSAGES.V2_COMPARE, MESSAGES.V2_COMPARE_CARDS, MESSAGES.V2_DETAILS_PUT]);
    // Browsersuche: nur mit der Zusage des Suchdienstes und mit Abrufplaner.
    const browserSearchOn = () => {
      try { return deps.browserSearch?.() === true && typeof client()?.searchPage === 'function'; } catch { return false; }
    };
    const onQuietPage = () => Boolean(root.NOCHBILLIGER_POPUP?.isQuietPage(loc));

    async function send(message) {
      if (PAGE_DATA.has(message?.type) && onQuietPage()) {
        end('quiet_page');
        return { ok: false, reason: 'aborted' };
      }
      try {
        return await chrome.runtime.sendMessage(message);
      } catch {
        return undefined;
      }
    }

    const ownIdOf = () => (kombi ? popupId : (String(loc.pathname || '').match(ITEM_PATH) || [])[1] || null);
    // Mit Zähler: zwei Läufe in derselben Millisekunde bleiben getrennt.
    const runIdFor = (ownId, at) => `${ownId}-${at}-${(idSeq += 1).toString(36)}${Math.floor(random() * 1e9).toString(36)}`;

    // ------------------------------------------------------------ eigenes Produkt

    function inlineScripts() {
      try {
        return [...doc.querySelectorAll('script:not([src])')].map((s) => s.textContent || '').join('\n');
      } catch {
        return '';
      }
    }

    /** Profil aus den Seitendaten (kein Abruf) oder null; Kombi-Seite: nur über die Brücke. */
    function readPage() {
      if (kombi) return null;
      try {
        const raw = P.readPageProfile(win, doc, { html: inlineScripts() });
        return raw ? P.toContractProfile(raw) : null;
      } catch {
        return null;
      }
    }

    /**
     * Profil aus den Startmodulen, mit denen sich die Seite selbst aufbaute (Brücke, kein Abruf):
     * Seiten mit isCSR betten sie nicht ein, und die Kombi-Seite kennt nur so den Kombi-Preis.
     */
    async function bridgePage(ownId, waitMs) {
      const fetchClient = client();
      if (typeof fetchClient?.ownPageData !== 'function') return null;
      try {
        const result = await fetchClient.ownPageData({ waitMs });
        const raw = result ? P.pageProfileOf(result, doc, 'bridge') : null;
        return raw && String(raw.id) === ownId ? P.toContractProfile(raw) : null;
      } catch {
        return null;
      }
    }

    /** Auswahl der Seite (Dokument) im Profil; der erste Lauf nach „Billiger finden“ nimmt die Kombi-Variante. */
    function withSelection(profile, want = null) {
      const copy = { ...profile };
      try {
        const chosen = P.selectedSkuFromDocument(copy, doc);
        if (chosen) copy.selectedSkuId = chosen;
      } catch { /* Auswahl der Daten bleibt */ }
      if (want && (copy.skus || []).some((s) => s.skuId === want)) copy.selectedSkuId = want;
      if (!copy.selectedSkuId && (copy.skus || []).length === 1) copy.selectedSkuId = copy.skus[0].skuId;
      return copy;
    }

    /**
     * Eine Lesung über den Abrufplaner → Vertragsprofil oder { failed: "blocked" | "error" },
     * null bei "gone" oder Abbruch. Konto oder Land wechselten während der Lesung, oder sie ist
     * nicht frisch: kein Beleg. Zählt für FETCH_RUN_END mit.
     */
    async function readDetail(ctx, id, priority) {
      const fetchClient = client();
      if (typeof fetchClient?.readDetail !== 'function') return { failed: 'error' };
      try {
        if (root.NOCHBILLIGER_READ?.hasVisibleChallenge?.(doc)) {
          fetchClient.reportVisibleChallenge?.();
          return { failed: 'blocked' };
        }
      } catch { /* nur Hinweis */ }
      ctx.fetchCalls += 1;
      let r;
      try {
        r = await fetchClient.readDetail(id, { priority, signal: ctx.aborter.signal, deadlineMs: READ_DEADLINE_MS, runId: ctx.runId });
      } catch {
        r = { status: 'error' };
      }
      if (!ctx.current() || r?.outcome === 'aborted' || r?.status === 'gone') return null;
      if (r?.status === 'blocked') return { failed: 'blocked' };
      const contract = r?.status === 'ok' && r.fresh !== false && !r.evidence?.contextChanged ? P.toContractProfile(r.profile) : null;
      return contract && String(contract.id) === String(id) ? contract : { failed: 'error' };
    }

    /** Eigenes Produkt: Seitendaten, sonst Brücke, sonst (nicht im Kombi-Pop-up) eine Lesung. */
    async function ownProfile(ctx) {
      let page = readPage() || await bridgePage(ctx.ownId, OWN_WAIT_MS);
      if (!page && !kombi && ctx.current()) {
        const read = await readDetail(ctx, ctx.ownId, 'first');
        if (read?.failed) ctx.fetchFailed = read.failed;
        else page = read;
      }
      return page ? withSelection(page, ctx.wantSkuId) : null;
    }

    /** Stundenzählung des Abrufplaners: einmal je Lauf mit Abrufen, nicht nach einem Abbruch. */
    function reportFetch(ctx) {
      if (ctx.fetchCalls && !ctx.fetchReported) {
        ctx.fetchReported = true;
        send({ type: MESSAGES.FETCH_RUN_END, failed: ctx.fetchFailed });
      }
    }

    /**
     * Anfrage an /v2/compare aus dem Profil → { request, quantity } oder { failure }.
     * Währung: Profil, sonst Rechnung der Seite, sonst Cookie; Lieferland: Profil, sonst Cookie (fetch-client).
     */
    function requestOf(ctx, profile) {
      const sku = (profile.skus || []).find((s) => s.skuId === profile.selectedSkuId);
      if (!sku || !/^\d{6,20}$/.test(String(profile.id))) return { failure: 'no_profile' };
      let order = null;
      try { order = priceTotal()?.order || null; } catch { order = null; }
      let context = null;
      try { context = client()?.context?.() || null; } catch { context = null; }
      const currency = [profile.currency, order?.currency, context?.currency].find((c) => /^[A-Z]{3}$/.test(String(c || '')));
      const shipTo = [profile.shipping?.shipTo, context?.shipTo].find((c) => /^[A-Z]{2}$/.test(String(c || '')));
      if (!currency || !shipTo) return { failure: 'no_context' };
      let quantity = null;
      try { quantity = priceTotal()?.quantityFromDocument?.(doc, kombi) ?? null; } catch { quantity = null; }
      const { own, quantity: count } = ownOf(profile, sku, order, currency, quantity);
      const request = { runId: ctx.runId, productId: String(profile.id), skuId: sku.skuId, currency, shipTo };
      if (own) request.own = own;
      if (ctx.purpose === 'test') request.purpose = 'test';
      if (browserSearchOn()) request.browserSearch = true;
      return { request, quantity: count || 1 };
    }

    // ------------------------------------------------------------ Lauf

    function newRun(options = {}) {
      const ownId = ownIdOf();
      const startedAt = now();
      const ctx = {
        runId: runIdFor(ownId, startedAt), ownId, startedAt, purpose: options.purpose === 'test' ? 'test' : null,
        sink: options.sink || null, aborter: new AbortController(), phase: 'start', answer: null, first: null,
        reading: false, readFailed: null, read: null, failure: null, quantity: null, currency: null, request: null,
        calling: false, fetchCalls: 0, fetchFailed: null, fetchReported: false, finished: false, ended: false, phaseTimers: [], background: false, wantSkuId: null,
        search: null, // Browsersuche: { token, phrases, cards, failed } nach der Aufgabe
      };
      ctx.current = () => run === ctx && !ctx.ended;
      return ctx;
    }

    const runView = (ctx) => ({
      phase: ctx.phase, answer: ctx.answer, reading: ctx.reading, readFailed: ctx.readFailed,
      failure: ctx.failure, quantity: ctx.quantity, currency: ctx.currency,
    });

    function emit(ctx, event) {
      if (!ctx.sink) return;
      try { ctx.sink({ runId: ctx.runId, at: now(), ms: Math.max(0, now() - ctx.startedAt), ...event }); } catch { /* nur Beobachtung */ }
    }

    function render(ctx) {
      if (!ctx.current()) return;
      panel?.render(runView(ctx));
      emit(ctx, { kind: 'view', phase: ctx.phase, reading: ctx.reading });
    }

    function setPhase(ctx, phase) {
      if (!ctx.current() || ctx.phase === phase) return;
      ctx.phase = phase;
      render(ctx);
    }

    /** Ende für das Dashboard: die Antwort von /v2/compare (mit Spur) und was nachgelesen wurde. */
    function emitEnd(ctx, ending) {
      emit(ctx, {
        kind: 'end', ending, failure: ctx.failure, answer: ctx.answer, ...(ctx.first ? { first: ctx.first } : {}),
        read: ctx.read, request: ctx.request, background: ctx.background === true,
      });
    }

    function stopPhases(ctx) {
      for (const timer of ctx.phaseTimers) clearTimeout(timer);
      ctx.phaseTimers = [];
    }

    function fail(ctx, failure) {
      if (!ctx.current()) return;
      stopPhases(ctx);
      ctx.failure = failure;
      ctx.phase = 'failed';
      ctx.reading = false;
      ctx.finished = true;
      reportFetch(ctx);
      render(ctx);
      emitEnd(ctx, 'failed');
    }

    function finish(ctx) {
      if (!ctx.current()) return;
      stopPhases(ctx);
      ctx.phase = 'done';
      ctx.reading = false;
      ctx.finished = true;
      reportFetch(ctx);
      render(ctx);
      emitEnd(ctx, 'done');
    }

    /**
     * Ein Aufruf über den Dienst; Antwort { ok, answer } oder { ok: false, reason }. Eine
     * Zwischenantwort mit Suchaufgabe startet die Browsersuche, dann geht dieselbe Anfrage erneut;
     * antwortet der Hintergrunddienst gar nicht (Neustart), ebenso einmal.
     */
    async function call(ctx, request) {
      ctx.calling = true;
      try {
        let retried = false;
        for (let round = 0; round < CALL_ROUNDS && ctx.current(); round += 1) {
          const answer = await send({ type: MESSAGES.V2_COMPARE, request });
          if (answer?.ok === true && answer.pending === true) {
            searchTask(ctx, answer.search);
            continue;
          }
          if (isObject(answer)) return answer;
          if (retried) break;
          retried = true;
        }
        return { ok: false, reason: 'network' };
      } finally {
        ctx.calling = false;
      }
    }

    /** Suchaufgabe aus einer Zwischenantwort: höchstens eine je Lauf (und damit je Marke). */
    function searchTask(ctx, task) {
      if (!ctx.current() || ctx.search || !isObject(task) || typeof task.token !== 'string') return;
      const phrases = (Array.isArray(task.phrases) ? task.phrases : [])
        .map((phrase) => clip(phrase, 120)).filter(Boolean).slice(0, K?.SEARCH_PHRASES_MAX ?? 3);
      if (!phrases.length) return;
      ctx.search = { token: task.token, phrases, cards: null, failed: null };
      runSearch(ctx, ctx.search).catch(() => {});
    }

    /** Suchkarte → Karte des Pakets (normales Angebot in Währung der Anfrage) oder null. */
    function cardOf(card, phrase, currency) {
      if (!isObject(card) || card.bundle === true || card.currency !== currency) return null;
      const id = String(card.id ?? '');
      const title = clip(card.title, 300);
      if (!/^\d{6,20}$/.test(id) || !title || !(typeof card.price === 'number' && card.price > 0 && Number.isFinite(card.price))) return null;
      const out = { id, title, price: card.price, phrase };
      const image = httpsImage(card.image);
      if (image) out.image = image;
      if (/^\d{1,25}$/.test(String(card.skuId ?? ''))) out.skuId = String(card.skuId);
      return out;
    }

    /**
     * Browsersuche: die Begriffe der Aufgabe je einmal über den Abrufplaner, gleichzeitig
     * angemeldet (Abstand, Budget und Sperren hält der Planer). Nur mit Kontext im Markt der Anfrage
     * und ohne sichtbare Sicherheitsabfrage; die erste Sicherheitsabfrage beendet die übrigen
     * Suchen. Nach SEARCH_LIMIT_MS oder wenn alle fertig sind, geht genau ein Paket an den Dienst,
     * auch ein leeres (dann wartet er nicht weiter). Endet der Lauf vorher (Variante, Menge,
     * Schließen, Seitenwechsel, Teilen aus), geht nichts.
     */
    async function runSearch(ctx, search) {
      const fetchClient = client();
      const { currency, shipTo } = ctx.request;
      const stop = new AbortController();
      const halt = () => stop.abort();
      ctx.aborter.signal.addEventListener('abort', halt, { once: true });
      const timer = setTimeout(halt, SEARCH_LIMIT_MS);
      const found = search.phrases.map(() => []);
      try {
        let context = null;
        try { context = fetchClient.context?.() || null; } catch { context = null; }
        let visible = false;
        try { visible = Boolean(root.NOCHBILLIGER_READ?.hasVisibleChallenge?.(doc)); } catch { /* nur Hinweis */ }
        if (visible) {
          fetchClient.reportVisibleChallenge?.();
          search.failed = 'blocked';
        } else if (context?.currency === currency && context?.shipTo === shipTo) {
          await Promise.all(search.phrases.map(async (phrase, i) => {
            ctx.fetchCalls += 1;
            let r;
            try {
              r = await fetchClient.searchPage(phrase, { page: 1, sort: 'default', priority: 'search', signal: stop.signal, deadlineMs: SEARCH_LIMIT_MS, runId: ctx.runId, fresh: true });
            } catch {
              r = { status: 'error' };
            }
            if (r?.status === 'blocked') {
              search.failed = 'blocked';
              halt();
              return;
            }
            if (r?.status !== 'ok' || r.evidence?.contextChanged) return;
            found[i] = (Array.isArray(r.cards) ? r.cards : []).map((card) => cardOf(card, phrase, currency)).filter(Boolean);
          }));
        }
      } finally {
        clearTimeout(timer);
        ctx.aborter.signal.removeEventListener('abort', halt);
      }
      if (search.failed) ctx.fetchFailed = search.failed;
      if (!ctx.current()) return;
      // Derselbe Artikel unter zwei Begriffen bleibt doppelt: der Dienst nimmt je Artikel die billigste Karte.
      const cards = found.flat().slice(0, K?.CARDS_MAX ?? 200);
      search.cards = cards.length;
      send({ type: MESSAGES.V2_COMPARE_CARDS, cards: { runId: ctx.runId, token: search.token, currency, shipTo, cards } });
    }

    /** Fehlerzustand einer Antwort oder null (dann ist sie brauchbar). */
    function failureOf(result) {
      if (!result.ok) {
        if (result.reason === 'timeout') return 'timeout';
        if (result.reason === 'http' && result.status === 429) return 'rate_limit';
        return 'default';
      }
      if (result.answer.live === false) return result.answer.reason === BUDGET_REASON ? 'budget' : 'default';
      const a = result.answer;
      if (a.gaps.includes('own_missing') && !a.same.length && !a.alternative.length) return 'own_missing';
      return null;
    }

    /**
     * Nachlesen: höchstens readPagesMax Seiten nacheinander über den Abrufplaner lesen. Eine
     * Sicherheitsabfrage oder ein Abruffehler beendet das Nachlesen (das Gelesene bleibt);
     * eine verschwundene Seite fällt nur weg, ebenso eine für einen anderen Markt (Währung,
     * Lieferland) oder ohne gewöhnlich bepreiste Variante (pageOf); sie wird auch nicht geteilt.
     * → { pages, failed: null | "blocked" | "error" }.
     */
    async function readPages(ctx, ids) {
      const pages = [];
      const details = [];
      let failed = null;
      for (const id of ids.slice(0, readPagesMax)) {
        if (!ctx.current()) break;
        const read = await readDetail(ctx, id, 'finalist');
        if (!ctx.current()) break;
        if (!read) continue;
        if (read.failed) { failed = read.failed; break; }
        const page = pageOf(read, ctx.request);
        if (!page) continue;
        pages.push(page);
        details.push({ id: page.id, currency: ctx.request.currency, shipTo: ctx.request.shipTo, profile: read, seenAt: now() });
      }
      // Gelesenes mit der gemeinsamen Datenbank teilen (nur mit Mitlesen und Teilen, entscheidet der Dienst).
      if (details.length) send({ type: MESSAGES.V2_DETAILS_PUT, details });
      if (failed) ctx.fetchFailed = failed;
      return { pages, failed };
    }

    async function stages(ctx) {
      render(ctx);
      const profile = await ownProfile(ctx);
      if (!ctx.current()) return;
      if (!profile) { fail(ctx, ctx.fetchFailed === 'blocked' ? 'blocked' : 'no_profile'); return; }
      const built = requestOf(ctx, profile);
      if (built.failure) { fail(ctx, built.failure); return; }
      ctx.request = built.request;
      ctx.quantity = built.quantity;
      ctx.currency = built.request.currency;
      for (const [at, phase] of phases) {
        const wait = Math.max(0, at - (now() - ctx.startedAt));
        ctx.phaseTimers.push(setTimeout(() => setPhase(ctx, phase), wait));
      }
      const first = await call(ctx, ctx.request);
      if (!ctx.current()) return;
      // Inzwischen widerrufen: der Dienst hat abgelehnt, das Panel bittet wieder um Teilen.
      if (!first.ok && first.reason === 'no_consent') { setConsent(false); return; }
      if (first.ok) ctx.answer = first.answer;
      const failure = failureOf(first);
      if (failure) { fail(ctx, failure); return; }
      const ids = ctx.answer.readPages.slice(0, readPagesMax);
      if (!ids.length) { finish(ctx); return; }

      stopPhases(ctx);
      ctx.reading = true;
      ctx.phase = 'reading';
      render(ctx);
      const read = await readPages(ctx, ids);
      if (!ctx.current()) return;
      ctx.read = { asked: ids.length, read: read.pages.length, failed: read.failed };
      ctx.readFailed = read.failed;
      if (read.pages.length) {
        // Genau ein zweiter Aufruf, dieselbe runId: der Dienst prüft die nachgelesenen Varianten.
        const second = await call(ctx, { ...ctx.request, pages: read.pages });
        if (!ctx.current()) return;
        const secondFailure = failureOf(second);
        if (!secondFailure) {
          ctx.first = ctx.answer;
          ctx.answer = second.answer;
        } else if (secondFailure === 'rate_limit') ctx.readFailed = 'rate_limit'; // vorläufige Treffer bleiben, das Panel nennt die Grenze
        else if (!ctx.readFailed) ctx.readFailed = 'error';
      }
      finish(ctx);
    }

    /** Lauf beenden (Abbruch, Variante, Schließen); ein laufender Aufruf wird beim Dienst abgebrochen. */
    function end(why) {
      const ctx = run;
      if (!ctx) return;
      if (!ctx.finished) emitEnd(ctx, why);
      else emit(ctx, { kind: 'closed', ending: why });
      run = null;
      ctx.ended = true;
      stopPhases(ctx);
      ctx.aborter.abort();
      if (ctx.calling) send({ type: MESSAGES.V2_COMPARE_ABORT, runId: ctx.runId });
      return why;
    }

    function start(options) {
      end('restart');
      // Der Lauf gilt der Auswahl von jetzt: eine still geänderte Auswahl (Seite wählt nach dem
      // Laden selbst) wäre sonst beim nächsten Klick ein vermeintlicher Variantenwechsel.
      selection = selectionKey();
      quantity = quantityNow();
      const ctx = newRun(options);
      if (ctx.purpose !== 'test') ctx.wantSkuId = wantSkuId;
      wantSkuId = null; // nur der erste Lauf; ein Neustart gilt der Auswahl der Seite
      run = ctx;
      stages(ctx).catch(() => fail(ctx, 'default'));
      return ctx;
    }

    function onOpen() {
      open = true;
      if (!consent) { panel?.render({ phase: 'consent' }); return; }
      // Die Variantenauswahl muss erst ankommen; der ausstehende Timer startet danach einmal.
      if (variantTimer !== null) return;
      if (run && !run.ended) { panel?.render(runView(run)); return; }
      start();
    }

    function onClose() {
      open = false;
      end('close');
    }

    /**
     * Zustimmung geändert (Popup, Willkommensseite, Panel). Aus: ein laufender Vergleich endet,
     * ein offenes Panel bittet um Teilen. An: ein offenes Panel startet den Vergleich.
     */
    function setConsent(value) {
      const next = value === true;
      if (next === consent) return;
      consent = next;
      if (!consent) {
        end('consent');
        if (open) panel?.render({ phase: 'consent' });
      } else if (open && (!run || run.ended) && variantTimer === null) start();
    }

    /** „Teilen einschalten“ im Panel: Teilen samt Mitlesen einschalten, dann sofort vergleichen. */
    async function enableSharing() {
      try {
        await chrome.storage.local.set({ ...shared.SHARE_ON });
      } catch {
        if (open && !consent) panel?.render({ phase: 'consent' });
        return;
      }
      setConsent(true);
    }

    // ------------------------------------------------------------ Panel

    function popupAnchor() {
      try { return [...doc.querySelectorAll(POPUP)].pop() || null; } catch { return null; }
    }

    /** Knopf ins Pop-up hängen (die Seite baut es bei jedem Öffnen neu). */
    function placeHost() {
      const popup = popupAnchor();
      if (!host || !popup) return false;
      if (host.parentElement !== popup) popup.append(host);
      return true;
    }

    function mount() {
      if (panel) return;
      if (kombi && (!popupId || !popupAnchor())) return;
      host = doc.createElement('div');
      host.id = HOST_ID;
      if (kombi) placeHost();
      else doc.documentElement.append(host);
      panel = createPanel(kombi
        ? { host, document: doc, placement: 'popup' }
        : { host, document: doc });
      panel.onOpen(onOpen);
      panel.onClose(onClose);
      panel.onConsent?.(() => { enableSharing(); });
      panel.onExplain?.(() => { send({ type: MESSAGES.OPEN_WELCOME }); });
      if (reference) panel.setReference?.(reference);
    }

    /**
     * Marke aus „Billiger finden“ einer Kombi-Seite abholen (einmal je Seite, der Dienst löscht
     * sie): Bezugszeile zeigen und das Panel öffnen wie per Klick — der Nutzer hat geklickt.
     */
    async function takeCompare() {
      const ownId = ownIdOf();
      if (!ownId || !panel) return null;
      const answer = await send({ type: MESSAGES.TAKE_COMPARE, productId: ownId });
      const mark = answer?.ok && isObject(answer.mark) && answer.mark.productId === ownId ? answer.mark : null;
      if (!mark || !panel) return null;
      reference = typeof mark.refPrice === 'number' && Number.isFinite(mark.refPrice)
        ? { price: mark.refPrice, currency: mark.currency || null, dutyIncluded: mark.dutyIncluded === true } : null;
      panel.setReference?.(reference);
      // Schon offen (Nutzer war schneller): der Lauf gilt der Auswahl der Seite.
      if (!open) {
        wantSkuId = typeof mark.skuId === 'string' && /^\d{1,25}$/.test(mark.skuId) ? mark.skuId : null;
        panel.open();
      }
      return mark;
    }

    function unmount() {
      clearTimeout(variantTimer);
      variantTimer = null;
      end('off');
      open = false;
      panel?.destroy();
      host?.remove();
      panel = null;
      host = null;
    }

    // ------------------------------------------------------------ Variantenwechsel

    /**
     * Andere Variante gewählt: Lauf beenden; offenes Panel sucht neu, geschlossenes startet frisch.
     * Im Testtab des Dashboards wird der Testlauf überholt gemeldet; einen neuen Lauf startet dort
     * nur das Dashboard (Zweck test), nie automatisch ein Betriebslauf.
     */
    function onVariant() {
      const testing = Boolean(testSink) || run?.purpose === 'test';
      if (!panel && !testing) return;
      const sink = run?.sink || testSink;
      end('variant');
      clearTimeout(variantTimer);
      variantTimer = setTimeout(() => {
        variantTimer = null;
        selection = selectionKey();
        quantity = quantityNow();
        if (sink) { try { sink({ kind: 'variant', product: testProduct(), at: now() }); } catch { /* nur Beobachtung */ } }
        if (!panel) return;
        if (open && !testing) {
          if (consent) start();
          else panel.render({ phase: 'consent' });
        } else {
          unmount();
          mount();
        }
      }, variantDelayMs);
    }

    /** Ereignis aus der eigenen Oberfläche (Panel im Shadow DOM: Pfad über composedPath)? */
    const fromOwnUi = (event) => {
      if (typeof pageWatch?.isOwnUi !== 'function') return false;
      const path = typeof event?.composedPath === 'function' ? event.composedPath() : [event?.target];
      return path.some((node) => pageWatch.isOwnUi(node));
    };

    const onClick = (event) => {
      if (fromOwnUi(event)) return;
      const target = event.target;
      if (!target || typeof target.closest !== 'function' || !target.closest('[class*="sku-item--"]')) return;
      onVariant();
    };
    doc.addEventListener('click', onClick, true);

    /**
     * Auswahlzustand der Seite: SKU-Nummer in der Adresse und die als gewählt markierten
     * Variantenfelder. Zweiter Auslöser neben dem Klick: ändert sich die Auswahl nach Taste,
     * Klick neben dem Feld oder Schritt im Verlauf, gilt das ebenso als Variantenwechsel.
     */
    function selectionKey() {
      let fromUrl = '';
      try {
        const query = new root.URLSearchParams(String(loc.href || '').split('#')[0].split('?')[1] || '');
        fromUrl = query.get('sku_id') || query.get('skuId') || '';
      } catch { /* Adresse ohne Auswahl */ }
      let fromDoc = '';
      try {
        fromDoc = [...doc.querySelectorAll('[class*="sku-item--selected"]')]
          .map((el) => String(el.getAttribute?.('title') || el.querySelector?.('img')?.getAttribute?.('alt') || el.textContent || '').trim()).join('|');
      } catch { /* Seite ohne Variantenfelder */ }
      return `${fromUrl}#${fromDoc}`;
    }
    let selection = selectionKey();
    // Bestellmenge der Seite: ändert sie sich allein, gilt das wie ein Variantenwechsel (der Lauf
    // rechnet mit der Menge seines Starts).
    function quantityNow() {
      try { return priceTotal()?.quantityFromDocument?.(doc, kombi) ?? null; } catch { return null; }
    }
    let quantity = quantityNow();
    let selectionTimer = null;
    const checkSelection = (event) => {
      if (event && fromOwnUi(event)) return;
      clearTimeout(selectionTimer);
      selectionTimer = setTimeout(() => {
        selectionTimer = null;
        if (variantTimer !== null) return; // ein erkannter Klick wartet schon auf den Neustart
        const count = quantityNow();
        if (count !== null && quantity !== null && count !== quantity) {
          quantity = count;
          selection = selectionKey();
          onVariant();
          return;
        }
        if (count !== null) quantity = count;
        const next = selectionKey();
        if (next === selection) return;
        // Leere Variantenfelder sind kein Wechsel (noch nicht gezeichnet oder neu aufgebaut).
        const part = (key, i) => key.split('#')[i];
        if (part(next, 0) === part(selection, 0) && (!part(next, 1) || !part(selection, 1))) {
          if (part(next, 1)) selection = next;
          return;
        }
        selection = next;
        onVariant();
      }, variantDelayMs);
    };
    doc.addEventListener('click', checkSelection, true);
    doc.addEventListener('keyup', checkSelection, true);
    win.addEventListener?.('popstate', checkSelection);
    doc.addEventListener('visibilitychange', () => {
      if (run && run.purpose === 'test' && !run.ended && doc.visibilityState === 'hidden') run.background = true;
    });
    win.addEventListener?.('pagehide', () => {
      clearTimeout(variantTimer);
      variantTimer = null;
      clearTimeout(selectionTimer);
      selectionTimer = null;
      open = false;
      end('unload');
    });
    // Aus dem Zurück-Speicher wiederhergestellt: frisches Panel wie nach einem Variantenwechsel.
    win.addEventListener?.('pageshow', (event) => {
      if (!event?.persisted) return;
      selection = selectionKey();
      if (!panel) return;
      unmount();
      mount();
    });

    // ------------------------------------------------------------ Dashboard-Test

    let testSink = null; // zuletzt verbundener Dashboard-Test (Variantenmeldungen auch ohne Lauf)
    // Letzter Testlauf dieser Seite mit letzter Ansicht und Ende: ein neu verbundenes Dashboard
    // holt sie per "status" nach, statt den Lauf als abgerissen zu zeigen.
    let testLast = null;
    let testBridgeProfile = null;
    let testBridgeRead = null;

    /** Ausgangsprodukt für das Dashboard aus den Seitendaten oder dem Brückenprofil, sonst null. */
    function testProduct() {
      const base = readPage() || testBridgeProfile;
      if (!base) return null;
      const profile = withSelection(base);
      const sku = (profile.skus || []).find((s) => s.skuId === profile.selectedSkuId) || null;
      const prices = (profile.skus || []).map((s) => s.price).filter((n) => typeof n === 'number');
      return {
        id: profile.id, title: profile.title, image: profile.images?.[0] ?? null, url: `${loc.origin}${loc.pathname}`,
        selectedSkuId: profile.selectedSkuId ?? null, selection: sku ? sku.attributes : [],
        price: sku && typeof sku.price === 'number' ? sku.price : null, priceKind: sku ? sku.priceKind : null,
        priceRange: !sku && prices.length ? { min: Math.min(...prices), max: Math.max(...prices) } : null,
        minOrder: sku ? sku.minOrder : null, currency: profile.currency ?? null, shipping: profile.shipping ?? null,
        skus: (profile.skus || []).length, readAt: now(),
      };
    }

    /** Ausgangsprodukt für das Dashboard; ohne Seitendaten aus der Brücke. → { product } | { reason }. */
    async function loadTestProduct() {
      const ready = testProduct();
      if (ready) return { product: ready };
      const ownId = ownIdOf();
      if (!ownId) return { reason: 'not_ready' };
      if (!testBridgeRead) {
        testBridgeRead = bridgePage(ownId, TEST_OWN_WAIT_MS)
          .then((page) => { if (page) testBridgeProfile = page; })
          .catch(() => {})
          .finally(() => { testBridgeRead = null; });
      }
      await testBridgeRead;
      const product = testProduct();
      return product ? { product } : { reason: 'not_ready' };
    }

    function recording(holder, sink) {
      return (event) => {
        if (event?.kind === 'view') holder.view = event;
        else if (event?.kind === 'end') holder.end = event;
        sink?.(event);
      };
    }

    /** Befehle des Dienstes für den Dashboard-Test (DASH_TEST); "profile" antwortet als Promise. */
    function dashboardCommand(message, sink) {
      if (message.op === 'profile') {
        if (sink) testSink = sink;
        return loadTestProduct().then((r) => (r.product ? { ok: true, product: r.product } : { ok: false, reason: r.reason }));
      }
      if (message.op === 'start') {
        const product = testProduct();
        if (!product) return { ok: false, reason: 'no_profile' };
        testSink = sink;
        const holder = { runId: null, at: now(), product, view: null, end: null };
        const ctx = start({ purpose: 'test', sink: recording(holder, sink) });
        // Im Hintergrund drosselt Chrome Zeitgeber: Zeiten sind dann nicht mit echten Läufen vergleichbar.
        ctx.background = doc.visibilityState === 'hidden';
        holder.runId = ctx.runId;
        testLast = holder;
        return { ok: true, runId: holder.runId };
      }
      if (message.op === 'status') {
        if (sink) testSink = sink;
        if (!testLast) return { ok: true, run: null };
        const running = !testLast.end && Boolean(run && run.runId === testLast.runId && !run.ended);
        return { ok: true, run: { ...testLast, running } };
      }
      if (message.op === 'cancel') {
        if (!run || run.purpose !== 'test') return { ok: false, reason: 'no_test_run' };
        end('cancel');
        return { ok: true };
      }
      if (message.op === 'detach') {
        testSink = null;
        if (run && run.purpose === 'test') end('dashboard_closed');
        return { ok: true };
      }
      return { ok: false, reason: 'unknown_op' };
    }

    // ------------------------------------------------------------ Kombi-Seite

    /**
     * Artikel des offenen Pop-ups (aus dem Stand der Brücke) oder null, wenn keines offen ist.
     * Anderer Artikel oder geschlossen: Lauf und Knopf weg; sonst Knopf ins Pop-up.
     */
    function setPopup(id) {
      if (!kombi) return;
      const next = id && popupAnchor() ? String(id) : null;
      if (next !== popupId) {
        if (panel) unmount();
        popupId = next;
      }
      if (!popupId) return;
      if (!panel) mount();
      else if (!host.isConnected || !placeHost()) {
        // Pop-up neu aufgebaut: ein Lauf mit verschwundenem Knopf endet.
        unmount();
        mount();
      }
      openWanted();
    }

    /**
     * „Billiger finden“ der Kombi-Leiste (bundle-bar.js): Das Panel öffnet wie per Klick, sobald
     * das Pop-up diesen Artikel zeigt — einmal und nur kurz danach. null nimmt den Wunsch zurück.
     */
    function comparePopup(id) {
      wanted = kombi && id ? { id: String(id), until: now() + COMPARE_POPUP_MS } : null;
      openWanted();
    }

    function openWanted() {
      if (!wanted || !panel || popupId !== wanted.id) return;
      const fresh = now() <= wanted.until;
      wanted = null;
      if (!fresh || open) return;
      panel.open();
    }

    return {
      mount, unmount, start, end, onVariant, dashboardCommand, testProduct, takeCompare, setPopup, comparePopup, setConsent,
      get popupId() { return popupId; },
      get consent() { return consent; },
      get run() { return run; },
      get panel() { return panel; },
    };
  }

  /**
   * Kombi-Seite: Knopf und Lauf folgen dem Produkt-Pop-up. Den Artikel nennt der Stand der Brücke
   * (PDP_STATE mit productId), ob das Pop-up offen ist, der gemeinsame Seitenbeobachter.
   */
  function bootKombi(deps, controller, enabled) {
    const { PDP_STATE } = root.NOCHBILLIGER_SHARED;
    const win = deps.window;
    let stateId = null;
    let on = enabled;
    const sync = () => controller.setPopup(on ? stateId : null);
    win.addEventListener('message', (event) => {
      if (event.source !== win || event.data?.type !== PDP_STATE.STATE) return;
      const id = String(event.data.productId ?? '');
      if (!/^\d{6,24}$/.test(id)) return;
      stateId = id;
      sync();
    });
    const pageWatch = deps.pageWatch || root.NOCHBILLIGER_PAGE_WATCH;
    pageWatch?.subscribe?.({ delay: 300, onChange: sync });
    win.postMessage({ type: PDP_STATE.REQUEST }, deps.location.origin);
    // Für „Billiger finden“ der Kombi-Leiste (bundle-bar.js teilt die Welt der Inhaltsskripte).
    root.NOCHBILLIGER_KOMBI_COMPARE = (id) => controller.comparePopup(id);
    return { setEnabled(value) { on = Boolean(value); sync(); } };
  }

  /**
   * Start auf der Produktseite oder einer Kombi-Seite. deps: { window, document, location, chrome,
   * fetchClient?, priceTotal?, profile?, now?, random?, createPanel?, variantDelayMs?, phases? }.
   * Rückgabe: Steuerung oder null (keine solche Seite).
   */
  async function boot(deps) {
    const shared = root.NOCHBILLIGER_SHARED;
    const path = String(deps.location?.pathname || '');
    const kombi = KOMBI_PATH.test(path);
    if (!ITEM_PATH.test(path) && !kombi) return null;
    // Eigener Schalter und Hauptschalter (SETTINGS.active) müssen beide an sein; der Vergleich
    // selbst braucht zusätzlich Teilen (Zustimmung), sonst bittet das Panel darum.
    const stored = await deps.chrome.storage.local.get({ active: shared.SETTINGS.active, productButton: shared.SETTINGS.productButton, sharing: shared.SETTINGS.sharing, featureConfig: null });
    const isOn = () => stored.active !== false && stored.productButton !== false;
    const hasConsent = () => stored.active !== false && stored.sharing === true;
    // Browsersuche nur mit der Zusage des Suchdienstes (GET /config, fetch-remote.js: featureConfig):
    // ein älterer Dienst kennt das Feld browserSearch nicht und wiese die Anfrage ab; false ist sein Not-Aus.
    const browserSearch = () => stored.featureConfig?.features?.compareSearch === true;
    const controller = createController({ ...deps, kombi, consent: hasConsent(), browserSearch });
    const switched = (changes, area) => {
      if (area === 'local' && 'featureConfig' in changes) stored.featureConfig = changes.featureConfig.newValue;
      if (area !== 'local' || !['productButton', 'active', 'sharing'].some((key) => key in changes)) return false;
      for (const key of ['active', 'productButton', 'sharing']) if (key in changes) stored[key] = changes[key].newValue;
      controller.setConsent(hasConsent());
      return 'productButton' in changes || 'active' in changes;
    };
    if (kombi) {
      const popup = bootKombi(deps, controller, isOn());
      deps.chrome.storage.onChanged?.addListener((changes, area) => {
        if (switched(changes, area)) popup.setEnabled(isOn());
      });
      return controller;
    }
    if (isOn()) {
      controller.mount();
      // Geöffnet über „Billiger finden“ einer Kombi-Seite: Vergleich startet von selbst.
      controller.takeCompare().catch(() => {});
    }
    // Dashboard-Test: nur Befehle des eigenen Dienstes (ohne Tab als Absender), Meldungen zurück an ihn.
    deps.chrome.runtime?.onMessage?.addListener((message, sender, sendResponse) => {
      if (!message || message.type !== shared.MESSAGES.DASH_TEST || sender?.tab || (sender?.id && sender.id !== deps.chrome.runtime.id)) return false;
      const sink = (event) => {
        try { deps.chrome.runtime.sendMessage({ type: shared.MESSAGES.DASH_EVENT, event })?.catch?.(() => {}); } catch { /* Dienst neu geladen */ }
      };
      const failed = (err) => ({ ok: false, reason: String(err?.message || err).slice(0, 120) });
      let answer;
      try { answer = controller.dashboardCommand(message, sink); } catch (err) { sendResponse(failed(err)); return false; }
      if (typeof answer?.then !== 'function') { sendResponse(answer); return false; }
      answer.then(sendResponse, (err) => sendResponse(failed(err)));
      return true;
    });
    deps.chrome.storage.onChanged?.addListener((changes, area) => {
      if (!switched(changes, area)) return;
      if (isOn()) controller.mount();
      else controller.unmount();
    });
    return controller;
  }

  const api = Object.freeze({ boot, createController, ownOf, pageOf, PHASES });
  root.NOCHBILLIGER_COMPARE_RUN = api;
  if (typeof module === 'object' && module.exports) {
    module.exports = api;
  } else if (root.location && (ITEM_PATH.test(root.location.pathname) || KOMBI_PATH.test(root.location.pathname)) && root.chrome?.runtime?.id) {
    boot({ window: root, document: root.document, location: root.location, chrome: root.chrome })
      .catch((err) => console.error('Zack billiger Preisvergleich:', err));
  }
})(globalThis);
