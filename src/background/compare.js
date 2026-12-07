// Dienst im Hintergrund: Preisvergleich als Aufruf des Suchdienstes (POST /v2/compare,
// Vertrag compare-contracts.js). Nur der Dienst spricht mit dem
// Suchdienst; das Inhaltsskript (compare-run.js) baut die Anfrage und zeigt die Antwort.
//
// createCompareHandlers({ fetchImpl, serviceUrl?, timeoutMs?, callMs?, keepAlive? }) →
// { [V2_COMPARE]: async ({ request }) → { ok: true, answer } | { ok: true, pending: true, search }
//     | { ok: false, reason, status? },
//   [V2_COMPARE_ABORT]: async ({ runId }) → { ok },
//   [V2_COMPARE_CARDS]: async ({ cards }) → { ok: true, status } | { ok: false, reason } }
//
// Browsersuche: Trägt eine Zwischenantwort eine gültige Suchaufgabe (search), geht sie sofort als
// { ok: true, pending: true, search } an das Seitenskript; es startet die Suchen und schickt
// dieselbe Anfrage erneut. Das Kartenpaket (V2_COMPARE_CARDS) geht nach erneuter Prüfung der
// Zustimmung unmittelbar vor dem Senden an POST /v2/compare/cards.
//
// Chrome beendet den Service Worker, wenn eine fetch-Antwort länger als 30 s braucht; der Dienst
// arbeitet bis 45 s. Darum wartet ein Einzelaufruf höchstens callMs (27 s). Ist der Vergleich bis
// dahin nicht fertig, antwortet der Dienst { runId, live: true, pending: true } und rechnet weiter;
// derselbe Aufruf noch einmal hängt sich an. Der Hintergrund wiederholt ihn sofort, bis eine fertige
// Antwort kommt oder die Gesamtfrist timeoutMs abläuft. Ein Dienst ohne pending antwortet gleich
// fertig. Frist und Abbruch gelten bis nach dem vollständigen Lesen des Antwortkörpers.
//
// Die Anfrage wird vor dem Senden streng geprüft (eigener Fehler, kein Netz). Aus der Antwort
// fallen unbekannte Felder weg (ein neuerer Dienst darf mehr schicken), danach gilt sie streng;
// die runId muss die der Anfrage sein. live false ist eine gültige Antwort: das Panel zeigt dann
// einen Fehlerzustand, das Dashboard die Spur. Netz nur an serviceUrl, ohne Cookies.
//
// Klassisches Skript (globalThis.NOCHBILLIGER_COMPARE_BG), vom Dienst per importScripts nach
// messages.js, extension-contracts.js und compare-contracts.js geladen.

