// Popup (Klick aufs Symbol): Einstellungen in chrome.storage.local, Zeile zur Kombi-Knaller-Seite.
// Hält keinen eigenen Zustand. Hauptschalter (active) aus: die übrigen Schalter sind gesperrt.
// Der Speicherschalter öffnet die Zustimmung auf der Willkommensseite. Beim Ausschalten
// widerruft er die Erlaubnis direkt.

const { SETTINGS, setSharing } = globalThis.NOCHBILLIGER_SHARED;
const THEME = globalThis.NOCHBILLIGER_THEME;
const { apply, message: t, list } = globalThis.NOCHBILLIGER_I18N;
const BUNDLE = globalThis.NOCHBILLIGER_BUNDLE;
// AliExpress leitet von hier auf die Seite des eigenen Landes weiter.
const ALI_ORIGIN = 'https://www.aliexpress.com';
const $ = (id) => document.getElementById(id);
// Vom Suchdienst pausierte Funktionen (featureConfig.features, fetch-remote.js) in Worten.
const FEATURE_CONFIG_KEY = 'featureConfig';
const FEATURE_LABELS = {
  kombiHide: 'popupBundleHide',
  kombiBridge: 'bundleSearchHere',
  cleanMode: 'pausedAds',
  popupBlocker: 'popupBlock',
  couponCodes: 'couponCodes',
  priceTotal: 'pausedShipping',
  readAlong: 'pausedRead',
  bundleBar: 'pausedBundleSearch',
  kombiFeed: 'pausedBundleFeed',
  userPage: 'pausedChallenge',
};

apply(document);
document.head.append(Object.assign(document.createElement('style'), { textContent: THEME.css(':root') + THEME.BRAND_CSS }));
$('mark').innerHTML = THEME.LOGO;
document.querySelector('h1').innerHTML = THEME.WORDMARK; // Schriftzug wie in den Panels
$('privacy').href = t('privacyUrl');
$('terms').href = t('termsUrl');

function showError(key) {
  const el = $('error');
  if (!el) return;
  el.hidden = !key;
  el.textContent = key ? t(key) : '';
}

async function loadSettings() {
  const settings = await chrome.storage.local.get({ ...SETTINGS, [FEATURE_CONFIG_KEY]: null });
  const off = settings.active === false;
  for (const key of Object.keys(SETTINGS)) {
    const el = $(key);
    if (!el) continue;
    el.checked = settings[key];
    if (key !== 'active') el.disabled = off;
  }
  document.body?.classList.toggle('is-off', off);
  loadBundleLink();
  const features = settings[FEATURE_CONFIG_KEY]?.features || {};
  const paused = Object.keys(FEATURE_LABELS).filter((name) => features[name] === false).map((name) => t(FEATURE_LABELS[name]));
  const note = $('paused');
  if (note) {
    note.hidden = off || !paused.length;
    note.textContent = paused.length ? t('popupPaused', { features: list(paused) }) : '';
  }
}

for (const key of Object.keys(SETTINGS)) {
  const el = $(key);
  if (!el) continue;
  el.addEventListener('change', async (event) => {
    const on = event.target.checked;
    if (key !== 'saveOffers') {
      await save({ [key]: on });
      return;
    }
    try {
      if (on) {
        event.target.checked = false;
        await chrome.tabs.create({ url: chrome.runtime.getURL('src/welcome/welcome.html') });
        return;
      }
      event.target.checked = await setSharing(on);
      showError(null);
    } catch {
      await loadSettings().catch(() => {});
      showError('popupSaveError');
    }
  });
}

async function save(values) {
  try {
    await chrome.storage.local.set({ ...values });
    showError(null);
  } catch {
    showError('popupSaveError');
  }
}

// Zeile „Kombi-Knaller durchsuchen“ unter „Sparen“: öffnet die Kombi-Knaller-Seite (BUNDLE.DEFAULT_PATHS[0]).
function loadBundleLink() {
  const link = $('bundleLink');
  const path = BUNDLE?.DEFAULT_PATHS?.[0];
  if (!link || !path) return;
  // Hauptschalter aus: wie die Schalter gesperrt, nicht nur gedämpft.
  if (document.body?.classList.contains('is-off')) link.removeAttribute?.('href'); else link.href = ALI_ORIGIN + path;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== 'local') return;
  loadSettings().catch(() => showError('popupLoadError'));
});

loadSettings().catch(() => showError('popupLoadError'));
loadBundleLink();
