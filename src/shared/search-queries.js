// Adresse der AliExpress-Suchseite für einen Suchbegriff (Abrufe der
// Browser-Suche, fetch-client.js). Reine Funktion; klassisches Skript
// (Seitenkontext und Node-Tests).

(function (root) {
  /**
   * Adresse der AliExpress-Suche für einen Begriff: Sonderzeichen ("/") nur im
   * Suchtext, nie im Pfad — sonst leitet AliExpress auf eine 404-Seite um.
   * page > 1: weitere Ergebnisseite (je 60 Treffer).
   */
  function searchUrl(query, origin, page = 1) {
    const slug = String(query).replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+/g, '-') || 'search';
    const params = new URLSearchParams({ SearchText: query });
    if (page > 1) params.set('page', String(page));
    return `${origin}/w/wholesale-${encodeURIComponent(slug)}.html?${params}`;
  }

  const api = { searchUrl };
  root.NOCHBILLIGER_SEARCH = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
