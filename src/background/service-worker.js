// Dienst im Hintergrund: hält die Einstellungen, zeigt den Zustand am Symbol,
// legt mitgelesene Angebote nur mit „Teilen“ in den Postausgang (offer-store.js) und
// vermittelt, was das Panel des Preisvergleichs nach außen braucht: Suchdienst
// (SEARCH_SERVICE_URL, compare.js), nachgelesene Angebotsseiten (store-v2.js),
// Teilen (share-v2.js) und Abrufplaner (fetch-planner.js). Die Links der Treffer
// kommen fertig mit der Antwort des Suchdienstes; einen eigenen Link-Abruf gibt es nicht.
// Öffnet für „Billiger finden“ der Kombi-Seiten die Artikelseite und merkt dem neuen
// Tab einmalig, dass er den Preisvergleich starten soll (OPEN_COMPARE, TAKE_COMPARE).
// Kein DOM-Zugriff — Lesen und Ausblenden macht das Skript im Seitenkontext.
// Geschaltet wird im Popup (Klick aufs Symbol). Die offenen AliExpress-Seiten
// folgen sofort über chrome.storage; nur ein Tab ohne laufendes Skript wird
// neu geladen. Hauptschalter (SETTINGS.active) aus: nichts mitlesen, nichts teilen,
// keine Diagnose und kein Abruf der Konfiguration beim Suchdienst.
// Die Erlaubnis zum Speichern ist nach der Installation aus (SETTINGS.saveOffers); die
// Willkommensseite src/welcome/ fragt danach. Ohne Erlaubnis geht nichts, was von besuchten Seiten
// stammt, an unsere Dienste: kein Preisvergleich, kein Teilen, keine Diagnose, keine Zählungen
// und Alarme. Nur die Konfiguration (/config, ohne Nutzerdaten) wird weiter abgeholt.

if (typeof importScripts === 'function' && !globalThis.NOCHBILLIGER_SHARED) {
  importScripts('../shared/messages.js', '../shared/i18n.js');
  // Ruheseiten (Warenkorb, Kasse, Konto …): dieselbe Liste wie im Seitenskript.
  try {
    importScripts('../content/popup-detect.js');
  } catch (err) {
    console.error('[Zack billiger] Ruheseiten nicht geladen:', err);
  }
  // Konfiguration des Suchdienstes (Not-Aus und Regeln der Seitenfunktionen, Flottensteuerung):
  // eigener Block, damit sie auch ankommt, wenn der Abrufplaner nicht lädt.
  try {
    importScripts('../shared/fetch-contracts.js', './fetch-remote.js');
  } catch (err) {
    console.error('[Zack billiger] Konfigurationsabruf nicht geladen:', err);
  }
  try {
    importScripts('../shared/fetch-plan.js', './fetch-store-db.js', './fetch-planner.js');
  } catch (err) {
    console.error('[Zack billiger] Abrufplaner nicht geladen:', err);
  }
  // Preisvergleich und Speicher: Verträge, Speicher, Aufruf des Suchdienstes. Getrennt
  // geladen: scheitert er, laufen Einstellungen, Symbol und Abrufplaner weiter
  // (V2_* antworten dann ok: false).
  try {
    importScripts('../shared/extension-contracts.js', '../shared/compare-contracts.js', '../shared/offer-records.js', '../shared/offer-store.js', './store-v2.js', './compare.js', './share-v2.js');
  } catch (err) {
    console.error('Zack billiger: Suchkern nicht geladen', err);
  }
  // Parser-Version für die Schlüssel der Abruf-Speicher (fetch-store-db.js).
  // Abgesichert: fehlt etwas davon, arbeitet nur der Speicher nicht, der Dienst läuft.
  try {
    importScripts('../shared/page-profile.js', '../shared/offer-reading.js', '../shared/fetch-classify.js');
  } catch (err) {
    console.error('[Zack billiger] fetch-classify.js nicht geladen:', err);
  }
}

const { MESSAGES, STORAGE_KEY, SETTINGS, SEARCH_SERVICE_URL, DIAGNOSE, SIGNALS, hasSharingPermission, sharingPermissions, submittedSearchTerm } = globalThis.NOCHBILLIGER_SHARED;
const ALIEXPRESS_URL = /^https:\/\/([a-z0-9-]+\.)*aliexpress\.com\//i;
// Abrufe bei AliExpress (Abstand, Budget, Sperrzustand, gemerkte Suchen) gibt
// allein der Abrufplaner frei: fetch-planner.js, docs/browsersuche-vertrag.md.

// Pflege des Postausgangs (Fristen) höchstens so oft.
const PRUNE_EVERY_MS = 60 * 60 * 1000;
// Datenbank des früheren Suchkerns; gelöscht, damit keine Altdaten bleiben.
const OLD_OFFER_DB = 'akk-offers';
// Gespeicherte Werte, die es nicht mehr gibt: eigener Pop-up-Schalter (jetzt
// Teil von cleanMode, wird vorher übernommen), die Weiche zwischen altem und neuem Suchkern und
// die an der Kasse gelernten Einfuhrabgaben und der gemerkte Choice-Warenkorb des früheren
// „Preis mit Versand“ und die Kategorien der Kombi-Seiten, aus denen die Kombi-Leiste früher
// selbst nachlud, und die gemerkte Abwahl der früheren Warenkorb-Auswahl.
const OLD_STORAGE_KEYS = ['blockPopups', 'searchCoreOverride', 'importCharges', 'choiceCart', 'bundleTabs', 'cartSelection', 'cartSelectAll'];

// ------------------------------------------------------------ Diagnose (Entwicklung)

