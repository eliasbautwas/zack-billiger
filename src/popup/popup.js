// Popup (Klick aufs Symbol): Einstellungen in chrome.storage.local, Zeile zur Kombi-Knaller-Seite.
// Hält keinen eigenen Zustand. Hauptschalter (active) aus: die übrigen Schalter sind gesperrt.
// Einziger Datenschalter ist „Teilen“ (zugleich die Zustimmung); gefragt wird dort, wo es gebraucht
// wird: im Panel des Preisvergleichs und in der Kombi-Leiste, nicht hier. Das Lesen im offenen Tab
// (recording) hat keinen Schalter mehr und geht beim Einschalten mit an (SHARE_ON).

const { SETTINGS, SHARE_ON, PRIVACY_URL, TERMS_URL } = globalThis.NOCHBILLIGER_SHARED;
const THEME = globalThis.NOCHBILLIGER_THEME;
const BUNDLE = globalThis.NOCHBILLIGER_BUNDLE;
// AliExpress leitet von hier auf die Seite des eigenen Landes weiter.
const ALI_ORIGIN = 'https://www.aliexpress.com';
const $ = (id) => document.getElementById(id);
// Vom Suchdienst pausierte Funktionen (featureConfig.features, fetch-remote.js) in Worten.
const FEATURE_CONFIG_KEY = 'featureConfig';
const FEATURE_LABELS = {
  kombiHide: 'Kombi-Knaller ausblenden',
  kombiBridge: 'Diese Suche in Kombi-Knallern',
  cleanMode: 'Werbung und Zeitdruck',
  popupBlocker: 'Pop-ups ausblenden',
  couponCodes: 'Gutschein-Codes',
  priceTotal: 'Preis mit Versand',
  readAlong: 'Angebote lesen',
  bundleBar: 'Suche auf Kombi-Seiten',
  kombiFeed: 'Kombi-Knaller nachladen',
  userPage: 'Preisvergleich nach Sicherheitsabfrage',
};

document.head.append(Object.assign(document.createElement('style'), { textContent: THEME.css(':root') + THEME.BRAND_CSS }));
$('mark').innerHTML = THEME.LOGO;
document.querySelector('h1').innerHTML = THEME.WORDMARK; // Schriftzug wie in den Panels
$('privacy').href = PRIVACY_URL;
$('terms').href = TERMS_URL;

function showError(err) {
  const el = $('error');
  if (!el) return;
  el.hidden = !err;
  el.textContent = err ? String(err?.message || err) : '';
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
  const paused = Object.keys(FEATURE_LABELS).filter((name) => features[name] === false).map((name) => FEATURE_LABELS[name]);
  const note = $('paused');
  if (note) {
    note.hidden = off || !paused.length;
    note.textContent = paused.length ? `Vorübergehend pausiert: ${paused.join(', ')}` : '';
  }
}

for (const key of Object.keys(SETTINGS)) {
  const el = $(key);
  if (!el) continue;
  el.addEventListener('change', async (event) => {
    const on = event.target.checked;
    // Teilen sendet nur Gelesenes: einschalten stellt das Lesen im Tab mit an.
    await save(key === 'sharing' && on ? SHARE_ON : { [key]: on });
  });
}

async function save(values) {
  try {
    await chrome.storage.local.set({ ...values });
    showError(null);
  } catch (err) {
    showError(err);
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
  loadSettings();
});

loadSettings();
loadBundleLink();
