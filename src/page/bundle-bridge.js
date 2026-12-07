// Brücke im Seitenkontext (world: MAIN) auf den Kombi-Knaller-Seiten
// (/ssr/300000512/…). Drei Operationen, Anfrage per window.postMessage, je
// Anfrage genau eine Antwort mit derselben id:
// - op "init": die eingebetteten Daten der Seite (window.__INIT_DATA__) als
//   reine Daten-Kopie — die Kombi-Leiste liest daraus Kategorien und erste Seite.
// - op "page": eine Seite einer Kategorie über die Bibliothek, mit der die Seite
//   selbst nachlädt (window.lib.mtop, Schnittstelle
//   mtop.aliexpress.fc.gateway.campaign.data). AliExpress signiert die Abfrage
//   selbst; die Erweiterung fälscht keine Kopfzeilen und umgeht keine
//   Sicherheitsabfrage. Die Parameter baut die Leiste (bundle-deals.js
//   campaignParams); jeder Abruf ist vorher vom Abrufplaner freigegeben
//   (fetch-client.js, Auftragsart bundle).
// - op "detail": öffnet das Produkt-Pop-up der Seite für einen Treffer der Kombi-Leiste,
//   genau wie das + auf einer Karte (window._mini_detail_.openMiniDetail). Dort legt der
//   Nutzer selbst in den Warenkorb; die Brücke bestellt nichts.
// Nur diese eine Schnittstelle, keine Adressen von außen. Nachrichtennamen wie
// BUNDLE_BRIDGE in src/shared/messages.js (manifest.test.mjs prüft das).

(function () {
  const REQUEST = 'nochbilliger-bundle-request';
  const ANSWER = 'nochbilliger-bundle-answer';
  const API = 'mtop.aliexpress.fc.gateway.campaign.data';
  const MTOP_TIMEOUT_MS = 7000;
  const TIMEOUT_MS = 7500; // eigene Frist, etwas länger als die von mtop
  const PARAMS_MAX = 24576; // wie BUNDLE_PARAMS_MAX (fetch-contracts.js)
  const INIT_MAX = 8 * 1024 * 1024; // größere eingebettete Daten werden nicht kopiert

  // Wie die Seite ihr Pop-up selbst öffnet: sourceType 570 = Kombi-Knaller, damit
  // der Kombi-Preis gilt; BundleDeals2 nennt zusätzlich den Kanal.
  const DETAIL_SOURCE = 570;
  const DETAIL_CHANNEL = { BundleDeals2: 'nnGlobal' };

  function initCopy() {
    try {
      const text = JSON.stringify(window.__INIT_DATA__ ?? null);
      return text && text.length <= INIT_MAX ? JSON.parse(text) : null;
    } catch {
      return null; // zirkulär oder nicht lesbar
    }
  }

  window.addEventListener('message', (event) => {
    if (event.source !== window || event.data?.type !== REQUEST) return;
    const { id, op } = event.data;
    if (typeof id !== 'string' || !id || id.length > 120) return;
    let answered = false;
    let timer = null;
    const reply = (answer) => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      window.postMessage({ type: ANSWER, id, ...answer }, location.origin);
    };
    if (op === 'init') {
      const init = initCopy();
      reply(init ? { ok: true, init } : { ok: false, error: 'no-init' });
      return;
    }
    if (op === 'detail') {
      const productId = String(event.data.productId ?? '');
      const skuId = event.data.skuId == null ? null : String(event.data.skuId);
      // Die Seite übergibt die Nummer als Zahl: nur, was sich verlustfrei so schreiben lässt.
      if (!/^\d{6,16}$/.test(productId) || !Number.isSafeInteger(Number(productId)) || (skuId !== null && !/^\d{1,24}$/.test(skuId))) { reply({ ok: false, error: 'invalid' }); return; }
      const open = window._mini_detail_?.openMiniDetail;
      if (typeof open !== 'function') { reply({ ok: false, error: 'no-detail' }); return; }
      const channel = DETAIL_CHANNEL[String(location.pathname || '').split('/').pop()];
      try {
        open({ mode: 'full', requestParams: {
          productId: Number(productId), ...(skuId ? { selectedSkuId: skuId } : {}), sourceType: DETAIL_SOURCE, ...(channel ? { channel } : {}),
        } });
        reply({ ok: true });
      } catch (err) {
        reply({ ok: false, error: String(err?.message || err).slice(0, 120) });
      }
      return;
    }
    if (op !== 'page') return;
    let params = '';
    try { params = JSON.stringify(event.data.params); } catch { params = ''; }
    if (!params || params[0] !== '{' || params.length > PARAMS_MAX) {
      reply({ ok: false, error: 'invalid', ret: [] });
      return;
    }
    // Letzte Prüfung direkt vor dem Abruf: nie aus einem Hintergrund-Tab oder unter einer
    // Sicherheitsabfrage (AliExpress' Schieberegler-Seite).
    if (document.visibilityState !== 'visible' || document.getElementById('baxia-punish')) {
      reply({ ok: false, error: 'not-now', ret: [] });
      return;
    }
    const request = window.lib?.mtop?.request;
    if (typeof request !== 'function') {
      reply({ ok: false, error: 'no-mtop', ret: [] });
      return;
    }
    timer = setTimeout(() => reply({ ok: false, error: 'timeout', ret: [] }), TIMEOUT_MS);
    try {
      // mtop ruft die Rückrufe auf und gibt zusätzlich ein Promise zurück; dessen Ablehnung ist schon beantwortet.
      request({ api: API, v: '1.0', type: 'POST', dataType: 'json', timeout: MTOP_TIMEOUT_MS,
        data: { fcGroup: 'campaign-data', fcName: 'index', params } },
      (res) => reply({ ok: true, ret: res?.ret || [], data: res?.data?.resultValue || null }),
      (err) => reply({ ok: false, ret: err?.ret || [], error: 'mtop' }))?.catch?.(() => {});
    } catch (err) {
      reply({ ok: false, error: String(err?.message || err).slice(0, 120), ret: [] });
    }
  });
})();