(function (root) {
  const load = (name, path) => root[name] || (typeof module === 'object' && typeof require === 'function' ? require(path) : null);
  const shared = load('NOCHBILLIGER_SHARED', '../shared/messages.js');
  const C = load('NOCHBILLIGER_CONTRACTS', '../../../../shared/zack-billiger/extension-contracts.js');
  const K = load('NOCHBILLIGER_COMPARE', '../../../../shared/zack-billiger/compare-contracts.js');
  if (!shared || !C || !K) throw new Error('compare.js braucht messages.js, extension-contracts.js und compare-contracts.js davor');
  const { MESSAGES, SEARCH_SERVICE_URL } = shared;

  // Gesamtfrist eines Vergleichs über alle Einzelaufrufe: Dienst bis 45 s, dazu Übertragung.
  const TIMEOUT_MS = 65 * 1000;
  // Frist je Einzelaufruf, unter den 30 s, nach denen Chrome den Service Worker beendet.
  const CALL_MS = 27 * 1000;
  // Höchstens so viele Einzelaufrufe je Vergleich (Schutz vor einem Dienst, der sofort pending sagt).
  const MAX_CALLS = 8;
  // Frist für das Kartenpaket der Browsersuche (der Dienst nimmt es ohne Modell oder API an).
  const CARDS_MS = 8000;
  const MAX_RATE_RETRY_MS = 5000;

  const isObject = (value) => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

  /** Ein Aufruf eines Extension-APIs hält den Service Worker zwischen zwei Einzelaufrufen wach. */
  const defaultKeepAlive = () => root.chrome?.runtime?.getPlatformInfo?.();

  /** Verspricht die Ablehnung, sobald signal abbricht (auch wenn der Antwortkörper hängen bleibt). */
  const whenAborted = (signal) => new Promise((_, reject) => {
    if (signal.aborted) reject(signal.reason);
    else signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  });

  // allowed(): Zustimmung (Hauptschalter und Teilen), unmittelbar vor jedem Aufruf erneut gefragt,
  // auch vor jeder Wiederholung: ein Widerruf während eines Laufs schickt nichts mehr.
  function createCompareHandlers({ fetchImpl, serviceUrl = SEARCH_SERVICE_URL, timeoutMs = TIMEOUT_MS, callMs = CALL_MS, keepAlive = defaultKeepAlive, retryOnRateLimit = false, allowed = async () => true } = {}) {
    if (typeof fetchImpl !== 'function') throw new TypeError('createCompareHandlers braucht fetchImpl');
    const base = String(serviceUrl || '').replace(/\/+$/, '');
    // Laufende Vergleiche je runId: ein Abbruch spart dem Dienst Zeit und Geld.
    const running = new Map();

    /**
     * Ein Einzelaufruf mit eigener Frist (callMs, höchstens die Restzeit des Vergleichs). Frist und
     * Abbruch des Vergleichs gelten, bis der Körper gelesen ist. → { raw } | { ok: false, reason, status? }.
     */
    async function once(request, outer, ms) {
      const controller = new AbortController();
      const forward = () => controller.abort(outer.reason);
      if (outer.aborted) forward();
      else outer.addEventListener('abort', forward, { once: true });
      const timer = setTimeout(() => controller.abort('timeout'), Math.max(0, ms));
      const aborted = whenAborted(controller.signal);
      aborted.catch(() => {});
      try {
        const response = await Promise.race([fetchImpl(`${base}/v2/compare`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(request),
          credentials: 'omit',
          signal: controller.signal,
        }), aborted]);
        if (!response.ok) {
          const wait = retryOnRateLimit && response.status === 429
            ? Number(response.headers?.get('retry-after')) * 1000 : 0;
          return { ok: false, reason: 'http', status: response.status, ...(wait > 0 ? { wait } : {}) };
        }
        let raw = null;
        try {
          raw = await Promise.race([response.json(), aborted]);
        } catch (err) {
          if (controller.signal.aborted) throw err;
          raw = null;
        }
        return { raw };
      } catch {
        const reason = controller.signal.reason;
        return { ok: false, reason: reason === 'timeout' ? 'timeout' : controller.signal.aborted ? 'aborted' : 'network' };
      } finally {
        clearTimeout(timer);
        outer.removeEventListener('abort', forward);
        // Ein noch offener Körper wird nicht weitergelesen.
        if (!controller.signal.aborted) controller.abort('done');
      }
    }

    async function compare(message) {
      const request = message?.request;
      if (!base) return { ok: false, reason: 'no_service' };
      const ask = K.validate(K.SCHEMAS.COMPARE_REQUEST, request);
      if (!ask.ok) return { ok: false, reason: 'invalid', detail: String(ask.errors?.[0] || '').slice(0, 200) };
      running.get(request.runId)?.abort('aborted');
      const controller = new AbortController();
      running.set(request.runId, controller);
      const until = Date.now() + timeoutMs;
      const timer = setTimeout(() => controller.abort('timeout'), timeoutMs);
      let retried = false;
      try {
        for (let calls = 1; ; calls += 1) {
          if (!(await allowed())) return { ok: false, reason: 'no_consent' };
          if (controller.signal.aborted) return { ok: false, reason: controller.signal.reason === 'timeout' ? 'timeout' : 'aborted' };
          const got = await once(request, controller.signal, Math.min(callMs, until - Date.now()));
          if (controller.signal.aborted) return { ok: false, reason: controller.signal.reason === 'timeout' ? 'timeout' : 'aborted' };
          if (!('raw' in got)) {
            const { wait, ...failure } = got;
            if (retried || !(wait > 0 && wait <= MAX_RATE_RETRY_MS && Date.now() + wait < until)) return failure;
            retried = true;
            await new Promise((resolve) => {
              const done = () => {
                clearTimeout(retryTimer);
                controller.signal.removeEventListener('abort', done);
                resolve();
              };
              const retryTimer = setTimeout(done, wait);
              controller.signal.addEventListener('abort', done);
            });
            continue;
          }
          const raw = got.raw;
          // Noch nicht fertig: derselbe Aufruf hängt sich beim Dienst wieder an den Vergleich.
          if (isObject(raw) && raw.pending === true && raw.live === true) {
            if (raw.runId !== request.runId) return { ok: false, reason: 'invalid', detail: 'Antwort für einen anderen Lauf' };
            // Suchaufgabe der Browsersuche: sofort ans Seitenskript, das danach erneut fragt.
            if (request.browserSearch === true && K.validate(K.SCHEMAS.COMPARE_SEARCH, raw.search).ok) return { ok: true, pending: true, search: raw.search };
            if (calls >= MAX_CALLS) return { ok: false, reason: 'timeout' };
            try { Promise.resolve(keepAlive?.()).catch(() => {}); } catch { /* nur Wachhalten */ }
            continue;
          }
          const answer = C.stripUnknown(K.SCHEMAS.COMPARE_RESPONSE, raw);
          const check = K.validate(K.SCHEMAS.COMPARE_RESPONSE, answer);
          if (!check.ok) return { ok: false, reason: 'invalid', detail: String(check.errors?.[0] || '').slice(0, 200) };
          if (answer.runId !== request.runId) return { ok: false, reason: 'invalid', detail: 'Antwort für einen anderen Lauf' };
          return { ok: true, answer };
        }
      } finally {
        clearTimeout(timer);
        if (running.get(request.runId) === controller) running.delete(request.runId);
      }
    }

    async function abort(message) {
      const runId = isObject(message) ? message.runId : null;
      running.get(runId)?.abort('aborted');
      return { ok: true };
    }

    /** Kartenpaket der Browsersuche: streng geprüft, Zustimmung unmittelbar vor dem Senden. */
    async function cards(message) {
      const body = message?.cards;
      if (!base) return { ok: false, reason: 'no_service' };
      if (!K.validate(K.SCHEMAS.COMPARE_CARDS_REQUEST, body).ok) return { ok: false, reason: 'invalid' };
      if (!(await allowed())) return { ok: false, reason: 'no_consent' };
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort('timeout'), CARDS_MS);
      try {
        const response = await fetchImpl(`${base}/v2/compare/cards`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          credentials: 'omit',
          signal: controller.signal,
        });
        if (!response.ok) {
          const wait = retryOnRateLimit && response.status === 429
            ? Number(response.headers?.get('retry-after')) * 1000 : 0;
          return { ok: false, reason: 'http', status: response.status, ...(wait > 0 ? { wait } : {}) };
        }
        const raw = await response.json();
        return isObject(raw) && K.CARD_STATUSES.includes(raw.status) ? { ok: true, status: raw.status } : { ok: false, reason: 'invalid' };
      } catch {
        return { ok: false, reason: controller.signal.aborted ? 'timeout' : 'network' };
      } finally {
        clearTimeout(timer);
      }
    }

    return { [MESSAGES.V2_COMPARE]: compare, [MESSAGES.V2_COMPARE_ABORT]: abort, [MESSAGES.V2_COMPARE_CARDS]: cards };
  }

  const api = Object.freeze({ TIMEOUT_MS, CALL_MS, MAX_CALLS, CARDS_MS, createCompareHandlers });
  root.NOCHBILLIGER_COMPARE_BG = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
