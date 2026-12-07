// Vertrag des Preisvergleichs in einem Aufruf (POST /v2/compare): Anfrage, Antwort mit den
// Listen „Dasselbe, billiger“ und „Alternative, billiger“, dazu die Antwortformen der beiden
// Modellanfragen (Verstehen, Mengen). Schema-Hilfe und Prüfung kommen aus
// extension-contracts.js, damit es nur eine gibt.
//
// Über HTTP läuft der Vergleich als Auftrag: Ist er nach etwa 20 s nicht fertig, antwortet der
// Dienst mit COMPARE_PENDING ({ runId, live: true, pending: true }); der Client schickt dieselbe
// Anfrage erneut, bis eine Antwort ohne pending kommt (COMPARE_RESPONSE). pending === true vor der
// Prüfung gegen COMPARE_RESPONSE erkennen.
//
// Browsersuche: Meldet die Anfrage browserSearch: true, kann eine Zwischenantwort search
// ({ token, phrases }) tragen: die Erweiterung sucht diese Begriffe einmal auf der Suchseite von
// AliExpress (Seite 1, beste Übereinstimmung) und schickt die gefundenen Karten als ein Paket an
// POST /v2/compare/cards (COMPARE_CARDS_REQUEST → COMPARE_CARDS_RESPONSE). Ohne das Feld ändert
// sich nichts.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_COMPARE), Node holt es per require; im Browser
// muss extension-contracts.js vorher geladen sein.

