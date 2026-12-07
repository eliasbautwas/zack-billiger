// Ein gemeinsamer Beobachter der Seite für alle Seitenskripte (Ausblenden und
// Mitlesen, Pop-ups, AliExpress aufräumen, Gutschein-Kästchen): ein MutationObserver
// je Tab statt einer je Skript. AliExpress baut ständig um; jede Änderung liefe
// sonst mehrfach durch Skriptcode.
//
// Hier wird jede Änderung einmal vorsortiert und an die Abonnenten gebündelt
// weitergegeben:
// - eigene Oberfläche (OWN_UI) zählt nie, weder als Ziel noch als eingefügter
//   Knoten — sonst löste das eigene Panel immer neue Durchläufe aus;
// - Skripte, Stile und ähnliche Knoten ohne sichtbaren Inhalt zählen nicht;
// - Attribute nur, wenn ein Abonnent genau dieses Attribut braucht, und
//   Textänderungen (characterData) nur für Abonnenten, die sie wollen;
// - je Abonnent höchstens ein Aufruf je `delay`, auch wenn die Seite ohne
//   Pause weiter umbaut (gebündelt ab der ersten Änderung, nicht erst nach
//   einer Ruhepause, die auf manchen Seiten nie kommt).
// Kein Messen (Layout) hier: was teuer ist, entscheidet der Abonnent nur für
// seine Kandidaten.

(function (root) {
  // Eigene Oberfläche: Kennung mit „nochbilliger“ vorn (Panels, Gutschein-Kästchen)
  // oder das Attribut data-zack-billiger. Pop-up-Blocker, AliExpress aufräumen und
  // Ausblenden lassen alles darin und darunter in Ruhe.
  const OWN_UI = '[id^="nochbilliger"], [data-zack-billiger]';
  const INERT = new Set(['SCRIPT', 'STYLE', 'LINK', 'META', 'NOSCRIPT', 'TEMPLATE']);

  const elementOf = (node) => (node?.nodeType === 1 ? node : node?.parentElement || null);

  /** Liegt der Knoten in der eigenen Oberfläche (oder ist sie)? */
  function isOwnUi(node) {
    const el = elementOf(node);
    return Boolean(el?.closest?.(OWN_UI));
  }

  /** Eingefügter oder entfernter Knoten, der zur Seite zählt. */
  function isPageNode(node) {
    if (node?.nodeType === 3) return true;
    if (node?.nodeType !== 1 || INERT.has(node.tagName)) return false;
    return !node.matches?.(OWN_UI);
  }

  const emptyBatch = () => ({ added: new Set(), parents: new Set(), changed: new Set(), texts: new Set() });
  const batchSize = (b) => b.added.size + b.parents.size + b.changed.size + b.texts.size;

  /**
   * Beobachter über `document`. env: { document, MutationObserver, setTimeout,
   * clearTimeout, onError } (Tests geben eigene; im Browser die globalen).
   */
  function createPageWatch(env = {}) {
    const doc = env.document || root.document;
    const Observer = env.MutationObserver || root.MutationObserver;
    const later = env.setTimeout || ((fn, ms) => root.setTimeout(fn, ms));
    const cancel = env.clearTimeout || ((id) => root.clearTimeout(id));
    const onError = env.onError || ((err) => root.console?.error?.(err));
    const subscribers = [];
    let observer = null;
    let observedKey = '';

    // Beobachtet wird, was die aktiven Abonnenten zusammen brauchen; ohne aktive gar nichts.
    function reobserve() {
      const active = subscribers.filter((s) => s.active);
      const attributes = [...new Set(active.flatMap((s) => [...s.attributes]))].sort();
      const characterData = active.some((s) => s.characterData);
      const key = active.length ? `${characterData}|${attributes.join(',')}` : '';
      if (key === observedKey) return;
      observedKey = key;
      if (!key) { observer?.disconnect(); return; }
      if (!observer) observer = new Observer(onRecords);
      const options = { childList: true, subtree: true, characterData };
      if (attributes.length) Object.assign(options, { attributes: true, attributeFilter: attributes });
      observer.observe(doc.documentElement, options);
    }

    function flush(sub) {
      const batch = sub.batch;
      sub.batch = emptyBatch();
      sub.timer = null;
      if (!sub.active || !batchSize(batch)) return;
      try { sub.onChange(batch); } catch (err) { onError(err); }
    }

    function onRecords(records) {
      const active = subscribers.filter((s) => s.active);
      if (!active.length) return;
      for (const record of records) {
        const target = record.target;
        const el = elementOf(target);
        // Abgetrennte Knoten und Änderungen in der eigenen Oberfläche zählen nicht.
        if (!el || target.isConnected === false || INERT.has(el.tagName) || el.closest?.(OWN_UI)) continue;
        if (record.type === 'childList') {
          const added = [];
          for (const node of record.addedNodes || []) {
            if (!isPageNode(node)) continue;
            // Text an der Stelle seines Elements: dieses Element hat sich geändert.
            added.push(node.nodeType === 1 ? node : el);
          }
          const removed = [...(record.removedNodes || [])].some(isPageNode);
          if (!added.length && !removed) continue;
          for (const sub of active) {
            sub.batch.parents.add(el);
            for (const node of added) sub.batch.added.add(node);
          }
        } else if (record.type === 'attributes') {
          for (const sub of active) if (sub.attributes.has(record.attributeName)) sub.batch.changed.add(el);
        } else if (record.type === 'characterData') {
          for (const sub of active) if (sub.characterData) sub.batch.texts.add(el);
        }
      }
      for (const sub of active) {
        if (!sub.timer && batchSize(sub.batch)) sub.timer = later(() => flush(sub), sub.delay);
      }
    }

    /**
     * Abonnieren. options: { attributes?: string[], characterData?: bool,
     * delay?: ms, active?: bool, onChange(batch) }. batch (je Menge Elemente):
     * added — eingefügte Elemente (bei Text das Element darum), parents —
     * Elemente, deren Kinder sich geändert haben, changed — Elemente mit
     * geändertem Attribut (nur die abonnierten), texts — Elemente, deren Text
     * sich geändert hat (nur mit characterData). Rückgabe: { setActive(on) }.
     */
    function subscribe({ attributes = [], characterData = false, delay = 100, active = true, onChange }) {
      const sub = { attributes: new Set(attributes), characterData: Boolean(characterData), delay, active: Boolean(active), onChange, batch: emptyBatch(), timer: null };
      subscribers.push(sub);
      reobserve();
      return {
        setActive(on) {
          if (sub.active === Boolean(on)) return;
          sub.active = Boolean(on);
          if (!sub.active) {
            if (sub.timer) cancel(sub.timer);
            sub.timer = null;
            sub.batch = emptyBatch();
          }
          reobserve();
        },
      };
    }

    return { subscribe, observing: () => observedKey };
  }

  const api = { OWN_UI, isOwnUi, createPageWatch };
  // Im Browser ein Beobachter für alle Skripte des Tabs.
  if (root.document?.documentElement && typeof root.MutationObserver === 'function') {
    Object.assign(api, createPageWatch());
  }
  root.NOCHBILLIGER_PAGE_WATCH = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
