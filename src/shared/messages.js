// Nachrichtenverträge zwischen Dienst, Seitenkontext und Popup.
// Jede Nachricht hat genau einen Namen und eine feste Form der Antwort.
// Klassisches Skript statt ES-Modul: Skripte im Seitenkontext können keine
// Module laden. Es legt `NOCHBILLIGER_SHARED` global ab; Node-Tests holen es per require.

(function (root) {
  function sharingPermissions() {
    const data = (root.browser ?? root.chrome)?.runtime?.getManifest?.()
      .browser_specific_settings?.gecko?.data_collection_permissions?.optional;
    return data?.length ? { data_collection: data } : null;
  }

  async function setSharing(on) {
    const api = root.browser ?? root.chrome;
    const permissions = sharingPermissions();
    if (on && permissions && !(await api.permissions.request(permissions))) return false;
    await api.storage.local.set(on ? { saveOffers: true, saveOffersSince: Date.now(), recording: true } : { saveOffers: false, saveOffersSince: null });
    if (!on && permissions) await api.permissions.remove(permissions);
    return on;
  }

  function hasSharingPermission() {
    const permissions = sharingPermissions();
    return permissions ? (root.browser ?? root.chrome).permissions.contains(permissions) : true;
  }

  function submittedSearchTerm(href) {
    try {
      const url = new URL(href);
      if (url.protocol !== 'https:' || !/^(?:[a-z0-9-]+\.)*aliexpress\.com$/i.test(url.hostname)
        || !/^\/w\/wholesale-[^/]+\.html$/i.test(url.pathname)) return null;
      const terms = url.searchParams.getAll('SearchText');
      const term = terms.length === 1 ? terms[0].trim().replace(/ +/g, ' ') : '';
      return term.length > 0 && term.length <= 120 && !/[\u0000-\u001f\u007f-\u009f\ufffd]/u.test(term) ? term : null;
    } catch { return null; }
  }

  const shared = Object.freeze({
    submittedSearchTerm,
    MESSAGES: Object.freeze({
      // Seitenkontext -> Dienst: { type, count } — so viele Angebote sind auf
      // dieser Seite gerade ausgeblendet. Antwort: { ok: true }.
      REPORT_HIDDEN_COUNT: 'report-hidden-count',
      // Dienst -> Seitenkontext: { type } — läuft das Skript in diesem Tab?
      // Antwort: { ok: true }. Keine Antwort heißt: Seite muss neu laden.
      PING: 'ping',
      // Seitenkontext -> Dienst: { type, offers: Angebot[], shipTo: Land (A–Z, 2) | null } —
      // gesehene Angebote (NOCHBILLIGER_READ, nur mit Mitlesen und Teilen) und das Lieferland
      // der Seite. Der Dienst legt sie in den Postausgang (offer-store.js) für die gemeinsame
      // Datenbank; normale Angebote nur mit Lieferland. Sonst behält er nichts.
      // Antwort: { ok, stored: 0 }.
      STORE_OFFERS: 'store-offers',
      // Seitenkontext -> Dienst: { type } — darf dieser Tab jetzt die
      // Gutschein-Codes von der Code-Seite holen? Immer nur ein Tab holt; die
      // anderen bekommen die Codes über chrome.storage (couponCodesCache).
      // Antwort: { ok, granted, until } — until = Ende der Sperre (ms seit 1970);
      // meldet sich der Inhaber bis dahin nicht, darf ein anderer Tab.
      COUPON_FETCH_LOCK: 'coupon-fetch-lock',
      // Seitenkontext -> Dienst: { type } — Abruf beendet (geklappt oder nicht),
      // Sperre freigeben. Nur der Tab, der sie hält, gibt sie frei. Antwort: { ok: true }.
      COUPON_FETCH_DONE: 'coupon-fetch-done',

      // Preisvergleich (POST /v2/compare, Vertrag compare-contracts.js):
      // Seitenkontext -> Dienst; nur der Dienst spricht mit dem Suchdienst.
      // { type, request: COMPARE_REQUEST } — ein Aufruf; Antwort { ok: true, answer:
      // COMPARE_RESPONSE } (auch live false) oder { ok: false, reason: "timeout" | "network" |
      // "http" | "invalid" | "aborted" | "no_service" | "no_consent" (Teilen aus), status? }.
      // Trägt eine Zwischenantwort eine Suchaufgabe, kommt sie vorab als { ok: true, pending: true,
      // search: COMPARE_SEARCH }; das Seitenskript schickt dieselbe Anfrage danach erneut.
      V2_COMPARE: 'v2-compare',
      // { type, runId } — laufenden Aufruf abbrechen (Variantenwechsel, Schließen). Antwort: { ok }.
      V2_COMPARE_ABORT: 'v2-compare-abort',
      // { type, cards: COMPARE_CARDS_REQUEST } — Karten der Browsersuche eines Preisvergleichs an
      // POST /v2/compare/cards (nur mit Hauptschalter und Teilen, unmittelbar vor dem Senden
      // geprüft). Antwort { ok: true, status } oder { ok: false, reason }.
      V2_COMPARE_CARDS: 'v2-compare-cards',
      // { type, details: [{ id, currency, shipTo, profile, seenAt }] } — nachgelesene
      // Angebotsseiten teilen (nur mit Mitlesen und Teilen). Antwort: { ok }.
      V2_DETAILS_PUT: 'v2-details-put',
      // { type, terms: [Text], categoryPath, currency, limit } — Kombi-Knaller der
      // gemeinsamen Datenbank (GET /offers/search, nur mit dem Schalter teilen).
      // Antwort: { ok, offers: [CATALOG_OFFER], reason? } (reason: aus, Katalog aus,
      // gedrosselt — dann offers leer, kein Fehler).
      V2_SHARED_BUNDLES: 'v2-shared-bundles',
      // { type, q: Text, currency, limit } — bedeutungsähnliche Kombi-Knaller der gemeinsamen
      // Datenbank (GET /offers/similar, nur mit dem Schalter teilen). Antwort wie
      // V2_SHARED_BUNDLES: { ok, offers: [CATALOG_OFFER], reason? }.
      V2_SIMILAR_BUNDLES: 'v2-similar-bundles',

      // Browser-Suche (docs/browsersuche-vertrag.md): Seitenkontext -> Dienst.
      // { type, host, pageVersion?, search?: { request: JobRequest ohne subId,
      // items: { raw, cards } } } — der Nutzer hat selbst eine AliExpress-Seite
      // mit Daten und ohne sichtbare Abfrage geladen: Sperrzustand stopped ->
      // probe, pageVersion lernen, Suchseite in den Kandidaten-Speicher.
      // Antwort: { ok }.
      FETCH_USER_PAGE: 'fetch-user-page',
      // { type, failed: null | 'blocked' | 'budget' | 'error' } — ein Preisvergleich mit
      // Abrufen (Nachlesen) ist zu Ende; zählt in die Stundenzählung an den
      // Suchdienst. Antwort: { ok }.
      FETCH_RUN_END: 'fetch-run-end',
      // { type } — Diagnose des Abrufplaners (je Versuch, Ring). Antwort:
      // { ok, entries: [diag-Eintrag], state: PanelView }.
      FETCH_DIAG_EXPORT: 'fetch-diag-export',

      // Internes Dashboard: Test über die echte Erweiterung.
      // Dienst -> Produktseite: { type, op: "profile" | "start" | "status" | "cancel" | "detach" } —
      // Ausgangsprodukt lesen, Testlauf starten (purpose "test"), letzten Testlauf mit letzter
      // Ansicht und Ende melden, beenden, kein Dashboard mehr verbunden.
      // Antwort: { ok, product? (DashboardProduct), runId?, run? ({ runId, at, product, view, end, running } | null), reason? }.
      DASH_TEST: 'dash-test',
      // Produktseite -> Dienst: { type, event: { kind: "view" | "end" | "variant", … } } —
      // Fortschritt und Ende des Testlaufs bzw. geänderte Auswahl; der Dienst speichert Produkt
      // und letzten Lauf, reicht Meldungen weiter und schließt nach dem Ende den Arbeitstab.
      // Antwort: { ok }.
      DASH_EVENT: 'dash-event',

      // „Billiger finden“ einer Kombi-Seite -> Dienst: { type, productId, skuId | null, url,
      // refPrice | null, currency | null, dutyIncluded } — Artikelseite (nur
      // https://*.aliexpress.com/item/<productId>.html…) im Tab rechts daneben öffnen und für
      // diesen Tab eine einmalige Marke (2 min) ablegen. Antwort: { ok, tabId?, error? }.
      OPEN_COMPARE: 'open-compare',
      // Artikelseite -> Dienst beim Start: { type, productId } — Marke dieses Tabs abholen
      // (passende Artikelnummer, nicht abgelaufen) und löschen; Neuladen startet nicht erneut.
      // Antwort: { ok, mark: { productId, skuId, refPrice, currency, dutyIncluded } | null }.
      TAKE_COMPARE: 'take-compare',
      // Brücke der normalen Suche -> Dienst: { type, url, query, items?, active? } — Kombi-Seite
      // (nur https://*.aliexpress.com/ssr/300000512/BundleDeals…) im Tab rechts daneben öffnen und
      // Suchbegriff samt ausgeblendeten Kombi-Karten einmalig (2 min) für diesen Tab merken.
      // Antwort: { ok, tabId?, error? }.
      OPEN_BUNDLE_SEARCH: 'open-bundle-search',
      // Kombi-Leiste -> Dienst beim Start: { type } — einmalige Suchmarke dieses Tabs abholen
      // und löschen; Neuladen öffnet die Suche nicht erneut.
      // Antwort: { ok, mark: { query, items } | null }.
      TAKE_BUNDLE_SEARCH: 'take-bundle-search',
      // Seitenkontext -> Dienst: { type, details? } — Willkommensseite im Tab rechts daneben öffnen.
      // details: true öffnet „Was wird gespeichert?“. Antwort: { ok, error? }.
      OPEN_WELCOME: 'open-welcome',
    }),
    // Skript der Erweiterung <-> Brücke im Seitenkontext (src/page/product-data-bridge.js),
    // per window.postMessage. REQUEST: { type, id, op: "detail" (Standard), productId } — Produktdaten
    // eines Artikels holen; { type, id, op: "search", query, page, sort, pageVersion,
    // timeoutMs, maxBytes } — Suchseite als JSON (POST /fn/search-pc/index), ANSWER
    // { type, id, ok, status, finalUrl, text?, bytes, ms, error? }. ANSWER: { type, id, ok, ret, result?, error? } —
    // result = data.result der Seitenschnittstelle (NOCHBILLIGER_READ.parseProductData).
    // Die Brücke kann diese Datei nicht laden; sie nennt dieselben Namen.
    // Abrufplaner (docs/browsersuche-vertrag.md): Name des Ports Panel <-> Dienst
    // und die Nachrichtenarten darauf ({ type, … }; Felder im Vertrag, Abschnitt 2/4).
    FETCH_PORT: 'nochbilliger-fetch',
    FETCH_PORT_MESSAGES: Object.freeze({
      // Panel -> Dienst
      HELLO: 'hello', // { panelId, visible, requests: [JobRequest], attempts: [{ attemptId, started }] }
      SUBMIT: 'submit', // { request: JobRequest }
      CANCEL: 'cancel', // { subId }
      STARTED: 'started', // { attemptId }
      NOT_STARTED: 'not_started', // { attemptId, reason }
      RESULT: 'result', // { attemptId, outcome, items?, ms, bytes, evidence, pageVersion? }
      TICK: 'tick', // {} Lebenszeichen mit offenen Aufträgen
      VISIBILITY: 'visibility', // { visible }
      VISIBLE_CHALLENGE: 'visible_challenge', // {}
      // Dienst -> Panel
      ACCEPTED: 'accepted', // { subId, status: "cached" | "joined" | "queued" | "rejected", error? }
      GRANT: 'grant', // { attempt }
      DELIVER: 'deliver', // { subId, outcome, items?, cached, waitedMs, transport?, evidence? }
      VIEW: 'view', // { view: PanelView, epoch, params: { panelTickMs, maxResponseBytes } }
    }),
    // Brücke product-data-bridge.js: op detail, search, own (docs/browsersuche-vertrag.md, Abschnitt 5).
    PAGE_BRIDGE: Object.freeze({
      REQUEST: 'nochbilliger-product-data-request',
      ANSWER: 'nochbilliger-product-data-answer',
    }),
    // Seitendaten des eigenen Artikels für „Preis mit Versand“ (content/price-total.js) aus der
    // Brücke product-data-bridge.js, per window.postMessage. REQUEST: { type } — Stand schicken.
    // STATE: { type, productId, start, asked, adjust, request: { seq, quantity, skuId, deliveryOption }
    // | null } — Artikel, Ausschnitt der Startmodule, Nummer der neuesten pdp.pc.adjust-Anfrage
    // (0: keine) und, sobald sie beantwortet ist, deren Antwort mit ihrer Anfrage. Auf Kombi-Seiten
    // ist der Artikel der des Produkt-Pop-ups (compare-run.js folgt ihm).
    PDP_STATE: Object.freeze({
      REQUEST: 'nochbilliger-pdp-state-request',
      STATE: 'nochbilliger-pdp-state',
    }),
    // Kästchen im Warenkorb (src/content/coupon-panel.js) <-> Brücke
    // src/page/coupon-codes-bridge.js, per window.postMessage. REQUEST: { type, id,
    // url: Code-Seite, sequence: Abschnitt ab 1, excludes: schon gelieferte
    // Modul-Kennungen mit ";" } — einen Abschnitt der Code-Seite holen.
    // ANSWER: { type, id, ok, ret, data?, error? } — data = resultValue.data
    // (NOCHBILLIGER_COUPONS.parseCampaignData).
    COUPON_BRIDGE: Object.freeze({
      REQUEST: 'nochbilliger-coupon-codes-request',
      ANSWER: 'nochbilliger-coupon-codes-answer',
    }),
    // Kombi-Leiste (src/content/bundle-bar.js) <-> Brücke
    // src/page/bundle-bridge.js, per window.postMessage. REQUEST: { type, id,
    // op: "detail", productId, skuId? } — Produkt-Pop-up der Seite öffnen, ANSWER { type, id, ok, error? }.
    BUNDLE_BRIDGE: Object.freeze({
      REQUEST: 'nochbilliger-bundle-request',
      ANSWER: 'nochbilliger-bundle-answer',
    }),
    // Eigener KI-Suchdienst (live unter api.zack-billiger.com):
    // Preisvergleich (/v2/compare); Tagesbudget gemeinsam mit dem MCP. Bekommt erst nach
    // dem Klick Artikel, gewählte Variante, Preis und Versand der Seite und gegebenenfalls
    // nachgelesene Angebotsseiten. Leer = kein Preisvergleich (das Panel sagt es).
    SEARCH_SERVICE_URL: 'https://api.zack-billiger.com',
    // Entwicklung: Schritte des Abrufplaners an den eigenen KI-Suchdienst melden (POST /log)
    // und in der Konsole zeigen, nur mit Zustimmung (Teilen an). Im Betrieb aus (false).
    DIAGNOSE: false,
    // Flottenmeldungen des Abrufplaners (POST /signal: Stundenzählung und Alarme). Im Betrieb aus
    // (false): am Teilen-Schalter hängen nur Angebote, Preisvergleich und Kombi-Suche.
    SIGNALS: false,
    // Schlüssel in chrome.storage.local: Objekt, das DEFAULT_SEARCH_PARAMS
    // (extension-contracts.js) für Speicher und Teilen überschreibt (nur Entwicklerkonsole).
    SEARCH_PARAMS_OVERRIDE_KEY: 'SEARCH_PARAMS_OVERRIDE',
    // Schlüssel in chrome.storage.local: true = Kombi-Knaller ausblenden.
    STORAGE_KEY: 'enabled',
    // Nach der Installation ist der Filter an — dafür wird sie installiert.
    DEFAULT_ENABLED: true,
    // Alle Einstellungen mit Standardwert (chrome.storage.local).
    SETTINGS: Object.freeze({
      // Hauptschalter: aus = keine Funktion auf den Seiten, kein Teilen, keine Abrufe beim Suchdienst.
      active: true,
      enabled: true, // Kombi-Knaller auf Startseite und Suche ausblenden
      recording: true, // gesehene Angebote im offenen Tab lesen (Kombi-Leiste, mit Teilen auch senden); kein Schalter, immer an
      productButton: true, // Knopf "Preis vergleichen" auf Produktseiten
      priceTotal: true, // „Preis mit Versand“ klein neben dem Preis auf Produktseiten
      cleanMode: true, // Werbung und Zeitdruck ausblenden
      popupBlocker: true, // Pop-ups ausblenden, die von selbst aufgehen (früher Teil von cleanMode)
      // Im Warenkorb alle Artikel auswählen: ändert die Kaufauswahl; kein Schalter, intern aus. Neuer
      // Schlüssel statt cartSelectAll, damit ein alter gespeicherter Wert die Funktion nie startet.
      cartAutoSelect: false,
      couponCodes: true, // Gutschein-Codes der AliExpress-Code-Seite im Warenkorb und beim Bezahlen zeigen; kein Schalter, immer an
      // Teilen und zugleich die Zustimmung: gelesene Angebote und Kombi-Knaller an die gemeinsame
      // Datenbank senden und dort suchen; ohne Teilen kein Preisvergleich und nichts aus besuchten
      // Seiten an unsere Dienste. Nach der Installation aus, die Willkommensseite fragt.
      saveOffers: false,
      saveOffersSince: null,
    }),
    sharingPermissions,
    setSharing,
    hasSharingPermission,
  });

  root.NOCHBILLIGER_SHARED = shared;
  if (typeof module === 'object' && module.exports) module.exports = shared;
})(globalThis);