// Schritte des Abrufplaners sammeln und gebündelt an SEARCH_SERVICE_URL/log
// schicken (nur mit DIAGNOSE). Je Eintrag: ev, run, t (Zeitpunkt), Daten.
const DIAG_FLUSH_MS = 400;
let diagnoseOn = DIAGNOSE; // Tests schalten es ab (_test.diagnose)
let signalsOn = SIGNALS; // Tests schalten es bei Bedarf zu (_test.signals)
let diagBuffer = [];
let diagTimer = null;
// Hauptschalter und Zustimmung, zwischengespeichert für die synchrone Diagnose; Quelle ist
// chrome.storage. Bis zum ersten Lesen gilt: keine Zustimmung.
let mainActive = true;
let consentOn = false;

function diag(run, ev, data = {}) {
  if (!diagnoseOn || !mainActive || !consentOn || !SEARCH_SERVICE_URL) return;
  const event = { run: String(run || ''), at: Date.now(), ...data, ev };
  console.debug('[Zack billiger]', ev, event);
  diagBuffer.push(event);
  if (!diagTimer) diagTimer = setTimeout(flushDiag, DIAG_FLUSH_MS);
}

async function flushDiag() {
  diagTimer = null;
  const events = diagBuffer;
  diagBuffer = [];
  // Inzwischen widerrufen: Gesammeltes verwerfen.
  if (!(await hasConsent())) return;
  // Je Durchlauf eine Anfrage: der Dienst ordnet sie über run zu.
  const byRun = new Map();
  for (const e of events) {
    if (!byRun.has(e.run)) byRun.set(e.run, []);
    byRun.get(e.run).push(e);
  }
  // /log accepts at most 200 events / 512 KB. Large v2 pools must not
  // silently lose their tail; keep packets below both limits.
  const packets = [];
  for (const [run, list] of byRun) {
    let batch = [], bytes = 0;
    for (const event of list) {
      const size = new TextEncoder().encode(JSON.stringify(event)).length;
      if (batch.length && (batch.length >= 100 || bytes + size > 128 * 1024)) {
        packets.push({ run, events: batch }); batch = []; bytes = 0;
      }
      batch.push(event); bytes += size;
    }
    if (batch.length) packets.push({ run, events: batch });
  }
  await Promise.all(packets.map(packet => fetch(`${SEARCH_SERVICE_URL}/log`, {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(packet), credentials: 'omit', signal: AbortSignal.timeout(5000),
  }).catch(() => {})));
}

// ------------------------------------------------------------ Einstellungen und Symbol

function iconSet(state) {
  const sizes = [16, 32, 48, 128];
  return Object.fromEntries(sizes.map((size) => [size, `/assets/icons/icon-${state}-${size}.png`]));
}

async function readSettings() {
  return chrome.storage.local.get({ ...SETTINGS });
}

async function readEnabled() {
  return (await readSettings())[STORAGE_KEY];
}

/** Hauptschalter an? */
async function isActive() {
  mainActive = (await chrome.storage.local.get({ active: SETTINGS.active })).active !== false;
  return mainActive;
}

/**
 * Zustimmung: Hauptschalter an und „Teilen“ an. Bedingung für alles, was Daten besuchter Seiten
 * an unsere Dienste schickt (Preisvergleich, Diagnose, Zählungen, Teilen).
 */
async function hasConsent() {
  const s = await chrome.storage.local.get({ active: SETTINGS.active, saveOffers: SETTINGS.saveOffers });
  mainActive = s.active !== false;
  consentOn = mainActive && s.saveOffers === true && (await hasSharingPermission());
  return consentOn;
}

/** Zustimmung weg: Gesammeltes der Diagnose verwerfen, laufende Preisvergleiche abbrechen. */
function revokeConsent() {
  consentOn = false;
  diagBuffer = [];
  clearTimeout(diagTimer);
  diagTimer = null;
  abortCompares();
}

/** Symbol und Tooltip an die Einstellungen anpassen. */
async function showState(settings) {
  const { message: t } = globalThis.NOCHBILLIGER_I18N || require('../shared/i18n.js');
  const { active, enabled } = settings;
  const on = active !== false;
  await chrome.action.setIcon({ path: iconSet(on && enabled ? 'on' : 'off') });
  await chrome.action.setTitle({
    title: (on ? [
      t('brand'),
      enabled ? t('actionBundleOff') : t('actionBundleOn'),
      settings.saveOffers ? t('actionSharingOn') : t('actionSharingOff'),
    ] : [t('brand'), t('actionOff')]).join('\n'),
  });
  if (!on || !enabled) await chrome.action.setBadgeText({ text: '' });
}

/** Läuft das Skript im Seitenkontext schon in diesem Tab? */
async function hasContentScript(tabId) {
  try {
    const answer = await chrome.tabs.sendMessage(tabId, { type: MESSAGES.PING });
    return answer?.ok === true;
  } catch {
    return false;
  }
}

/** Einstellungen geändert: Symbol anpassen und, falls nötig, den Tab neu laden. */
async function onSettingsChanged(changes) {
  // Teilen aus (Widerruf): Vergleich und Diagnose sofort stoppen, Wartendes im Postausgang
  // geht nicht mehr hinaus.
  if ('saveOffers' in changes && changes.saveOffers.newValue !== true) {
    revokeConsent();
    await Promise.allSettled([v2().share?.clear(), configRemote?.clearSignals?.()]);
  }
  if ('saveOffers' in changes && changes.saveOffers.newValue === true) hasConsent().catch(console.error);
  // Hauptschalter wieder an: Wartendes senden und die Konfiguration wieder abholen
  // (aus ruht beides nur, gelöscht wird nichts).
  if ('active' in changes) {
    mainActive = changes.active.newValue !== false;
    if (!mainActive) revokeConsent();
    else hasConsent().catch(console.error);
    if (mainActive) {
      maintainV2().catch(console.error);
      configRemote?.schedule({ active: false }).catch(console.error);
    }
  }
  await showState(await readSettings());
  if (!(STORAGE_KEY in changes)) return;
  // Tabs, die vor der Installation offen waren, haben kein Skript im
  // Seitenkontext — nur dort hilft ein Neuladen. Die Adresse ist nur bei
  // AliExpress-Tabs lesbar (host_permissions), fremde bleiben unberührt.
  const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
  if (tab?.id != null && ALIEXPRESS_URL.test(tab.url || '') && !(await hasContentScript(tab.id))) {
    await chrome.tabs.reload(tab.id);
  }
}

