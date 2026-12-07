// Willkommensseite: öffnet sich einmal nach der Installation (service-worker.js) und auf
// „Was wird geteilt?“ im Panel. Erklärt, was die Erweiterung tut und was Teilen sendet, und
// holt die Entscheidung ein: Teilen ist die Zustimmung zum Preisvergleich (SETTINGS.sharing);
// Einschalten schaltet Mitlesen mit ein (SHARE_ON). Beide Wege sind gleich groß und stehen
// nebeneinander; nichts ist vorausgewählt. Danach der nächste Schritt: Tabs, die vor der
// Installation offen waren, haben noch kein Seitenskript. Hält keinen eigenen Zustand.

const { PRIVACY_URL, TERMS_URL, SETTINGS, SHARE_ON } = globalThis.NOCHBILLIGER_SHARED;
const THEME = globalThis.NOCHBILLIGER_THEME;
const $ = (id) => document.getElementById(id);

const TEXTS = Object.freeze({
  on: 'Teilen ist an. Auf jeder Produktseite vergleicht „Zack billiger?“ unten links den Preis.',
  off: 'Teilen bleibt aus. Den Preisvergleich kannst du später im Popup oder auf einer Produktseite einschalten.',
});

document.head.append(Object.assign(document.createElement('style'), { textContent: THEME.css(':root') + THEME.BRAND_CSS }));
$('mark').innerHTML = THEME.LOGO;
$('wordmark').innerHTML = THEME.WORDMARK;
$('privacy').href = PRIVACY_URL;
$('terms').href = TERMS_URL;

/** Stand nach der Wahl; chosen: gerade gewählt, dann auch der Hinweis auf offene Tabs. */
function showStatus(sharing, chosen) {
  $('status').textContent = sharing ? TEXTS.on : TEXTS.off;
  $('reload').hidden = !chosen;
  $('next').hidden = false;
}

function showError(err) {
  const el = $('error');
  el.hidden = !err;
  el.textContent = err ? String(err?.message || err) : '';
}

async function choose(sharing) {
  try {
    await chrome.storage.local.set(sharing ? { ...SHARE_ON } : { sharing: false });
    showError(null);
    showStatus(sharing, true);
  } catch (err) {
    showError(err);
  }
}

$('share').addEventListener('click', () => choose(true));
$('skip').addEventListener('click', () => choose(false));

// Später geöffnet (aus dem Panel) und schon zugestimmt: den Stand zeigen. Vor der ersten
// Entscheidung steht kein Stand da, damit keiner der Wege vorausgewählt wirkt.
chrome.storage.local.get({ sharing: SETTINGS.sharing }).then(({ sharing }) => { if (sharing === true) showStatus(true, false); }).catch(showError);
