// Nachgelesene Angebotsseiten aus dem Preisvergleich in den Postausgang (offer-store.js),
// nur mit Mitlesen und Teilen. Gesucht wird ausschließlich in der gemeinsamen Datenbank.

(function (root) {
  const shared = root.NOCHBILLIGER_SHARED || (typeof module === 'object' && typeof require === 'function' ? require('../shared/messages.js') : null);
  if (!shared) throw new Error('store-v2.js braucht messages.js davor (NOCHBILLIGER_SHARED)');
  const { MESSAGES } = shared;

  const reasonOf = (err) => String(err?.message || err || 'Speicher nicht verfügbar');

  // Jede Antwort mit ok; Ausnahmen des Speichers werden zu { ok: false, reason }.
  const guarded = (fn) => async (message) => {
    try {
      return await fn(message && typeof message === 'object' ? message : {});
    } catch (err) {
      return { ok: false, reason: reasonOf(err) };
    }
  };

  /**
   * store: OfferStore (putOutbox). readAlong: () → bool | Promise<bool>,
   * im Dienst `async () => (await readSettings()).recording`.
   */
  function createStoreHandlers(store, { readAlong, sharing = () => false, onOutbox = () => {} } = {}) {
    if (!store) throw new TypeError('createStoreHandlers braucht einen OfferStore');
    if (typeof readAlong !== 'function') throw new TypeError('createStoreHandlers braucht readAlong (Schalter Mitlesen)');
    const recording = async () => (await readAlong()) === true;

    // Fehler des Postausgangs lassen die Antwort nicht scheitern.
    async function share(entries) {
      if (!entries.length || (await sharing()) !== true) return;
      try {
        if (await store.putOutbox(entries, { share: true, allowed: sharing })) onOutbox();
      } catch (err) {
        console.error(err);
      }
    }

    return {
      // Im Preisvergleich nachgelesene Angebotsseiten in den Postausgang (nur mit Mitlesen und Teilen).
      [MESSAGES.V2_DETAILS_PUT]: guarded(async ({ details }) => {
        if (!Array.isArray(details)) return { ok: false, reason: 'details: Liste erwartet' };
        if (!(await recording())) return { ok: true };
        await share(details.filter((d) => d && typeof d === 'object').map((d) => ({ ...d, type: 'details' })));
        return { ok: true };
      }),
    };
  }

  const api = Object.freeze({ createStoreHandlers });
  root.NOCHBILLIGER_STORE_V2 = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
