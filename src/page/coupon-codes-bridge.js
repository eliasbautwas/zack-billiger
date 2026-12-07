// Brücke im Seitenkontext (world: MAIN) auf Warenkorb und Bezahlseite: holt
// einen Abschnitt der AliExpress-Code-Seite ("Codes for Germany: DELD02 …")
// über die Bibliothek, mit der AliExpress-Seiten ihre Daten laden
// (window.lib.mtop). AliExpress signiert die Abfrage selbst; die Erweiterung
// fälscht keine Kopfzeilen und umgeht keine Sicherheitsabfrage.
//
// Nur eine feste Abfrage (mtop.aliexpress.fc.gateway.campaign.data) für eine
// Code-Seite auf aliexpress.com; sonst nichts. Die Code-Seite liefert ihre
// Länder in Abschnitten: sequence 1, 2, … mit excludes = Kennungen der schon
// gelieferten Module (durch ";" getrennt), wie die Seite selbst. Anfragen
// kommen per window.postMessage vom Kästchen (src/content/coupon-panel.js),
// die Antwort geht auf demselben Weg zurück — je Anfrage genau eine. Die
// Nachrichtennamen stehen auch in src/shared/messages.js (COUPON_BRIDGE);
// tests/manifest.test.mjs prüft, dass sie gleich sind.

(function () {
  const REQUEST = 'nochbilliger-coupon-codes-request';
  const ANSWER = 'nochbilliger-coupon-codes-answer';
  const API = 'mtop.aliexpress.fc.gateway.campaign.data';
  const MTOP_TIMEOUT_MS = 7000;
  const TIMEOUT_MS = 7500; // eigene Frist, etwas länger als die von mtop

  function cookieValue(name, key) {
    const match = document.cookie.match(new RegExp(`(?:^|;\\s*)${name}=([^;]*)`));
    if (!match) return '';
    return new URLSearchParams(decodeURIComponent(match[1])).get(key) || '';
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.type !== REQUEST) return;
    const { id, url, sequence, excludes, region, currency } = event.data;
    if (!/^https:\/\/([a-z0-9-]+\.)*aliexpress\.com\//.test(String(url))) return;
    if (!/^[A-Z]{2}$/.test(String(region)) || !/^[A-Z]{3}$/.test(String(currency))) return;
    if (!Number.isInteger(sequence) || sequence < 1 || sequence > 20) return;
    if (!/^[0-9;]*$/.test(String(excludes ?? ''))) return;
    let answered = false;
    let timer = null;
    const reply = (answer) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      window.postMessage({ type: ANSWER, id, ...answer }, location.origin);
    };
    const request = window.lib?.mtop?.request;
    if (typeof request !== 'function') {
      reply({ ok: false, error: 'no-mtop' });
      return;
    }
    // Land und Währung nennt das Kästchen (danach merkt es die Codes), die Sprache wie die Seite.
    const params = {
      aeCurrency: currency,
      aeLocale: cookieValue('aep_usuc_f', 'b_locale') || 'en_US',
      aeRegion: region,
      aeDevice: 'pc',
      device: 'pc',
      url: String(url),
      sequence,
      excludes: String(excludes ?? ''),
    };
    timer = setTimeout(() => reply({ ok: false, error: 'timeout', ret: [] }), TIMEOUT_MS);
    try {
      // mtop ruft die Rückrufe auf und gibt zusätzlich ein Promise zurück; dessen Ablehnung ist schon beantwortet.
      request({ api: API, v: '1.0', type: 'POST', dataType: 'json', timeout: MTOP_TIMEOUT_MS,
        data: { fcGroup: 'campaign-data', fcName: 'index', params: JSON.stringify(params) } },
      (res) => reply({ ok: true, ret: res?.ret || [], data: res?.data?.resultValue?.data || {} }),
      (err) => reply({ ok: false, ret: err?.ret || [], error: 'mtop' }))?.catch?.(() => {});
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err) });
    }
  });
})();
