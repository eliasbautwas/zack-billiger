// The browser resolves its UI language and falls back to the manifest's default locale.
(function (root) {
  function create(getMessage, uiLanguage) {
    const language = getMessage('locale') === 'de' ? 'de' : 'en';
    const englishLocale = /^en(?:-|$)/i.test(uiLanguage) ? uiLanguage : 'en';
    const locale = language === 'de' ? 'de-DE' : englishLocale;
    const pluralRules = new Intl.PluralRules(locale);
    const listFormat = new Intl.ListFormat(locale, { style: 'short' });
    const integer = new Intl.NumberFormat(locale, { maximumFractionDigits: 0 });
    const message = (key, vars = {}) => getMessage(key).replace(/\{(\w+)\}/g,
      (match, name) => Object.hasOwn(vars, name) ? String(vars[name]) : match);
    const escape = (text) => text.replace(/[&<>"']/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const pluralKey = (key, n) => key + (pluralRules.select(n) === 'one' ? 'One' : 'Other');

    function apply(document) {
      document.documentElement.lang = language;
      for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = message(node.dataset.i18n);
      for (const attr of ['title', 'aria-label']) {
        for (const node of document.querySelectorAll('[data-i18n-' + attr + ']')) {
          node.setAttribute(attr, message(node.getAttribute('data-i18n-' + attr)));
        }
      }
    }

    return Object.freeze({
      language, locale, message, apply, pluralKey,
      integer: (n) => integer.format(n),
      list: (items) => listFormat.format(items),
      html: (key, vars) => escape(message(key, vars)),
    });
  }

  if (typeof module !== 'undefined' && module.exports) {
    // Offline tools and tests use the German reference copy by default.
    const catalog = require('../../_locales/de/messages.json');
    module.exports = create((key) => catalog[key]?.message || '', 'de');
  } else {
    const api = root.chrome.i18n;
    root.NOCHBILLIGER_I18N = create((key) => api.getMessage(key), api.getUILanguage());
  }
})(globalThis);
