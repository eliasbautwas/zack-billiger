// Die Willkommensseite holt die Erlaubnis zum Speichern ein. Beide Optionen sind
// gleich groß und ohne Vorauswahl. Sie speichert die Entscheidung in chrome.storage.local.

const { setSharing } = globalThis.NOCHBILLIGER_SHARED;
const THEME = globalThis.NOCHBILLIGER_THEME;
const { apply, message: t } = globalThis.NOCHBILLIGER_I18N;
const $ = (id) => document.getElementById(id);

apply(document);
if (window.location.hash === '#details') $('details').open = true;
document.head.append(Object.assign(document.createElement('style'), { textContent: THEME.css(':root') + THEME.BRAND_CSS }));
$('mark').innerHTML = THEME.LOGO;
$('wordmark').innerHTML = THEME.WORDMARK;
$('privacy').href = t('privacyUrl');
$('terms').href = t('termsUrl');

async function choose(sharing) {
  const allow = $('share');
  const skip = $('skip');
  allow.disabled = skip.disabled = true;
  $('error').hidden = true;
  try {
    const enabled = await setSharing(sharing);
    if (enabled === sharing) window.location.replace('https://www.aliexpress.com/');
  } catch {
    $('error').textContent = t('welcomeSaveError');
    $('error').hidden = false;
  } finally {
    allow.disabled = skip.disabled = false;
  }
}

$('share').addEventListener('click', () => choose(true));
$('skip').addEventListener('click', () => choose(false));