// ------------------------------------------------------------ Preisvergleich und Speicher

// Teile: im Dienst per importScripts geladen, in Node-Tests per
// require (ohne IndexedDB gibt es den Speicher dort nicht; Tests setzen einen
// Nachbau über _test.useV2Store ein).
function loadV2(name, path) {
  if (globalThis[name]) return globalThis[name];
  if (typeof require === 'function') {
    try { return require(path); } catch { return null; }
  }
  return null;
}

let v2Parts = null;
let v2StoreOverride; // nur Tests (_test.useV2Store)
let v2MaintainedAt = 0;
const V2_TYPES = new Set(Object.values(MESSAGES).filter((type) => String(type).startsWith('v2-')));

/** Gespeicherte Parameter (SEARCH_PARAMS_OVERRIDE_KEY) über DEFAULT_SEARCH_PARAMS für Speicher und Teilen. */
async function searchParamsOverride() {
  const key = globalThis.NOCHBILLIGER_SHARED.SEARCH_PARAMS_OVERRIDE_KEY;
  const stored = await chrome.storage.local.get({ [key]: null });
  const value = stored[key];
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function v2() {
  if (v2Parts) return v2Parts;
  const offerStore = loadV2('NOCHBILLIGER_OFFER_STORE', '../shared/offer-store.js');
  const storeV2 = loadV2('NOCHBILLIGER_STORE_V2', './store-v2.js');
  const compareBg = loadV2('NOCHBILLIGER_COMPARE_BG', './compare.js');
  const shareV2 = loadV2('NOCHBILLIGER_SHARE_V2', './share-v2.js');
  let store = null;
  if (v2StoreOverride !== undefined) store = v2StoreOverride;
  else if (offerStore && globalThis.indexedDB) {
    try { store = offerStore.createOfferStore({ indexedDB: globalThis.indexedDB }); } catch (err) { console.error(err); }
  }
  const readAlong = async () => { const s = await readSettings(); return s.active !== false && s.recording === true; };
  // Teilen nur zusammen mit Mitlesen und Hauptschalter — Senden und Lesen.
  const sharingEnabled = (s) => s.saveOffers === true && s.recording === true && hasSharingPermission();
  const sharing = async (consentAt) => {
    const s = await readSettings();
    return s.active !== false && (consentAt === undefined || s.saveOffersSince === consentAt) && sharingEnabled(s);
  };
  // Teilen: Postausgang senden, gemeinsame Datenbank lesen — nur mit dem Schalter. Der
  // Hauptschalter pausiert nur (paused): Wartendes bleibt, bis er wieder an ist.
  const share = store && shareV2 ? shareV2.createShareHandlers({
    store,
    fetchImpl: (...args) => fetch(...args),
    serviceUrl: SEARCH_SERVICE_URL,
    sharing: async () => sharingEnabled(await readSettings()),
    paused: async () => !(await isActive()),
    params: searchParamsOverride,
  }) : null;
  const onOutbox = () => { share?.schedule().catch(console.error); };
  const compare = compareBg ? compareBg.createCompareHandlers({
    fetchImpl: (...args) => fetch(...args),
    serviceUrl: SEARCH_SERVICE_URL,
    allowed: hasConsent,
    retryOnRateLimit: Boolean(sharingPermissions()),
  }) : null;
  v2Parts = {
    store,
    share,
    sharing,
    onOutbox,
    fromPageOffer: offerStore ? offerStore.fromPageOffer : null,
    fromPageCandidate: offerStore ? offerStore.fromPageCandidate : null,
    handlers: {
      ...(store && storeV2 ? storeV2.createStoreHandlers(store, { readAlong, sharing, onOutbox }) : {}),
      ...(share ? share.handlers : {}),
      ...(compare || {}),
    },
  };
  return v2Parts;
}

/**
 * Pflege des Postausgangs (store.maintain: Frist und Obergrenze).
 * Höchstens einmal je PRUNE_EVERY_MS — beim Start des Browsers bzw. der
 * Erweiterung, am Ende eines Laufs und nach mitgelesenen Angeboten. Ein
 * eigener Wecker (chrome.alarms) lohnt nicht: ohne diese Anlässe wächst der
 * Speicher auch nicht.
 */
async function maintainV2(now = Date.now()) {
  const { store, share, sharing } = v2();
  store?.setParams?.(await searchParamsOverride());
  // Wartet nach einem Neustart des Dienstes noch etwas im Postausgang: Senden planen.
  if (share && (await sharing()) === true) share.schedule().catch(console.error);
  if (!store || now - v2MaintainedAt < PRUNE_EVERY_MS) return;
  v2MaintainedAt = now;
  await store.maintain(now);
}

// Laufende Preisvergleiche (runId): Hauptschalter aus bricht sie ab.
const comparesRunning = new Set();

/** Hauptschalter aus: laufende Preisvergleiche abbrechen (spart dem Dienst Zeit und Geld). */
function abortCompares() {
  const abort = v2Parts?.handlers?.[MESSAGES.V2_COMPARE_ABORT];
  if (!abort) return;
  for (const runId of comparesRunning) abort({ runId }).catch(console.error);
}

/** Antwort auf eine V2_*-Nachricht; null, wenn es keine ist. */
async function handleV2(message) {
  if (!V2_TYPES.has(message?.type)) return null;
  const compare = message.type === MESSAGES.V2_COMPARE;
  // Hauptschalter aus: kein neuer Vergleich und damit kein Abruf beim Dienst. Abbrüche gehen weiter.
  if (compare && !(await isActive())) return { ok: false, reason: 'aborted' };
  // Ohne Zustimmung (Teilen aus) kein Vergleich und keine Karten der Browsersuche: das Panel
  // bietet dann Teilen an. compare.js prüft das Kartenpaket unmittelbar vor dem Senden erneut.
  if ((compare || message.type === MESSAGES.V2_COMPARE_CARDS) && !(await hasConsent())) return { ok: false, reason: 'no_consent' };
  const parts = v2();
  parts.store?.setParams?.(await searchParamsOverride());
  const handler = parts.handlers[message.type];
  if (!handler) return { ok: false, reason: 'Speicher nicht verfügbar' };
  const runId = compare ? message.request?.runId : null;
  if (typeof runId === 'string') comparesRunning.add(runId);
  try {
    const answer = await handler(message);
    if (compare) maintainV2().catch(console.error);
    return answer;
  } finally {
    if (typeof runId === 'string') comparesRunning.delete(runId);
  }
}

// Gutschein-Codes (src/content/coupon-panel.js): immer nur ein Tab holt die
// Code-Seite, sonst fragen zwei offene Warenkörbe AliExpress doppelt. Die Sperre
// liegt nur im Speicher des Dienstes; startet er neu, ist sie weg — dann holen
// schlimmstenfalls zwei Tabs. Ein Abruf dauert wenige Sekunden (bis 12 Abschnitte).
const COUPON_LOCK_MS = 2 * 60 * 1000;
let couponLock = { holder: null, until: 0 };
const couponHolder = (sender) => `${sender?.tab?.id ?? '-'}:${sender?.frameId ?? 0}`;

// „Billiger finden“ einer Kombi-Seite öffnet die Artikelseite im Tab rechts daneben; der neue Tab
// holt beim Start einmal seine Marke (TAKE_COMPARE) und startet den Preisvergleich — der Nutzer
// hat geklickt. Marken liegen je Tab in chrome.storage.session (überstehen einen Neustart des
// Dienstes, nicht den des Browsers) und gelten COMPARE_MARK_MS.
const COMPARE_MARKS_KEY = 'nochbilligerCompareMarks';
const COMPARE_MARK_MS = 2 * 60 * 1000;
const ITEM_URL = /^https:\/\/([a-z0-9-]+\.)*aliexpress\.com\/item\/(\d{1,24})\.html(?:[?#]|$)/i;
let compareQueue = Promise.resolve(); // Lesen und Schreiben der Marken nacheinander

/** Nur Seitenskripte dieser Erweiterung in einem Tab (nicht Popup, fremde Erweiterungen oder Seiten). */
const fromOwnTab = (sender) => Boolean(chrome.runtime?.id) && sender?.id === chrome.runtime.id && Number.isInteger(sender?.tab?.id);

/** Geprüfte Felder von OPEN_COMPARE → { url, mark } oder null. */
function compareRequest(message) {
  const productId = String(message?.productId ?? '');
  const match = typeof message?.url === 'string' ? message.url.match(ITEM_URL) : null;
  if (!/^\d{1,24}$/.test(productId) || !match || match[2] !== productId) return null;
  const skuId = message.skuId == null ? null : String(message.skuId);
  if (skuId !== null && !/^\d{1,25}$/.test(skuId)) return null;
  const price = message.refPrice;
  return {
    url: message.url,
    mark: {
      productId,
      skuId,
      refPrice: typeof price === 'number' && Number.isFinite(price) && price >= 0 ? price : null,
      currency: typeof message.currency === 'string' && /^[A-Z]{3}$/.test(message.currency) ? message.currency : null,
      dutyIncluded: message.dutyIncluded === true,
    },
  };
}

/** Marken nacheinander ändern: change(marks) ändert sie an Ort und Stelle; Abgelaufenes fällt weg. */
function withCompareMarks(change, now) {
  const step = compareQueue.then(async () => {
    const stored = (await chrome.storage.session.get({ [COMPARE_MARKS_KEY]: {} }))[COMPARE_MARKS_KEY] || {};
    const marks = Object.fromEntries(Object.entries(stored).filter(([, mark]) => mark && mark.until > now));
    const before = JSON.stringify(stored);
    const result = await change(marks);
    // Jeder Tab fragt beim Laden: nur schreiben, wenn sich etwas geändert hat.
    if (JSON.stringify(marks) !== before) await chrome.storage.session.set({ [COMPARE_MARKS_KEY]: marks });
    return result;
  });
  compareQueue = step.catch(() => {});
  return step;
}

async function openCompare(message, sender, now = Date.now()) {
  if (!fromOwnTab(sender)) return { ok: false, error: 'Meldung ohne Tab' };
  const request = compareRequest(message);
  if (!request) return { ok: false, error: 'ungültige Artikeladresse' };
  const opener = sender.tab;
  const tab = await chrome.tabs.create({
    url: request.url,
    openerTabId: opener.id,
    ...(Number.isInteger(opener.index) ? { index: opener.index + 1 } : {}),
    // index gilt im Fenster des Absenders, nicht im gerade vorderen.
    ...(Number.isInteger(opener.windowId) ? { windowId: opener.windowId } : {}),
  });
  await withCompareMarks((marks) => { marks[tab.id] = { ...request.mark, tabId: tab.id, until: now + COMPARE_MARK_MS }; }, now);
  return { ok: true, tabId: tab.id };
}

async function takeCompare(message, sender, now = Date.now()) {
  if (!fromOwnTab(sender)) return { ok: true, mark: null };
  const tabId = sender.tab.id;
  const mark = await withCompareMarks((marks) => {
    const found = marks[tabId] || null;
    delete marks[tabId]; // einmalig: Neuladen oder Zurück starten nicht erneut
    return found;
  }, now);
  if (!mark || mark.productId !== String(message?.productId ?? '')) return { ok: true, mark: null };
  const { productId, skuId, refPrice, currency, dutyIncluded } = mark;
  return { ok: true, mark: { productId, skuId, refPrice, currency, dutyIncluded } };
}

// Brücke aus der normalen Suche in die Kombi-Suche: öffnet die Kombi-Seite im Tab rechts
// daneben und legt Suchbegriff samt ausgeblendeten Kombi-Karten einmalig (2 min) in
// chrome.storage.session ab; die Kombi-Leiste holt sie beim Start ab (TAKE_BUNDLE_SEARCH).
const BUNDLE_SEARCH_MARKS_KEY = 'nochbilligerBundleSearchMarks';
const BUNDLE_SEARCH_MARK_MS = 2 * 60 * 1000;
const BUNDLE_SEARCH_URL = /^https:\/\/([a-z0-9-]+\.)*aliexpress\.com(\/ssr\/300000512\/(BundleDeals[A-Za-z0-9_-]{0,48}))$/;
const BUNDLE_SEARCH_PATH = /^\/ssr\/\d{1,12}\/(BundleDeals[A-Za-z0-9_-]{0,48})$/;
const BUNDLE_NO_LIST = new Set(['BundleDeals', 'BundleDeals3']);
const BUNDLE_IMAGE_URL = /^https:\/\/([a-z0-9-]+\.)*(alicdn|aliexpress-media)\.com\/[^\s"<>]{1,500}$/i;
const BUNDLE_SEARCH_QUERY_MAX = 80;
const BUNDLE_SEARCH_ITEMS_MAX = 60;
let bundleSearchQueue = Promise.resolve();

function sanitizeBridgeItem(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const id = typeof raw.id === 'number' && Number.isSafeInteger(raw.id) ? String(raw.id) : String(raw.id ?? '').trim();
  const rawTitle = typeof raw.title === 'string' ? raw.title : '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rawTitle)) return null;
  const title = rawTitle.replace(/\s+/g, ' ').trim().slice(0, 300);
  const price = Number(raw.price);
  const pathMatch = typeof raw.path === 'string' ? raw.path.match(BUNDLE_SEARCH_PATH) : null;
  if (!/^\d{6,20}$/.test(id) || !title || !Number.isFinite(price) || !(price > 0) || price > 1e8 || !pathMatch || BUNDLE_NO_LIST.has(pathMatch[1])) return null;
  const rawSku = raw.sku == null ? null : String(raw.sku).trim();
  const sku = rawSku !== null && /^\d{1,24}$/.test(rawSku) ? rawSku : null;
  const currency = typeof raw.currency === 'string' && /^[A-Z]{3}$/.test(raw.currency) ? raw.currency : null;
  const image = typeof raw.image === 'string' && BUNDLE_IMAGE_URL.test(raw.image) ? raw.image : null;
  return { id, sku, title, price: Math.round(price * 100) / 100, currency, image, path: raw.path };
}

/** Geprüfte Felder von OPEN_BUNDLE_SEARCH → { url, active, mark } oder null. */
function bundleSearchRequest(message) {
  const urlMatch = typeof message?.url === 'string' ? message.url.match(BUNDLE_SEARCH_URL) : null;
  if (!urlMatch || BUNDLE_NO_LIST.has(urlMatch[3])) return null;
  const rawQuery = typeof message?.query === 'string' ? message.query : '';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(rawQuery)) return null;
  const query = rawQuery.replace(/\s+/g, ' ').trim().slice(0, BUNDLE_SEARCH_QUERY_MAX);
  if (!query) return null;
  const items = [];
  const seen = new Set();
  for (const raw of Array.isArray(message.items) ? message.items : []) {
    const item = sanitizeBridgeItem(raw);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    items.push(item);
    if (items.length >= BUNDLE_SEARCH_ITEMS_MAX) break;
  }
  return { url: message.url, active: message.active !== false, mark: { query, items } };
}

function withBundleSearchMarks(change, now) {
  const step = bundleSearchQueue.then(async () => {
    const stored = (await chrome.storage.session.get({ [BUNDLE_SEARCH_MARKS_KEY]: {} }))[BUNDLE_SEARCH_MARKS_KEY] || {};
    const marks = Object.fromEntries(Object.entries(stored).filter(([, mark]) => mark && mark.until > now));
    const before = JSON.stringify(stored);
    const result = await change(marks);
    if (JSON.stringify(marks) !== before) await chrome.storage.session.set({ [BUNDLE_SEARCH_MARKS_KEY]: marks });
    return result;
  });
  bundleSearchQueue = step.catch(() => {});
  return step;
}

async function openBundleSearch(message, sender, now = Date.now()) {
  if (!fromOwnTab(sender)) return { ok: false, error: 'Meldung ohne Tab' };
  const request = bundleSearchRequest(message);
  if (!request) return { ok: false, error: 'ungültige Kombi-Suchanfrage' };
  // Auch das Ziel darf keine Ruheseite sein (etwa der Kombi-Warenkorb).
  if (await anyQuiet([new URL(request.url)])) return { ok: false, error: 'Ruheseite' };
  const opener = sender.tab;
  // Schalter, Tab-Anlage und Marke im selben Warteschlangenschritt: ein zwischenzeitliches
  // Abschalten verhindert den Tab noch, und ein schnelles TAKE_BUNDLE_SEARCH wartet dahinter.
  return withBundleSearchMarks(async (marks) => {
    const settings = await readSettings();
    if (settings.active === false || !settings.enabled || !settings.recording) {
      return { ok: false, error: 'Kombi-Brücke aus' };
    }
    const tab = await chrome.tabs.create({
      url: request.url,
      ...(request.active ? {} : { active: false }),
      openerTabId: opener.id,
      ...(Number.isInteger(opener.index) ? { index: opener.index + 1 } : {}),
      ...(Number.isInteger(opener.windowId) ? { windowId: opener.windowId } : {}),
    });
    marks[tab.id] = { ...request.mark, tabId: tab.id, until: now + BUNDLE_SEARCH_MARK_MS };
    return { ok: true, tabId: tab.id };
  }, now);
}

async function takeBundleSearch(sender, now = Date.now()) {
  if (!fromOwnTab(sender)) return { ok: true, mark: null };
  const tabId = sender.tab.id;
  const mark = await withBundleSearchMarks((marks) => {
    const found = marks[tabId] || null;
    delete marks[tabId]; // einmalig: Neuladen öffnet die Suche nicht erneut
    return found;
  }, now);
  if (!mark || typeof mark.query !== 'string' || !mark.query) return { ok: true, mark: null };
  return { ok: true, mark: { query: mark.query, items: Array.isArray(mark.items) ? mark.items : [] } };
}

// ------------------------------------------------------------ Absenderprüfung

// Nachrichten, die Seitendaten oder Eingaben weitertragen (Postausgang, Suchdienst, neuer Tab mit
// Marke). Für sie gilt eine gemeinsame Absenderprüfung; die Antwort bei Sperre passt zur Nachricht.
const PAGE_DATA_BLOCKED = Object.freeze({
  [MESSAGES.STORE_OFFERS]: { ok: false, error: 'Ruheseite' },
  [MESSAGES.V2_COMPARE]: { ok: false, reason: 'aborted' },
  [MESSAGES.V2_COMPARE_CARDS]: { ok: false, reason: 'quiet_page' },
  [MESSAGES.V2_DETAILS_PUT]: { ok: false, reason: 'quiet_page' },
  [MESSAGES.V2_SHARED_BUNDLES]: { ok: true, offers: [], reason: 'quiet_page' },
  [MESSAGES.V2_SIMILAR_BUNDLES]: { ok: true, offers: [], reason: 'quiet_page' },
  [MESSAGES.OPEN_BUNDLE_SEARCH]: { ok: false, error: 'Ruheseite' },
  [MESSAGES.OPEN_COMPARE]: { ok: false, error: 'Ruheseite' },
});

/**
 * Zweite Verteidigungslinie zum Seitenskript: Kommt eine Meldung aus einem Tab, dessen Seite oder
 * Rahmen eine Ruheseite ist (Warenkorb, Kasse, Zahlung, Bestellung, Konto, Anmeldung,
 * Kombi-Warenkorb, rules.quietPaths), oder ohne lesbare Tab-Adresse, ist sie gesperrt.
 * Ohne Tab (Popup, Dienst selbst) gilt die Prüfung nicht.
 */
async function senderBlocked(sender) {
  if (!sender?.tab) return false;
  const parse = (raw) => { try { return new URL(String(raw || '')); } catch { return null; } };
  const tabUrl = parse(sender.tab.url);
  if (!tabUrl) return true;
  // Rahmenadresse (sender.url) zählt mit, wenn es sie gibt.
  const urls = sender.url === undefined ? [tabUrl] : [tabUrl, parse(sender.url)];
  if (urls.includes(null)) return true;
  return anyQuiet(urls);
}

/** Liegt eine der Adressen (URL) auf einer Ruheseite? Ohne Erkennung gilt: ja. */
async function anyQuiet(urls) {
  const detect = loadV2('NOCHBILLIGER_POPUP', '../content/popup-detect.js');
  if (!detect) return true;
  const { featureConfig } = await chrome.storage.local.get({ featureConfig: null });
  const quietPaths = Array.isArray(featureConfig?.rules?.quietPaths) ? featureConfig.rules.quietPaths : [];
  return urls.some((url) => detect.isQuietPage(url, quietPaths));
}

const WELCOME_PAGE = 'src/welcome/welcome.html';

/** Willkommensseite nach der Installation oder aus dem Seitenkontext öffnen. */
async function openWelcome(opener = null, details = false) {
  return chrome.tabs.create({
    url: chrome.runtime.getURL(WELCOME_PAGE) + (details ? '#details' : ''),
    ...(Number.isInteger(opener?.id) ? { openerTabId: opener.id } : {}),
    ...(Number.isInteger(opener?.index) ? { index: opener.index + 1 } : {}),
    ...(Number.isInteger(opener?.windowId) ? { windowId: opener.windowId } : {}),
  });
}

async function welcomeAfterInstall(reason) {
  if (reason === 'install') return openWelcome();
  const { sharing, saveOffers } = await chrome.storage.local.get({ sharing: null, saveOffers: false });
  if (sharing === null) return;
  if (!saveOffers) await v2().share?.clear();
  await chrome.storage.local.remove('sharing');
  if (sharing === true && !saveOffers) await openWelcome();
}

/** Nachrichten aus Seitenkontext und Popup beantworten. */
async function handleMessage(message, sender) {
  if (Object.hasOwn(PAGE_DATA_BLOCKED, message?.type) && (await senderBlocked(sender))) return { ...PAGE_DATA_BLOCKED[message.type] };
  switch (message?.type) {
    case MESSAGES.REPORT_HIDDEN_COUNT: {
      const tabId = sender?.tab?.id;
      if (tabId == null) return { ok: false, error: 'Meldung ohne Tab' };
      const count = Number(message.count) || 0;
      const text = count > 0 && (await readEnabled()) ? String(count) : '';
      await chrome.action.setBadgeText({ tabId, text });
      return { ok: true };
    }
    case MESSAGES.STORE_OFFERS: {
      const settings = await readSettings();
      if (settings.active === false || !settings.recording) return { ok: true, stored: 0 };
      const offers = Array.isArray(message.offers) ? message.offers : [];
      const { store, fromPageOffer, fromPageCandidate, sharing, onOutbox } = v2();
      if (!store || !fromPageOffer) return { ok: false, error: 'Speicher nicht verfügbar' };
      store.setParams?.(await searchParamsOverride());
      // Nur ein tatsächlich geladenes Suchdokument nach der Zustimmung kann Treffer zuordnen.
      const search = message.search;
      const term = search && fromOwnTab(sender) && sender.frameId === 0 && settings.saveOffersSince > 0
        && Number.isFinite(search.navigationStartedAt) && search.navigationStartedAt >= settings.saveOffersSince
        && search.navigationStartedAt <= Date.now() ? submittedSearchTerm(sender.url) : null;
      const searchTerm = term && term === search.term && term === submittedSearchTerm(sender.tab?.url) ? term : null;
      // Angebote gehören in den gemeinsamen Katalog, nicht in einen Gerätebestand.
      // Normale Angebote nur mit Lieferland der Seite: ihr Preis gilt nur dort.
      const shipTo = /^[A-Z]{2}$/.test(String(message.shipTo || '')) ? message.shipTo : null;
      const allowed = () => sharing(settings.saveOffersSince);
      if (offers.length && (await allowed()) === true) {
        const entries = [];
        for (const offer of offers) {
          const termForOffer = offer?.searchResult === true ? searchTerm : null;
          const record = fromPageOffer(offer);
          const candidate = !record && shipTo ? fromPageCandidate(offer) : null;
          if (record) entries.push({ type: 'bundle', record, searchTerm: termForOffer });
          if (candidate) entries.push({ type: 'offer', candidate, shipTo, searchTerm: termForOffer });
        }
        const queued = await store.putOutbox(entries, { share: true, allowed }).catch(() => 0);
        if (queued) onOutbox();
      }
      maintainV2().catch(console.error);
      return { ok: true, stored: 0 };
    }
    case MESSAGES.COUPON_FETCH_LOCK: {
      // Ohne await bis zur Antwort: zwei gleichzeitige Anfragen können nicht beide die Zusage bekommen.
      const now = Date.now();
      const holder = couponHolder(sender);
      if (couponLock.until > now && couponLock.holder !== holder) return { ok: true, granted: false, until: couponLock.until };
      couponLock = { holder, until: now + COUPON_LOCK_MS };
      return { ok: true, granted: true, until: couponLock.until };
    }
    case MESSAGES.COUPON_FETCH_DONE:
      if (couponLock.holder === couponHolder(sender)) couponLock = { holder: null, until: 0 };
      return { ok: true };
    // Abrufplaner (src/background/fetch-planner.js): Mitlesen, Ende eines Laufs mit Abrufen und Diagnose.
    case MESSAGES.FETCH_USER_PAGE:
    case MESSAGES.FETCH_RUN_END:
    case MESSAGES.FETCH_DIAG_EXPORT: {
      const planner = globalThis.NOCHBILLIGER_FETCH_PLANNER?.current;
      if (!planner) return { ok: false, error: 'Abrufplaner nicht gestartet' };
      if (message.type === MESSAGES.FETCH_RUN_END) return planner.runEnd(message);
      if (message.type === MESSAGES.FETCH_DIAG_EXPORT) return planner.diagExport();
      // Suchtreffer einer selbst geöffneten Seite nur mit „Mitlesen“; Seite und
      // Seitenversion braucht der Planer immer (Probeabruf nach einer Sperre).
      const settings = await readSettings();
      if (settings.active === false) return { ok: true, skipped: 'off' };
      // Von einer Ruheseite nie Suchtreffer, nur die Seite selbst (gemeinsame Absenderprüfung).
      const { search, ...page } = message;
      return planner.userPage(settings.recording && !(await senderBlocked(sender)) ? message : page, sender);
    }
    case MESSAGES.OPEN_COMPARE:
      return openCompare(message, sender);
    case MESSAGES.TAKE_COMPARE:
      return takeCompare(message, sender);
    case MESSAGES.OPEN_BUNDLE_SEARCH:
      return openBundleSearch(message, sender);
    case MESSAGES.TAKE_BUNDLE_SEARCH:
      return takeBundleSearch(sender);
    case MESSAGES.OPEN_WELCOME:
      // Erklärung zum Teilen aus dem Panel: Willkommensseite im Tab rechts daneben.
      if (!fromOwnTab(sender)) return { ok: false, error: 'Meldung ohne Tab' };
      await openWelcome(sender.tab, message.details === true);
      return { ok: true };
    // Internes Dashboard: Meldungen eines Testlaufs der verbundenen Produktseite an den Port.
    case MESSAGES.DASH_EVENT:
      return globalThis.NOCHBILLIGER_DASHBOARD_LINK?.current?.onEvent(message, sender) || { ok: false, error: 'Dashboard nicht verbunden' };
    default:
      return (await handleV2(message)) || { ok: false, error: `unbekannte Nachricht: ${message?.type}` };
  }
}

/**
 * Reste früherer Fassungen entfernen (alte Datenbank, alte Schlüssel). Wiederholbar ohne Wirkung
 * und deshalb bei jedem Start des Dienstes: ein gescheiterter Versuch wird so nachgeholt. Den
 * früheren Pop-up-Schalter erst übernehmen, dann löschen.
 */
async function cleanupOldData() {
  const old = await chrome.storage.local.get({ blockPopups: null, cleanMode: null, popupBlocker: null, productButton: null, priceTotal: null, recording: null, couponCodes: null, saveOffers: null });
  // Schalter, die es im Popup nicht mehr gibt: Lesen im offenen Tab und Gutschein-Codes sind
  // immer an. Wer sie aus hatte, käme sonst nie mehr zurück. Wer Mitlesen aus und Teilen an hatte,
  // hat dem laufenden Senden gesehener Angebote nicht zugestimmt: Teilen geht im selben Schritt
  // aus, Panel und Kombi-Leiste fragen neu. (Die Warenkorb-Auswahl hat einen neuen Schlüssel,
  // cartAutoSelect; der alte steht bei OLD_STORAGE_KEYS.)
  const fixed = {};
  if (old.recording === false) {
    fixed.recording = true;
    if (old.saveOffers === true) Object.assign(fixed, { saveOffers: false, saveOffersSince: null });
  }
  if (old.couponCodes === false) fixed.couponCodes = true;
  if (Object.keys(fixed).length) await chrome.storage.local.set(fixed);
  // Pop-ups haben einen eigenen Schalter: Wer „AliExpress aufräumen“ oder den früheren
  // Pop-up-Schalter aus hatte, behält ihn aus. Einmalig, danach steht der Schlüssel fest.
  if (old.popupBlocker === null) {
    await chrome.storage.local.set({ popupBlocker: old.blockPopups !== false && old.cleanMode !== false });
  }
  // „Preis mit Versand“ hing am Schalter des Preisvergleichs: wer ihn aus hatte, behält beides aus.
  if (old.priceTotal === null) {
    await chrome.storage.local.set({ priceTotal: old.productButton !== false });
  }
  await chrome.storage.local.remove(signalsOn ? OLD_STORAGE_KEYS : [...OLD_STORAGE_KEYS, 'fetchCounters', 'fetchCountPending', 'fetchSignalId']);
  if (!globalThis.indexedDB) return;
  await new Promise((resolve) => {
    const req = globalThis.indexedDB.deleteDatabase(OLD_OFFER_DB);
    // blocked: eine offene Verbindung hält sie noch; gelöscht wird, sobald sie schließt.
    req.onsuccess = req.onerror = req.onblocked = () => resolve();
  });
}

// Abruf der Konfiguration des Suchdienstes (fetch-remote.js); ruht bei Hauptschalter aus.
let configRemote = null;

function createConfigRemote() {
  const remoteApi = globalThis.NOCHBILLIGER_FETCH_REMOTE;
  const contracts = globalThis.NOCHBILLIGER_FETCH_CONTRACTS;
  if (!remoteApi || !contracts) return null;
  try {
    // Flottenmeldungen (/signal) sind im ausgelieferten Stand aus (SIGNALS: false) und sonst an Zustimmung gebunden.
    return remoteApi.createFetchRemote({
      chrome, contracts, fetch: (...args) => fetch(...args), serviceUrl: SEARCH_SERVICE_URL,
      version: sharingPermissions() ? '' : undefined,
      allowed: isActive, reportAllowed: async () => signalsOn && (await hasConsent()),
    });
  } catch (err) {
    console.error('[Zack billiger] Konfigurationsabruf nicht gestartet:', err);
    return null;
  }
}

if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
  chrome.action.setBadgeBackgroundColor({ color: '#5f6368' });
  // Symbol nach Browserstart und Installation wieder auf den gespeicherten Stand.
  const restore = () => {
    readSettings().then(showState).catch(console.error);
    maintainV2().catch(console.error);
  };
  chrome.runtime.onStartup.addListener(restore);
  chrome.runtime.onInstalled.addListener(restore);
  chrome.runtime.onInstalled.addListener(({ reason }) => {
    if (reason === 'install' || reason === 'update') welcomeAfterInstall(reason).catch(console.error);
  });
  // Reste früherer Fassungen: bei jedem Wecken (Browserstart, Update, Ereignis), nicht nur beim Update.
  cleanupOldData().catch(console.error);
  // Änderungen aus dem Popup sofort am Symbol zeigen.
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && ['active', 'enabled', 'recording', 'saveOffers'].some((key) => key in changes)) onSettingsChanged(changes).catch(console.error);
  });
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    handleMessage(message, sender)
      .then(sendResponse)
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true; // Antwort kommt asynchron.
  });
  if (sharingPermissions()) {
    // Entzug in about:addons greift auch bei einem schlafenden Event-Hintergrund.
    const syncSharing = async () => {
      if ((await readSettings()).saveOffers && !(await hasSharingPermission())) {
        revokeConsent();
        await chrome.storage.local.set({ saveOffers: false, saveOffersSince: null });
      }
    };
    (globalThis.browser ?? chrome).permissions.onRemoved.addListener(({ data_collection }) => {
      if (data_collection?.length) syncSharing().catch(console.error);
    });
    syncSharing().catch(console.error);
  }
  hasConsent().catch(console.error); // Startwert für die Diagnose
  // Konfiguration: Wecker synchron anmelden, dann den nächsten Abruf planen.
  configRemote = createConfigRemote();
  if (configRemote) {
    chrome.alarms?.onAlarm?.addListener((alarm) => {
      if (alarm?.name === configRemote.CONFIG_ALARM) configRemote.onAlarm(alarm).catch(console.error);
    });
    configRemote.schedule({ active: false }).catch(console.error);
  }
  // Abrufplaner: Listener (Ports, Tabs, Alarme) synchron anmelden, dann boot.
  if (configRemote) {
    globalThis.NOCHBILLIGER_FETCH_PLANNER?.startFetchPlanner({ diagnose: () => diagnoseOn, diagLog: (ev, data) => diag('fetch', ev, data),
      keepDiag: !sharingPermissions(), remote: configRemote });
  }
}

if (typeof module === 'object' && module.exports) {
  module.exports = {
    onSettingsChanged, handleMessage, welcomeAfterInstall, readEnabled, readSettings, iconSet, cleanupOldData, openCompare, takeCompare, openBundleSearch, takeBundleSearch, hasConsent, createConfigRemote,
    // Nur für Tests: Diagnose und Flottenmeldungen schalten.
    _test: {
      diagnose(on) { diagnoseOn = on; },
      signals(on) { signalsOn = on; },
      diag,
      flushDiag,
      // Speicher als Ersatz (Node hat keine IndexedDB); undefined = wieder echt.
      useV2Store(store) { v2StoreOverride = store; v2Parts = null; v2MaintainedAt = 0; },
      maintainV2,
      v2,
    },
  };
}
