// AliExpress-Stückpreisangabe ("0,66€/Stück") in Angebotstexten lesen (offer-read.js).
// Reine Funktion ohne Seite, Speicher oder Netzwerk — dadurch prüfbar.
// Klassisches Skript: läuft im Seitenkontext und in Node-Tests (require).

(function (root) {
  // AliExpress' eigene Angabe: "20 Paare,1,25€/Paar", "4 Stück,1€/Stück", "0,66€/Stück".
  const UNIT_CHIP_RE = /(?:(\d{1,4})\s*(stücke?|paare?|pcs|pairs?|sets?)\s*,\s*)?(?:€\s*)?(\d+(?:[.,]\d{1,2})?)\s*(?:€\s*)?\/\s*(stück|paar|pc|pcs|piece|pair|set)\b/iu;

  function cleanSpaces(text) {
    return String(text ?? '').replace(/ /g, ' ').replace(/\s+/g, ' ').trim();
  }

  function toNumber(text) {
    const n = Number.parseFloat(String(text).replace(',', '.'));
    return Number.isFinite(n) ? n : null;
  }

  /** AliExpress-Stückpreisangabe lesen: { count?, unit, unitPrice } je Stück oder Set. */
  function parseUnitChip(text) {
    const m = cleanSpaces(text).match(UNIT_CHIP_RE);
    if (!m) return null;
    const unitWord = m[4].toLowerCase();
    const isPair = /^paar|^pair/.test(unitWord);
    const isSet = unitWord === 'set';
    const unitPrice = toNumber(m[3]);
    if (unitPrice == null || unitPrice <= 0) return null;
    const count = m[1] ? Number(m[1]) * (/^paar|^pair/i.test(m[2]) ? 2 : 1) : null;
    return {
      count,
      unit: isSet ? 'set' : 'piece',
      unitPrice: isPair ? unitPrice / 2 : unitPrice,
      text: cleanSpaces(m[0]),
    };
  }

  const api = {
    parseUnitChip,
  };
  root.NOCHBILLIGER_MATCH = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