(function (root) {
  const base = root.NOCHBILLIGER_CONTRACTS || (typeof module === 'object' && typeof require === 'function' ? require('./extension-contracts.js') : null);
  const { schema: S, validate, toJsonSchema, REQUEST_PURPOSES, PRICE_KINDS } = base;

  // Mengeneinheiten, in denen gerechnet wird: Stück oder Meterware, Gewicht, Volumen.
  const QUANTITY_UNITS = Object.freeze(['piece', 'm', 'g', 'ml']);
  const UNDERSTANDING_KINDS = Object.freeze(['branded', 'part', 'generic']);
  const OFFER_COVERAGES = Object.freeze(['complete', 'capped', 'page']);
  const CERTAINTIES = Object.freeze(['sicher', 'wahrscheinlich']);
  // Lücken eines Laufs: Quelle oder Schritt fiel aus, oder das Budget reichte nicht für alles.
  // judge_incomplete: Varianten blieben auch nach Nachfrage ohne Urteil; quantity_open: mögliche
  // Treffer ohne geklärte Menge, nicht gelistet; pages_unread: passende Angebote mit gekappter
  // Variantenliste nicht (vollständig) gelesen, schon in der ersten Antwort; time: Frist des Laufs
  // abgelaufen oder abgebrochen. judge_incomplete, quantity_open und pages_unread beschreiben den
  // Endstand jeder Antwort (im zweiten Aufruf neu bestimmt), die übrigen bleiben aus dem ersten.
  const COMPARE_GAPS = Object.freeze([
    'own_missing', 'own_shipping_unknown', 'search_failed', 'search_timeout', 'catalog_failed',
    'screen_failed', 'matrix_failed', 'judge_failed', 'judge_incomplete', 'quantity_failed', 'quantity_open',
    'pages_unread', 'budget', 'daily_budget', 'time',
  ]);
  const READ_PAGES_MAX = 5;
  const PAGE_SKUS_MAX = 200;
  const LIST_MAX = 10;
  // Browsersuche: höchstens so viele Begriffe je Lauf und Karten je Paket (drei Suchseiten zu je 60).
  const SEARCH_PHRASES_MAX = 3;
  const SEARCH_PHRASE_MAX = 120;
  const CARDS_MAX = 200;
  // Antwort auf ein Kartenpaket: merged = im Vergleich und im Katalog, stored = nur im Katalog (das
  // Sammeln war vorbei), duplicate = schon angenommen, unknown = keine Aufgabe zu Lauf und Marke.
  const CARD_STATUSES = Object.freeze(['merged', 'stored', 'duplicate', 'unknown']);

  const runId = S.string({ minLength: 1, maxLength: 100 });
  const yes = S.boolean({ check: (v) => (v === true ? null : 'muss true sein') });
  const productId = S.string({ pattern: /^\d{6,20}$/ });
  const skuId = S.string({ pattern: /^\d{1,25}$/ });
  const httpsUrl = S.string({ maxLength: 2000, pattern: /^https:\/\/[^\s"<>]+$/ });
  const price = S.number({ min: 0, check: (n) => (n > 0 ? null : 'Preis muss größer als 0 sein') });
  const money = S.number();
  const nameValue = S.object({ name: S.string({ minLength: 1, maxLength: 80 }), value: S.string({ minLength: 1, maxLength: 200 }) });
  const pack = S.object({ count: S.number({ min: 0, check: (n) => (n > 0 ? null : 'Menge muss größer als 0 sein') }), unit: S.oneOf(QUANTITY_UNITS) });

  // own: was die Erweiterung auf der Seite für die gewählte Ausführung liest; überschreibt die API.
  const COMPARE_OWN_INPUT = S.object({
    title: S.string({ minLength: 1, maxLength: 300 }),
    attributes: S.array(nameValue, { maxItems: 20 }),
    pack,
    price,
    priceKind: S.oneOf(PRICE_KINDS),
    shipping: S.nullable(S.number({ min: 0 })),
    quantity: S.integer({ min: 1, max: 10000 }),
  }, { optional: ['pack', 'priceKind', 'shipping', 'quantity'] });

  // Nachgelesene Seite eines Angebots mit gekappter Matrix (readPages der ersten Antwort).
  // truncated: die Seite nannte mehr als PAGE_SKUS_MAX Varianten, geschickt sind die ersten; das
  // Angebot gilt dann weiter als nicht vollständig gelesen (pages_unread).
  const COMPARE_PAGE = S.object({
    id: productId,
    title: S.string({ minLength: 1, maxLength: 300 }),
    images: S.array(httpsUrl, { maxItems: 10 }),
    skus: S.array(S.object({
      skuId,
      attributes: S.array(nameValue, { maxItems: 10 }),
      price,
      available: S.boolean(),
      image: S.nullable(httpsUrl),
      minOrder: S.integer({ min: 1 }),
    }, { optional: ['available', 'image', 'minOrder'] }), { minItems: 1, maxItems: PAGE_SKUS_MAX }),
    shipping: S.nullable(S.number({ min: 0 })),
    truncated: S.boolean(),
  }, { optional: ['images', 'shipping', 'truncated'] });

  const COMPARE_REQUEST = S.object({
    runId,
    productId,
    skuId,
    currency: S.string({ pattern: /^[A-Z]{3}$/ }),
    shipTo: S.string({ pattern: /^[A-Z]{2}$/ }),
    own: COMPARE_OWN_INPUT,
    pages: S.array(COMPARE_PAGE, { maxItems: READ_PAGES_MAX }),
    purpose: S.oneOf(REQUEST_PURPOSES),
    // Die Erweiterung kann Begriffe auf der Suchseite von AliExpress suchen (search in pending).
    browserSearch: yes,
  }, { optional: ['own', 'pages', 'purpose', 'browserSearch'] });

  const COMPARE_OWN = S.object({
    productId,
    skuId,
    title: S.string({ minLength: 1 }),
    image: S.nullable(httpsUrl),
    variant: S.string(),
    pack,
    price,
    shipping: S.nullable(S.number({ min: 0 })),
    orderCost: money,
    source: S.oneOf(['page', 'api']),
  });

  const COMPARE_OFFER = S.object({
    id: productId,
    skuId,
    title: S.string({ minLength: 1 }),
    image: S.nullable(httpsUrl),
    url: httpsUrl,
    variant: S.string(),
    price,
    shipping: S.number({ min: 0 }),
    pack,
    orderCost: money,
    orderCostLow: money,
    unitPrice: money,
    saving: money,
    savingPct: money,
    perUnitOnly: S.boolean(),
    confidence: S.number({ min: 0, max: 1 }),
    certainty: S.oneOf(CERTAINTIES),
    coverage: S.oneOf(OFFER_COVERAGES),
  }, { optional: ['orderCostLow'] });

  const count = S.integer({ min: 0 });
  const COMPARE_RESPONSE = S.object({
    runId,
    live: S.boolean(),
    reason: S.string({ minLength: 1, maxLength: 120 }),
    own: S.nullable(COMPARE_OWN),
    same: S.array(COMPARE_OFFER, { maxItems: LIST_MAX }),
    alternative: S.array(COMPARE_OFFER, { maxItems: LIST_MAX }),
    readPages: S.array(productId, { maxItems: READ_PAGES_MAX }),
    status: S.oneOf(['complete', 'partial']),
    gaps: S.array(S.oneOf(COMPARE_GAPS)),
    checked: S.object({ collected: count, screened: count, judged: count, open: count }),
    usage: S.object({ calls: count, usd: S.number({ min: 0 }), ms: count }),
    // Nur bei purpose test: Zahlen je Schritt, Suchwege, je Angebot Urteil und Rechnung.
    trace: S.object({}, { additional: true }),
  }, { optional: ['reason', 'trace'] });

  // Zwischenantwort über HTTP: der Auftrag läuft noch, dieselbe Anfrage erneut schicken. search:
  // Suchaufgabe für die Erweiterung (nur nach browserSearch), token bindet das Kartenpaket an
  // genau diesen Auftrag.
  const token = S.string({ pattern: /^[A-Za-z0-9_-]{16,64}$/ });
  const phrase = S.string({ minLength: 1, maxLength: SEARCH_PHRASE_MAX });
  const COMPARE_SEARCH = S.object({ token, phrases: S.array(phrase, { minItems: 1, maxItems: SEARCH_PHRASES_MAX }) });
  const COMPARE_PENDING = S.object({ runId, live: yes, pending: yes, search: COMPARE_SEARCH }, { optional: ['search'] });

  // Kartenpaket der Browsersuche (POST /v2/compare/cards): je Karte Artikelnummer, Titel und Preis
  // der Suchkarte, Bild und SKU, wenn die Karte sie nennt, und der Begriff, der sie fand. Nur
  // normale Angebote in Währung und Lieferland der Anfrage.
  const COMPARE_CARD = S.object({
    id: productId,
    title: S.string({ minLength: 1, maxLength: 300 }),
    price,
    image: httpsUrl,
    skuId,
    phrase,
  }, { optional: ['image', 'skuId'] });
  const COMPARE_CARDS_REQUEST = S.object({
    runId,
    token,
    currency: S.string({ pattern: /^[A-Z]{3}$/ }),
    shipTo: S.string({ pattern: /^[A-Z]{2}$/ }),
    cards: S.array(COMPARE_CARD, { maxItems: CARDS_MAX }),
  });
  const COMPARE_CARDS_RESPONSE = S.object({ runId, status: S.oneOf(CARD_STATUSES) });

  // Antwort der Modellanfrage „Verstehen“ (strenges JSON-Schema an das Modell).
  const COMPARE_UNDERSTANDING = S.object({
    what: S.string({ minLength: 1, maxLength: 200 }),
    kind: S.oneOf(UNDERSTANDING_KINDS),
    maker: S.nullable(S.string({ maxLength: 120 })),
    model: S.nullable(S.string({ maxLength: 120 })),
    required: S.array(nameValue, { maxItems: 8 }),
    selected: S.array(nameValue, { maxItems: 8 }),
    quantity: pack,
    queries: S.object({
      exact: S.array(S.string({ minLength: 1, maxLength: 120 }), { maxItems: 2 }),
      generic: S.array(S.string({ minLength: 1, maxLength: 120 }), { minItems: 1, maxItems: 5 }),
    }),
  });

  // Antwort der Modellanfrage „Mengen“: je Zeile die Menge in der Einheit des eigenen Produkts,
  // 0 = ungeklärt (die Zeile bleibt offen).
  const COMPARE_QUANTITIES = S.object({
    rows: S.array(S.object({ id: S.string({ minLength: 1, maxLength: 40 }), count: S.number({ min: 0 }) }), { maxItems: 500 }),
  });

  const api = Object.freeze({
    QUANTITY_UNITS, UNDERSTANDING_KINDS, OFFER_COVERAGES, CERTAINTIES, COMPARE_GAPS, READ_PAGES_MAX, PAGE_SKUS_MAX,
    SEARCH_PHRASES_MAX, SEARCH_PHRASE_MAX, CARDS_MAX, CARD_STATUSES,
    SCHEMAS: Object.freeze({
      COMPARE_REQUEST, COMPARE_RESPONSE, COMPARE_PENDING, COMPARE_OFFER, COMPARE_OWN, COMPARE_PAGE, COMPARE_UNDERSTANDING, COMPARE_QUANTITIES,
      COMPARE_SEARCH, COMPARE_CARD, COMPARE_CARDS_REQUEST, COMPARE_CARDS_RESPONSE,
    }),
    validate, toJsonSchema,
  });
  root.NOCHBILLIGER_COMPARE = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
