// Datenverträge zwischen Erweiterung und Suchdienst: Schema-Prüfung, Produktprofil, Kandidat,
// Normalisierung, Parameter für Speicher und Teilen sowie die gemeinsame Angebotsdatenbank.
// Beide Seiten prüfen mit diesen Verträgen, damit sie dieselben Daten für gültig halten.
//
// Klassisches Skript statt ES-Modul, weil Skripte im Seitenkontext keine Module laden können.
// Es legt `NOCHBILLIGER_CONTRACTS` global ab; Node holt es per require.

(function (root) {
  // ---------------------------------------------------------------------------
  // Aufzählungen

  const PRICE_KINDS = Object.freeze(['normal', 'activity', 'new_user', 'bulk', 'unknown']);
  // Preisarten, die jeder Käufer bekommt; Neukundenpreise und unklare Preise vergleichen nicht.
  const COMPARABLE_PRICE_KINDS = Object.freeze(['normal', 'activity', 'bulk']);
  const CANDIDATE_KINDS = Object.freeze(['normal', 'bundle', 'superdeal']);
  const CANDIDATE_SOURCES = Object.freeze([
    'api', 'search_page', 'shared_db', 'local_bundles', 'pairs',
    'pairs_2nd', 'page_related', 'image_search', 'manual', 'local_db', 'catalog', 'hot',
  ]);
  // Zweck einer Anfrage; trennt die Kosten von Suche, Entwicklung und ausdrücklichen Tests.
  const REQUEST_PURPOSES = Object.freeze(['search', 'dev', 'test']);
  // Gründe einer Antwort { live: false, reason } des Dienstes; die Erweiterung zeigt sie an.
  const V2_REASONS = Object.freeze({
    NO_KEY: 'kein API-Key',
    BUDGET: 'Tagesbudget erreicht',
    SEARCH_COST: 'Suchbudget erreicht',
    SEARCH_TIME: 'Suchzeit erreicht',
    SEARCH_CALLS: 'Prüfkontingent erreicht',
    SEARCH_ROWS: 'Variantenauswahl begrenzt',
    TIMEOUT: 'Zeitüberschreitung',
    MODEL: 'Modell nicht erreichbar',
    INVALID: 'Modellantwort ungültig',
    STORE: 'Speicher nicht verfügbar',
    TOO_LARGE: 'Eingabe zu groß',
    INTERNAL: 'interner Fehler',
  });

  // ---------------------------------------------------------------------------
  // Parameter für Profil, Postausgang und gemeinsame Datenbank. Zeiten in Millisekunden.

  const MINUTE = 60 * 1000;
  const HOUR = 60 * MINUTE;
  const DAY = 24 * HOUR;
  const DEFAULT_SEARCH_PARAMS = Object.freeze({
    // Grenzen des Produktprofils: Eigenschaften (Name + Wert) und Beschreibung in Zeichen.
    propsMaxChars: 1200,
    descriptionMaxChars: 2000,
    // Postausgang: Zeilen älter als outboxTtlMs fallen weg, über localOutboxMax die ältesten.
    outboxTtlMs: 1 * DAY,
    localOutboxMax: 500,
    // Kombi-Knaller-Suche (matchBundles, termWordsOf): Höchstzahl der Treffer, unter wie vielen
    // UND-Treffern auch einzelne Wörter zählen, Begriffe je Anfrage und verschiedene Wörter
    // insgesamt. Die Wortgrenze hält Anfragen mit sehr vielen Wörtern klein.
    localBundleSearchMax: 50,
    localBundleOrFallbackMin: 10,
    localTermsMax: 20,
    bundleSearchWordsMax: 64,
    // Teilen: Einträge je Paket und Abstand der Sendungen.
    sharePacketSize: 50,
    shareIntervalMs: 30000,
    // Antwortet der Dienst auf das Senden mit 404 (Katalog aus), pausiert der Postausgang so
    // lange, statt in jedem Abstand volle Pakete zu schicken.
    shareOffPauseMs: 1 * HOUR,
    // Bytes je Sendung. Ein Angebotsstand trägt die ganze SKU-Liste; mit dem kleineren Wert
    // wären gerade Artikel mit vielen Varianten nie teilbar.
    shareMaxBytes: 65536,
    shareDetailsMaxBytes: 256 * 1024,
    // Plausible Preise im Sendevertrag: die Obergrenze liegt auch in Währungen mit kleinen
    // Einheiten weit über jedem Artikelpreis, die Untergrenze für Preise > 0 unter jeder Münze.
    sharePriceMax: 100000000,
    sharePriceMin: 0.01,
    // Artikelnummern je GET /offers/details.
    catalogDetailsGetMax: 50,
    // Danach gilt eine Leseantwort der gemeinsamen Datenbank als ausgeblieben; der Lauf geht
    // ohne geteilte Daten weiter.
    catalogReadTimeoutMs: 3000,
  });

  // ---------------------------------------------------------------------------
  // Kleine Schema-Beschreibung ohne Abhängigkeiten.
  // { type: 'string'|'number'|'integer'|'boolean'|'array'|'object'|'any',
  //   nullable, enum, const, min, max, minLength, maxLength, pattern,
  //   items, minItems, maxItems, properties, optional: [Schlüssel], additional,
  //   values (Schema für Map-Werte), check(value) -> Fehlertext | null }
  // Objekte: alle Schlüssel aus properties sind Pflicht, außer in optional;
  // unbekannte Schlüssel sind ein Fehler (außer additional: true oder values).

  const S = {
    string: (o) => Object.freeze({ type: 'string', ...o }),
    number: (o) => Object.freeze({ type: 'number', ...o }),
    integer: (o) => Object.freeze({ type: 'integer', ...o }),
    boolean: (o) => Object.freeze({ type: 'boolean', ...o }),
    any: (o) => Object.freeze({ type: 'any', ...o }),
    oneOf: (values, o) => Object.freeze({ type: 'string', enum: values, ...o }),
    array: (items, o) => Object.freeze({ type: 'array', items, ...o }),
    object: (properties, o) => Object.freeze({ type: 'object', properties: Object.freeze(properties), ...o }),
    map: (values, o) => Object.freeze({ type: 'object', properties: Object.freeze({}), values, ...o }),
    nullable: (schema) => Object.freeze({ ...schema, nullable: true }),
    extend: (schema, properties, o) => Object.freeze({
      ...schema, ...o, properties: Object.freeze({ ...schema.properties, ...properties }),
    }),
  };

  const typeOf = (value) => (value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value);

  function validateInto(schema, value, path, errors) {
    if (value === null || value === undefined) {
      if (value === null && schema.nullable) return;
      if (schema.type === 'any' && value !== undefined) return;
      errors.push(`${path}: ${value === undefined ? 'fehlt' : 'null nicht erlaubt'}`);
      return;
    }
    const actual = typeOf(value);
    switch (schema.type) {
      case 'any':
        break;
      case 'string':
        if (actual !== 'string') { errors.push(`${path}: Text erwartet, ${actual} erhalten`); return; }
        if (schema.minLength !== undefined && value.length < schema.minLength) errors.push(`${path}: kürzer als ${schema.minLength} Zeichen`);
        if (schema.maxLength !== undefined && value.length > schema.maxLength) errors.push(`${path}: länger als ${schema.maxLength} Zeichen`);
        if (schema.pattern && !schema.pattern.test(value)) errors.push(`${path}: Form ungültig`);
        break;
      case 'number':
      case 'integer':
        if (actual !== 'number' || !Number.isFinite(value)) { errors.push(`${path}: Zahl erwartet, ${actual} erhalten`); return; }
        if (schema.type === 'integer' && !Number.isInteger(value)) errors.push(`${path}: ganze Zahl erwartet`);
        if (schema.min !== undefined && value < schema.min) errors.push(`${path}: kleiner als ${schema.min}`);
        if (schema.max !== undefined && value > schema.max) errors.push(`${path}: größer als ${schema.max}`);
        break;
      case 'boolean':
        if (actual !== 'boolean') { errors.push(`${path}: true/false erwartet, ${actual} erhalten`); return; }
        break;
      case 'array':
        if (actual !== 'array') { errors.push(`${path}: Liste erwartet, ${actual} erhalten`); return; }
        if (schema.minItems !== undefined && value.length < schema.minItems) errors.push(`${path}: weniger als ${schema.minItems} Einträge`);
        if (schema.maxItems !== undefined && value.length > schema.maxItems) errors.push(`${path}: mehr als ${schema.maxItems} Einträge`);
        value.forEach((item, i) => validateInto(schema.items, item, `${path}[${i}]`, errors));
        break;
      case 'object': {
        if (actual !== 'object') { errors.push(`${path}: Objekt erwartet, ${actual} erhalten`); return; }
        const optional = schema.optional || [];
        for (const [key, sub] of Object.entries(schema.properties || {})) {
          if (value[key] === undefined) {
            if (!optional.includes(key)) errors.push(`${path}.${key}: fehlt`);
            continue;
          }
          validateInto(sub, value[key], `${path}.${key}`, errors);
        }
        for (const key of Object.keys(value)) {
          if (schema.properties && Object.prototype.hasOwnProperty.call(schema.properties, key)) continue;
          if (schema.values) validateInto(schema.values, value[key], `${path}.${key}`, errors);
          else if (!schema.additional) errors.push(`${path}.${key}: unbekanntes Feld`);
        }
        break;
      }
      default:
        errors.push(`${path}: unbekannter Schematyp ${schema.type}`);
        return;
    }
    if (schema.enum && !schema.enum.includes(value)) errors.push(`${path}: "${value}" nicht erlaubt`);
    if (schema.const !== undefined && value !== schema.const) errors.push(`${path}: muss ${JSON.stringify(schema.const)} sein`);
    if (schema.check) {
      const problem = schema.check(value);
      if (problem) errors.push(`${path}: ${problem}`);
    }
  }

  /** Prüft value gegen schema. Rückgabe { ok, errors: ['$.pfad: Grund', …] }. */
  function validate(schema, value) {
    const errors = [];
    validateInto(schema, value, '$', errors);
    return { ok: errors.length === 0, errors };
  }

  /**
   * Kopie von value ohne Felder, die schema nicht kennt (rekursiv; Maps über values und offene
   * Objekte bleiben vollständig). Nur für Antworten eines Dienstes, der neuer sein kann als
   * sein Leser: ein zusätzliches Antwortfeld macht dann nicht die ganze Antwort ungültig,
   * fehlende oder falsche Pflichtfelder meldet validate weiter. Anfragen prüft der Empfänger
   * streng ohne diesen Schritt.
   */
  function stripUnknown(schema, value) {
    if (!schema || value === null || typeof value !== 'object') return value;
    if (schema.type === 'array') return Array.isArray(value) ? value.map((item) => stripUnknown(schema.items, item)) : value;
    if (schema.type !== 'object' || Array.isArray(value) || schema.additional) return value;
    const props = schema.properties || {};
    const out = {};
    for (const key of Object.keys(value)) {
      const known = Object.prototype.hasOwnProperty.call(props, key);
      if (!known && !schema.values) continue;
      // defineProperty: ein Schlüssel "__proto__" einer Map bleibt ein gewöhnliches Feld.
      Object.defineProperty(out, key, { value: stripUnknown(known ? props[key] : schema.values, value[key]), enumerable: true, writable: true, configurable: true });
    }
    return out;
  }

  /**
   * Strenges JSON-Schema (strict: true) aus einem Schema dieser Datei. Nur weit unterstützte
   * Schlüsselwörter: type, enum, properties, required (alle), additionalProperties: false,
   * items, minItems/maxItems, minimum/maximum. Längen, Muster und check prüft der Empfänger
   * selbst (validate). Maps und 'any' sind hier nicht erlaubt.
   */
  function toJsonSchema(schema) {
    const withNull = (type) => (schema.nullable ? [type, 'null'] : type);
    switch (schema.type) {
      case 'string': {
        const out = { type: withNull('string') };
        if (schema.enum) out.enum = schema.nullable ? [...schema.enum, null] : [...schema.enum];
        return out;
      }
      case 'number':
      case 'integer': {
        const out = { type: withNull(schema.type) };
        if (schema.min !== undefined) out.minimum = schema.min;
        if (schema.max !== undefined) out.maximum = schema.max;
        return out;
      }
      case 'boolean':
        return { type: withNull('boolean') };
      case 'array': {
        const out = { type: withNull('array'), items: toJsonSchema(schema.items) };
        if (schema.minItems !== undefined) out.minItems = schema.minItems;
        if (schema.maxItems !== undefined) out.maxItems = schema.maxItems;
        return out;
      }
      case 'object': {
        if (schema.values || schema.additional) throw new Error('toJsonSchema: offene Objekte sind im strengen Schema nicht erlaubt');
        const properties = {};
        for (const [key, sub] of Object.entries(schema.properties)) properties[key] = toJsonSchema(sub);
        return { type: withNull('object'), properties, required: Object.keys(properties), additionalProperties: false };
      }
      default:
        throw new Error(`toJsonSchema: Typ ${schema.type} nicht unterstützt`);
    }
  }

  // ---------------------------------------------------------------------------
  // Produktprofil und Kandidat

  const itemId = S.string({ pattern: /^\d{1,24}$/ });
  const nullableText = S.nullable(S.string());
  const nameValue = S.object({ name: S.string(), value: S.string() });
  // Staffelpreis: wie der Grundpreis in der Rechnung nur > 0 gültig.
  const tiers = S.array(S.object({
    minQty: S.integer({ min: 1 }),
    price: S.number({ min: 0, check: (v) => (v > 0 ? null : 'Staffelpreis muss größer als 0 sein') }),
  }));

  // Produktprofil, roh und ohne Interpretation, so wie die Seite es zeigt.
  const PROFILE_SKU = S.object({
    skuId: S.string({ minLength: 1 }),
    attributes: S.array(nameValue),
    price: S.nullable(S.number({ min: 0 })),
    priceKind: S.oneOf(PRICE_KINDS),
    minOrder: S.integer({ min: 1 }),
    tiers,
    taxIncluded: S.nullable(S.boolean()),
    available: S.boolean(),
    image: nullableText,
  });
  // Lieferzeit (Tage) und Versandland nur, wenn die Quelle sie nennt.
  const deliveryDays = S.nullable(S.integer({ min: 0, max: 365 }));
  const DELIVERY = Object.freeze({ shipFrom: nullableText, minDays: deliveryDays, maxDays: deliveryDays });
  const DELIVERY_KEYS = Object.freeze(Object.keys(DELIVERY));
  const SHIPPING = S.object({
    amount: S.nullable(S.number({ min: 0 })),
    option: nullableText,
    currency: nullableText,
    shipTo: nullableText,
    perSku: S.boolean({ const: false }),
    ...DELIVERY,
  }, { optional: DELIVERY_KEYS });
  const PROFILE = S.object({
    id: itemId,
    title: S.string({ minLength: 1 }),
    images: S.array(S.string()),
    categoryPath: S.nullable(S.array(S.string())),
    props: S.array(nameValue),
    skus: S.array(PROFILE_SKU),
    selectedSkuId: nullableText,
    currency: nullableText,
    shipping: S.nullable(SHIPPING),
    related: S.array(S.object({
      id: itemId,
      title: S.string(),
      price: S.nullable(S.number({ min: 0 })),
      imageId: nullableText,
      module: S.string(),
    })),
    description: nullableText,
    comparisonMode: S.oneOf(['same', 'alternative']),
  }, {
    optional: ['comparisonMode'],
    check: (p) => {
      if (p.selectedSkuId !== null && Array.isArray(p.skus) && !p.skus.some((s) => s && s.skuId === p.selectedSkuId)) {
        return 'selectedSkuId nicht in skus';
      }
      return null;
    },
  });

  // Profil in einer Anfrage an den Dienst: wie PROFILE, mit Grenzen für Texte, Listen und
  // SKU-Dimensionen. Sie liegen weit über allem, was eine Artikelseite trägt; der Absender
  // kürzt, statt die Anfrage zu verlieren.
  const MAX_REQUEST_SKUS = 2000;
  const MAX_TITLE_CHARS = 1000;
  const MAX_REQUEST_NAME_CHARS = 200;
  const MAX_REQUEST_VALUE_CHARS = 1000;
  const MAX_REQUEST_SKU_DIMENSIONS = 20;
  const MAX_REQUEST_PROPS = 300;
  const MAX_REQUEST_LIST = 500;
  const MAX_REQUEST_DESCRIPTION_CHARS = 200000;
  const requestText = (maxLength) => S.nullable(S.string({ maxLength }));
  const requestNameValue = S.object({
    name: S.string({ maxLength: MAX_REQUEST_NAME_CHARS }),
    value: S.string({ maxLength: MAX_REQUEST_VALUE_CHARS }),
  });
  const requestSkuAttributes = S.array(requestNameValue, { maxItems: MAX_REQUEST_SKU_DIMENSIONS });
  const requestSkuId = S.string({ minLength: 1, maxLength: 100 });
  const REQUEST_PROFILE = S.extend(PROFILE, {
    title: S.string({ minLength: 1, maxLength: MAX_TITLE_CHARS }),
    images: S.array(S.string({ maxLength: 2000 }), { maxItems: MAX_REQUEST_LIST }),
    categoryPath: S.nullable(S.array(S.string({ maxLength: MAX_REQUEST_NAME_CHARS }), { maxItems: 20 })),
    props: S.array(requestNameValue, { maxItems: MAX_REQUEST_PROPS }),
    skus: S.array(S.extend(PROFILE_SKU, {
      skuId: requestSkuId,
      attributes: requestSkuAttributes,
      tiers: S.array(tiers.items, { maxItems: 50 }),
      image: requestText(2000),
    }), { maxItems: MAX_REQUEST_SKUS }),
    selectedSkuId: requestText(100),
    related: S.array(S.extend(PROFILE.properties.related.items, { title: S.string({ maxLength: MAX_TITLE_CHARS }) }), { maxItems: MAX_REQUEST_LIST }),
    description: requestText(MAX_REQUEST_DESCRIPTION_CHARS),
  });

  // Kandidat: ein gefundenes Angebot mit Rangmerkmalen.
  const RANK = S.object({
    categoryPrefix: S.integer({ min: 0 }),
    imageMatch: S.nullable(S.boolean()),
    tokenOverlap: S.nullable(S.number({ min: 0, max: 1 })),
    priceRatio: S.nullable(S.number({ min: 0 })),
    // Anzahl verschiedener Quellenlisten (Quelle, Begriff, Sortierung), in denen der Kandidat vorkam.
    hits: S.integer({ min: 1 }),
  }, { optional: ['hits'] });
  const CANDIDATE = S.object({
    id: itemId,
    kind: S.oneOf(CANDIDATE_KINDS),
    title: S.string(),
    price: S.nullable(S.number({ min: 0 })),
    currency: nullableText,
    shipping: S.nullable(S.number({ min: 0 })),
    categoryPath: S.nullable(S.array(S.string())),
    imageId: nullableText,
    url: nullableText,
    source: S.oneOf(CANDIDATE_SOURCES),
    sources: S.array(S.oneOf(CANDIDATE_SOURCES), { minItems: 1 }),
    seller: S.nullable(S.object({ orders: S.nullable(S.integer({ min: 0 })), rating: S.nullable(S.number({ min: 0 })) })),
    rank: RANK,
    // Angebots-SKU eines Kombi-Knallers: gehört zum Angebotsschlüssel; null, wenn die Karte
    // keine belegt. Normale Angebote: immer null.
    offerSku: nullableText,
    // Quelle der Beobachtung, aus der Preis, Währung und Versand stammen; null ohne Preis.
    // Bestimmt, ob ein Preis ein geteilter Stand ist.
    priceSource: S.nullable(S.oneOf(CANDIDATE_SOURCES)),
  }, {
    optional: ['offerSku', 'priceSource'],
    check: (c) => (Array.isArray(c.sources) && !c.sources.includes(c.source) ? 'source fehlt in sources' : null),
  });

  // ---------------------------------------------------------------------------
  // Gemeinsame Angebotsdatenbank. Die Erweiterung schickt nur Kombi-Knaller (kind "bundle"),
  // Angebote und Angebotsstände, nie Nutzungsfelder (firstSeen, lastSeen, seenCount zählt der
  // Dienst selbst), nie Absender, Seite, Sitzung oder Suchbegriff des Nutzers: die Objekte
  // sind streng, jedes andere Feld ist ein Fehler. Zeitpunkte höchstens auf die Stunde genau.

  const CATALOG_PATHS = Object.freeze({ OFFERS: '/offers', DETAILS: '/offers/details', PRODUCTS: '/offers/products', SEARCH: '/offers/search', SIMILAR: '/offers/similar' });
  const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/;
  // Formgrenzen des Angebotsdatensatzes und der Kombi-Knaller-Suche. Keine Parameter: sie legen
  // die Form fest, nicht das Verhalten, und müssen im lokalen Speicher und in der gemeinsamen
  // Datenbank gleich sein.
  const OFFER_RECORD_LIMITS = Object.freeze({
    titleMax: 200,
    pathMax: 300,
    termMax: 300, // je Suchbegriff
    categoryLevelsMax: 10,
    categoryNameMax: 100,
    // Vektorsuche /offers/similar: kürzere Texte tragen keine Bedeutung, die einen bezahlten
    // Aufruf lohnt; in chinesischer, japanischer oder koreanischer Schrift trägt schon ein
    // Zeichen ein Wort („包“ Tasche, „耳机“ Kopfhörer).
    similarTextMin: 3,
    similarTextMax: 200,
    similarMax: 20,
  });
  const L = OFFER_RECORD_LIMITS;
  // Pfad der Kombi-Knaller-Seite, bereinigt: beginnt mit genau einem "/", ohne "//" und "\",
  // ohne Leerraum, Steuerzeichen, Abfrage und Anker. new URL(path, origin) bleibt damit immer
  // auf origin; "//host/x" und "/\host/x" zeigten sonst auf einen fremden Host.
  const BUNDLE_PATH_PATTERN = /^(?!.*\/\/)\/[^\s?#\\\u0000-\u001f\u007f-\u009f]*$/;
  const noControl = (text) => (CONTROL_CHARS.test(text) ? 'Steuerzeichen' : null);
  const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
  const plainText = (max) => S.string({ minLength: 1, maxLength: max, check: noControl });
  const currencyCode = S.string({ pattern: /^[A-Z]{3}$/ });
  const shipToCode = S.string({ pattern: /^[A-Z]{2}$/ });
  const hourStamp = S.integer({ min: 0, check: (t) => (t % HOUR === 0 ? null : 'Zeitpunkt feiner als eine Stunde') });
  const dayStamp = S.integer({ min: 0, check: (t) => (t % DAY === 0 ? null : 'Zeitpunkt feiner als ein Tag') });
  const sharedCategoryPath = S.nullable(S.array(plainText(L.categoryNameMax), { minItems: 1, maxItems: L.categoryLevelsMax }));
  const bundleSku = S.string({ pattern: /^[\w-]{1,64}$/ });
  const imageIdText = S.string({ pattern: /^[A-Za-z0-9]{8,64}$/ });
  // Die Artikelnummer steht in key; productIds=<id>:<sku> lässt sich daraus bauen.
  const bundlePath = S.string({ maxLength: L.pathMax, pattern: BUNDLE_PATH_PATTERN });
  const bundleKeyProblem = (r) => (r.key !== `${r.id}:bundle${r.sku ? `:${r.sku}` : ''}` ? 'key passt nicht zu id und sku' : null);

  // Alle Preise eines geteilten Angebotsstands (SKUs, Staffeln, Versand, Seitenmodule).
  function profilePrices(profile) {
    const out = [];
    for (const sku of profile.skus || []) {
      if (sku && typeof sku.price === 'number') out.push(sku.price);
      for (const tier of (sku && sku.tiers) || []) if (tier && typeof tier.price === 'number') out.push(tier.price);
    }
    if (profile.shipping && typeof profile.shipping.amount === 'number') out.push(profile.shipping.amount);
    for (const r of profile.related || []) if (r && typeof r.price === 'number') out.push(r.price);
    return out;
  }

  // Gespeicherter Angebotsdatensatz (publicBundle in offer-records.js): firstSeen, lastSeen und
  // seenCount setzt der Speicher. Die Suchantwort liefert eine gröbere Form (CATALOG_OFFER).
  const OFFER_RECORD = S.object({
    key: S.string({ minLength: 1, maxLength: 100 }),
    id: itemId,
    kind: S.oneOf(CANDIDATE_KINDS),
    sku: S.nullable(bundleSku),
    title: plainText(L.titleMax),
    price: S.nullable(S.number({ min: 0 })),
    currency: S.nullable(currencyCode),
    shipping: S.nullable(S.number({ min: 0 })),
    categoryPath: sharedCategoryPath,
    imageId: S.nullable(imageIdText),
    path: S.nullable(bundlePath),
    firstSeen: hourStamp,
    lastSeen: hourStamp,
    seenCount: S.integer({ min: 1 }),
    gone: S.boolean(),
  }, { check: (r) => (r.kind === 'bundle' ? bundleKeyProblem(r) : null) });

  /**
   * Schemas der gemeinsamen Datenbank zu den wirksamen Parametern (Paketgröße, Preisgrenzen,
   * Such- und Abfragegrenzen). Jede Seite prüft gegen ihre eigenen Parameter, nicht still
   * gegen die Standardwerte.
   */
  function buildCatalogSchemas(params) {
    const p = { ...DEFAULT_SEARCH_PARAMS, ...params };
    const sharedAmount = S.number({ min: 0, max: p.sharePriceMax });
    // Preis > 0 und mindestens sharePriceMin: winzige Preise stünden sonst in jeder Suche vorn.
    const sharedPrice = S.number({ min: p.sharePriceMin, max: p.sharePriceMax });
    const searchTerm = S.string({ minLength: 1, maxLength: 120, check: (s) => !s.trim() ? 'leer' : noControl(s) });

    // Sendevertrag eines Kombi-Knallers (OFFER_RECORD ohne firstSeen, lastSeen, seenCount).
    // gone: true nur nach belegter Lesung; der Dienst merkt es nur als Zustand eines schon
    // bekannten Datensatzes (Anzeige „evtl. nicht mehr verfügbar“).
    const SHARE_BUNDLE = S.object({
      key: S.string({ minLength: 1, maxLength: 100 }),
      id: itemId,
      kind: S.string({ const: 'bundle' }),
      sku: S.nullable(bundleSku),
      title: plainText(L.titleMax),
      price: sharedPrice,
      currency: currencyCode,
      shipping: S.nullable(sharedAmount),
      categoryPath: sharedCategoryPath,
      imageId: S.nullable(imageIdText),
      path: S.nullable(bundlePath),
      gone: S.boolean(),
      searchTerm,
    }, { check: bundleKeyProblem, optional: ['searchTerm'] });

    // Sendevertrag eines Angebotsstands: Profil des Angebots, wie die Seite es gezeigt hat, mit
    // den Grenzen der Anfragen (REQUEST_PROFILE). seenAt auf die Stunde.
    const SHARE_DETAILS = S.object({
      id: itemId,
      currency: currencyCode,
      shipTo: S.nullable(shipToCode),
      profile: REQUEST_PROFILE,
      seenAt: hourStamp,
    }, {
      check: (d) => {
        const prof = d.profile;
        if (!prof || typeof prof !== 'object') return null; // meldet schon die Feldprüfung
        if (prof.id !== d.id) return 'profile.id passt nicht zu id';
        if (typeof prof.title === 'string' && CONTROL_CHARS.test(prof.title)) return 'profile.title mit Steuerzeichen';
        if (prof.currency !== null && prof.currency !== undefined && prof.currency !== d.currency) return 'profile.currency passt nicht zu currency';
        const prices = profilePrices(prof);
        if (prices.some((v) => v > p.sharePriceMax)) return `Preis über ${p.sharePriceMax}`;
        if (prices.some((v) => v > 0 && v < p.sharePriceMin)) return `Preis unter ${p.sharePriceMin}`;
        return null;
      },
    });

    // POST /offers, /offers/products, /offers/details. Antwort: stored = geschrieben,
    // ignored = gültig, aber nicht übernommen (etwa gone für einen unbekannten Datensatz,
    // zweite Sendung derselben Stunde, unplausibel niedriger Preis, veralteter Stand).
    const packet = (items) => S.array(items, { minItems: 1, maxItems: p.sharePacketSize });
    const SHARE_OFFER = S.object({
      id: itemId, title: plainText(300), price: S.nullable(S.number({ min: p.sharePriceMin, max: p.sharePriceMax })),
      currency: currencyCode, shipTo: shipToCode, seenAt: hourStamp,
      categoryPath: sharedCategoryPath, imageId: S.nullable(imageIdText), searchTerm,
    }, { optional: ['searchTerm'] });
    const PRODUCTS_PUT_REQUEST = S.object({ offers: packet(SHARE_OFFER) });
    const OFFERS_PUT_REQUEST = S.object({ offers: packet(SHARE_BUNDLE) });
    const OFFERS_DETAILS_PUT_REQUEST = S.object({ details: packet(SHARE_DETAILS) });

    // Datensatz aus /offers/search: ohne firstSeen und seenCount, lastSeen nur auf den Tag
    // (UTC-Tagesbeginn). Lesende erfahren nicht, wann oder wie oft andere Teilnehmer einen
    // Kombi-Knaller gesehen haben. gone: gemeldet weggefallen (Zustand, kein Ausblenden).
    const CATALOG_OFFER = S.object({
      key: S.string({ minLength: 1, maxLength: 100 }),
      id: itemId,
      kind: S.string({ const: 'bundle' }),
      sku: S.nullable(bundleSku),
      title: plainText(L.titleMax),
      price: S.number({ min: 0 }),
      currency: currencyCode,
      shipping: S.nullable(S.number({ min: 0 })),
      categoryPath: sharedCategoryPath,
      imageId: S.nullable(imageIdText),
      path: S.nullable(bundlePath),
      lastSeen: dayStamp,
      gone: S.boolean(),
    }, { check: bundleKeyProblem });

    // GET /offers/search?q=…&q=…&category=…&category=…&currency=…&limit=…: Suchbegriffe (je
    // Begriff alle Wörter, bei weniger als localBundleOrFallbackMin Treffern ODER; höchstens
    // bundleSearchWordsMax verschiedene Wörter zählen), Kategoriepfad von oben (das Präfix ordnet
    // und findet auch ohne gemeinsames Wort), optional nur eine Währung. Kein Preisfilter.
    // Begriffe werden nicht gemerkt.
    const CATALOG_SEARCH_QUERY = S.object({
      terms: S.array(plainText(L.termMax), { maxItems: p.localTermsMax }),
      categoryPath: sharedCategoryPath,
      currency: S.nullable(currencyCode),
      limit: S.nullable(S.integer({ min: 1, max: p.localBundleSearchMax })),
    }, { check: (q) => (Array.isArray(q.terms) && !q.terms.length && !q.categoryPath ? 'q oder category nötig' : null) });
    const CATALOG_SEARCH_RESPONSE = S.object({
      live: S.boolean({ const: true }),
      offers: S.array(CATALOG_OFFER, { maxItems: p.localBundleSearchMax }),
    });

    // GET /offers/similar?q=…&currency=…&limit=…: Vektorsuche über die gemeinsamen
    // Kombi-Knaller. Eigener Pfad statt neuer Felder in /offers/search: dort liefe ein neues
    // Feld bei einem älteren Dienst in 400, der neue Pfad läuft in 404 (= leer). Die Währung ist
    // Pflicht, weil die Suche je Währung läuft. Der Text wird nicht gemerkt.
    const CATALOG_SIMILAR_QUERY = S.object({
      q: S.string({
        minLength: 1, maxLength: L.similarTextMax,
        check: (t) => (t !== t.trim() ? 'Leerraum am Rand'
          : t.length < L.similarTextMin && !CJK.test(t) ? `kürzer als ${L.similarTextMin} Zeichen` : noControl(t)),
      }),
      currency: currencyCode,
      limit: S.integer({ min: 1, max: L.similarMax }),
    });
    // Dieselben Datensätze wie /offers/search, nach Ähnlichkeit geordnet. Ist die Vektorsuche
    // aus, antwortet der Dienst { live: false, reason } wie ein abgeschalteter Katalog; das
    // fängt der Leseweg vor der Schemaprüfung ab.
    const CATALOG_SIMILAR_RESPONSE = S.object({
      live: S.boolean({ const: true }),
      offers: S.array(CATALOG_OFFER, { maxItems: L.similarMax }),
    });

    // GET /offers/details?id=…&id=…&currency=…&shipTo=…: geteilte Angebotsstände, ein
    // Vorschlag und kein Beleg.
    const CATALOG_DETAILS_QUERY = S.object({
      ids: S.array(itemId, {
        minItems: 1, maxItems: p.catalogDetailsGetMax,
        check: (list) => (new Set(list).size !== list.length ? 'doppelte Artikelnummer' : null),
      }),
      currency: currencyCode,
      shipTo: S.nullable(shipToCode),
    });
    const CATALOG_DETAILS_RESPONSE = S.object({
      live: S.boolean({ const: true }),
      details: S.array(SHARE_DETAILS, { maxItems: p.catalogDetailsGetMax }),
    });

    return Object.freeze({
      SHARE_BUNDLE, SHARE_DETAILS, SHARE_OFFER, PRODUCTS_PUT_REQUEST, OFFERS_PUT_REQUEST, OFFERS_DETAILS_PUT_REQUEST,
      CATALOG_OFFER, CATALOG_SEARCH_QUERY, CATALOG_SEARCH_RESPONSE, CATALOG_DETAILS_QUERY, CATALOG_DETAILS_RESPONSE,
      CATALOG_SIMILAR_QUERY, CATALOG_SIMILAR_RESPONSE,
    });
  }

  const DEFAULT_CATALOG_SCHEMAS = buildCatalogSchemas(DEFAULT_SEARCH_PARAMS);
  const catalogSchemaCache = new WeakMap();

  // Ein Satz mit den Standardwerten dieser Datei (auch ein größerer mit weiteren Parametern)
  // baut dieselben Schemas; er bekommt die schon gebauten.
  const PARAM_KEYS = Object.freeze(Object.keys(DEFAULT_SEARCH_PARAMS));
  const hasDefaultValues = (params) => PARAM_KEYS.every((k) => !(k in params) || params[k] === DEFAULT_SEARCH_PARAMS[k]);

  /** Schemas der gemeinsamen Datenbank zu params (je Parameterobjekt einmal gebaut). */
  function catalogSchemas(params) {
    if (!params || params === DEFAULT_SEARCH_PARAMS || typeof params !== 'object') return DEFAULT_CATALOG_SCHEMAS;
    if (!catalogSchemaCache.has(params)) {
      catalogSchemaCache.set(params, hasDefaultValues(params) ? DEFAULT_CATALOG_SCHEMAS : buildCatalogSchemas(params));
    }
    return catalogSchemaCache.get(params);
  }

  const SCHEMAS = Object.freeze({ PROFILE_SKU, SHIPPING, PROFILE, RANK, CANDIDATE, OFFER_RECORD });

  // ---------------------------------------------------------------------------
  // Normalisierung. Für jeden Text gleich: Unicode-Form, Groß/Klein, Dezimalkomma zwischen
  // Ziffern, Trennzeichen zwischen Buchstaben und Ziffern, Leerraum. Keine Umrechnung, keine
  // Ähnlichkeit.

  const SEPARATOR = '[\\s\\-_\\u2010-\\u2015\\u00b7]+';
  const LETTER_DIGIT = new RegExp(`(\\p{L})${SEPARATOR}(?=\\p{N})`, 'gu');
  const DIGIT_LETTER = new RegExp(`(\\p{N})${SEPARATOR}(?=\\p{L})`, 'gu');
  const DECIMAL_COMMA = /(\p{N}),(?=\p{N})/gu;

  // glue: was an die Stelle eines entfernten Trennzeichens zwischen Buchstabe und Ziffer tritt
  // ('' im normalen Text, eine Marke, wenn die Wortgrenze erhalten bleiben soll).
  function normalizeWith(text, glue) {
    if (text === null || text === undefined) return '';
    return String(text)
      .normalize('NFKC')
      .toLowerCase()
      .replace(DECIMAL_COMMA, '$1.')
      .replace(LETTER_DIGIT, `$1${glue}`)
      .replace(DIGIT_LETTER, `$1${glue}`)
      .replace(/\s+/g, ' ')
      .trim();
  }

  function normalizeText(text) {
    return normalizeWith(text, '');
  }

  /**
   * Bildkennung (Feld imageId der Profile und Angebote) aus einer AliExpress-Bildadresse
   * ("S6a5d…p"), sonst null. Hier statt im Seitenleser, weil Erweiterung und Dienst dieselbe
   * Kennung bilden müssen.
   */
  function imageId(url) {
    const m = String(url ?? '').match(/\/kf\/((?:[SHUA][0-9a-f]{32}[0-9a-z]?)|(?:HTB[0-9A-Za-z]{20,40}))(?=[./_])/i);
    return m ? m[1] : null;
  }

  /**
   * Eigenschaften in Reihenfolge, solange Name + Wert (Zeichen) zusammen in maxChars passen.
   * Eine zu lange Eigenschaft wird ausgelassen, die folgenden werden weiter gesammelt. Gleiche
   * Zählweise für Produktprofil und Anfragen an den Dienst.
   */
  function propsWithinBudget(props, maxChars) {
    let budget = maxChars;
    const out = [];
    for (const { name, value } of props || []) {
      const size = String(name).length + String(value).length;
      if (size > budget) continue;
      budget -= size;
      out.push({ name, value });
    }
    return out;
  }

  // Suchdokumente: Steuer- und Trennzeichen werden Leerzeichen; unsichtbare Formatzeichen
  // (weiches Trennzeichen, Zero-Width, Richtungsmarken, BOM) fallen weg, damit "Ka\u00adbel"
  // und "Kabel" gleich bleiben. Längere Texte werden nicht eingebettet.
  const MAX_DOCUMENT_CHARS = 2000;
  const DOCUMENT_CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;
  const DOCUMENT_FORMAT = /[\u00ad\u200b-\u200f\u2060-\u2064\ufeff]/g;

  /** Text wie im Suchdokument normalisiert; '' bei fehlendem oder leerem Wert. */
  function normalizeDocumentText(value) {
    if (typeof value !== 'string') return '';
    return value.normalize('NFKC').replace(DOCUMENT_CONTROL, ' ').replace(DOCUMENT_FORMAT, '').replace(/\s+/gu, ' ').trim();
  }

  // ---------------------------------------------------------------------------
  // Parametersatz: Standard plus Überschreibungen, geprüft und eingefroren. Unbekannte Namen
  // und Werte eines anderen Typs gelten nicht; verletzt ein Satz eine Regel, gelten für die
  // betroffenen Namen die Standardwerte. errors nennt jede Abweichung.

  const plainObject = (x) => Boolean(x) && typeof x === 'object' && !Array.isArray(x);
  const sameType = (value, fallback) => {
    if (Array.isArray(fallback)) return Array.isArray(value);
    if (plainObject(fallback)) return plainObject(value);
    if (typeof fallback === 'number') return typeof value === 'number' && Number.isFinite(value);
    return typeof value === typeof fallback;
  };

  /**
   * Geprüfter, eingefrorener Parametersatz aus defaults und overrides (Objekt oder nichts).
   * rules: [[Namen, Prüfung (p, Namen) → verletzte Namen, Text, Beziehung]]. Einzelwerte fallen
   * allein auf den Standard zurück, bei einer verletzten Beziehung alle überschriebenen Namen
   * der Regel. Rückgabe { params, errors: [Text] }. Sind die Standardwerte selbst ungültig,
   * wirft es.
   */
  function checkedParams(defaults, rules, overrides) {
    const errors = [];
    const p = { ...defaults };
    for (const [key, value] of Object.entries(plainObject(overrides) ? overrides : {})) {
      if (!(key in defaults)) { errors.push(`${key}: unbekannter Parameter`); continue; }
      if (value === undefined) continue;
      if (!sameType(value, defaults[key])) { errors.push(`${key}: Typ ungültig`); continue; }
      p[key] = value;
    }
    for (const [keys, broken, text, relation] of rules) {
      const bad = broken(p, keys);
      if (!bad.length) continue;
      const reset = (relation ? keys : bad).filter((k) => p[k] !== defaults[k]);
      if (!reset.length) throw new Error(`DEFAULT_SEARCH_PARAMS: ${bad.join(', ')}: ${text}`);
      for (const key of reset) {
        errors.push(`${key}: ${text}`);
        p[key] = defaults[key];
      }
      if (broken(p, keys).length) throw new Error(`DEFAULT_SEARCH_PARAMS: ${keys.join(', ')}: ${text}`);
    }
    return { params: Object.freeze(p), errors };
  }

  /** Parametersatz aus DEFAULT_SEARCH_PARAMS und overrides; Rückgabe { params, errors }. */
  function searchParams(overrides) {
    return checkedParams(DEFAULT_SEARCH_PARAMS, [], overrides);
  }

  // ---------------------------------------------------------------------------
  // Abfrageparameter der gemeinsamen Datenbank (GET). Eine Quelle für die Namen: die
  // Erweiterung baut die Adresse mit catalog*String, der Dienst liest sie mit readCatalog*.
  // Listen sind wiederholte Parameter in ihrer Reihenfolge (Kategoriepfad von oben).

  const CATALOG_SEARCH_PARAMS = Object.freeze({ terms: 'q', categoryPath: 'category', currency: 'currency', limit: 'limit' });
  const CATALOG_DETAILS_PARAMS = Object.freeze({ ids: 'id', currency: 'currency', shipTo: 'shipTo' });
  const CATALOG_SIMILAR_PARAMS = Object.freeze({ q: 'q', currency: 'currency', limit: 'limit' });

  function queryString(query, names) {
    const out = new URLSearchParams();
    for (const [field, name] of Object.entries(names)) {
      const value = query ? query[field] : null;
      if (value === null || value === undefined) continue;
      for (const v of Array.isArray(value) ? value : [value]) out.append(name, String(v));
    }
    return out.toString();
  }

  // Suchteil (Text mit oder ohne "?", oder URLSearchParams) → { names → Werte }, unbekannte
  // Namen und mehrfach genannte Einzelwerte als Fehler.
  function readQuery(search, names, lists) {
    const params = typeof search === 'string' || search === undefined || search === null ? new URLSearchParams(search || '') : search;
    const known = new Set(Object.values(names));
    const errors = [];
    for (const key of new Set(params.keys())) if (!known.has(key)) errors.push(`$.${key}: unbekannter Parameter`);
    const out = {};
    for (const [field, name] of Object.entries(names)) {
      const values = params.getAll(name);
      if (lists.includes(field)) { out[field] = values; continue; }
      if (values.length > 1) errors.push(`$.${name}: mehrfach`);
      out[field] = values.length ? values[0] : null;
    }
    return { out, errors };
  }

  /** Abfrage { terms, categoryPath, currency, limit } → Suchteil der Adresse (ohne "?"). */
  function catalogSearchString(query) {
    return queryString(query, CATALOG_SEARCH_PARAMS);
  }

  /** Suchteil → { ok, query, errors }; query entspricht CATALOG_SEARCH_QUERY (zu params). */
  function readCatalogSearch(search, params = null) {
    const { out, errors } = readQuery(search, CATALOG_SEARCH_PARAMS, ['terms', 'categoryPath']);
    let limit = null;
    if (out.limit !== null) {
      if (/^\d{1,4}$/.test(out.limit)) limit = Number(out.limit);
      else errors.push('$.limit: ganze Zahl erwartet');
    }
    const query = { terms: out.terms, categoryPath: out.categoryPath.length ? out.categoryPath : null, currency: out.currency, limit };
    if (!errors.length) errors.push(...validate(catalogSchemas(params).CATALOG_SEARCH_QUERY, query).errors);
    return { ok: !errors.length, query, errors };
  }

  /** Abfrage { ids, currency, shipTo } → Suchteil der Adresse (ohne "?"). */
  function catalogDetailsString(query) {
    return queryString(query, CATALOG_DETAILS_PARAMS);
  }

  /** Suchteil → { ok, query, errors }; query entspricht CATALOG_DETAILS_QUERY (zu params). */
  function readCatalogDetails(search, params = null) {
    const { out, errors } = readQuery(search, CATALOG_DETAILS_PARAMS, ['ids']);
    const query = { ids: out.ids, currency: out.currency, shipTo: out.shipTo };
    if (!errors.length) errors.push(...validate(catalogSchemas(params).CATALOG_DETAILS_QUERY, query).errors);
    return { ok: !errors.length, query, errors };
  }

  /** Abfrage { q, currency, limit } → Suchteil der Adresse (ohne "?"). */
  function catalogSimilarString(query) {
    return queryString(query, CATALOG_SIMILAR_PARAMS);
  }

  /**
   * Suchteil → { ok, query, errors }; query entspricht CATALOG_SIMILAR_QUERY (zu params). Der
   * Text wird getrimmt, ohne limit gilt die Höchstzahl.
   */
  function readCatalogSimilar(search, params = null) {
    const { out, errors } = readQuery(search, CATALOG_SIMILAR_PARAMS, []);
    let limit = L.similarMax;
    if (out.limit !== null) {
      if (/^\d{1,4}$/.test(out.limit)) limit = Number(out.limit);
      else errors.push('$.limit: ganze Zahl erwartet');
    }
    const query = { q: out.q === null ? null : out.q.trim(), currency: out.currency, limit };
    if (!errors.length) errors.push(...validate(catalogSchemas(params).CATALOG_SIMILAR_QUERY, query).errors);
    return { ok: !errors.length, query, errors };
  }

  // ---------------------------------------------------------------------------

  // Bausteine für Verträge, die auf diesen aufbauen, ohne sie neu zu definieren.
  const CONTRACT_PARTS = Object.freeze({
    MINUTE, HOUR, DAY,
    itemId, nullableText, nameValue, tiers, DELIVERY, DELIVERY_KEYS,
    MAX_REQUEST_SKUS, MAX_TITLE_CHARS, MAX_REQUEST_NAME_CHARS, MAX_REQUEST_VALUE_CHARS,
    MAX_REQUEST_SKU_DIMENSIONS, MAX_REQUEST_PROPS, MAX_REQUEST_LIST, MAX_REQUEST_DESCRIPTION_CHARS,
    requestText, requestNameValue, requestSkuAttributes, requestSkuId, REQUEST_PROFILE,
    DECIMAL_COMMA, normalizeWith, checkedParams,
  });

  const api = Object.freeze({
    PRICE_KINDS, COMPARABLE_PRICE_KINDS, CANDIDATE_KINDS, CANDIDATE_SOURCES, REQUEST_PURPOSES, V2_REASONS,
    DEFAULT_SEARCH_PARAMS, searchParams,
    SCHEMAS, schema: S, validate, stripUnknown, toJsonSchema,
    normalizeText, imageId, propsWithinBudget, normalizeDocumentText, MAX_DOCUMENT_CHARS,
    CATALOG_PATHS, CATALOG_SEARCH_PARAMS, CATALOG_DETAILS_PARAMS, CATALOG_SIMILAR_PARAMS, OFFER_RECORD_LIMITS, BUNDLE_PATH_PATTERN,
    catalogSchemas, catalogSearchString, readCatalogSearch, catalogDetailsString, readCatalogDetails,
    catalogSimilarString, readCatalogSimilar,
    CONTRACT_PARTS,
  });

  root.NOCHBILLIGER_CONTRACTS = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
