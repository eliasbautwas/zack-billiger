// Erkennt Druck-Elemente ("Dark Patterns") auf AliExpress: ablaufende Timer,
// Dringlichkeits- und Knappheitshinweise, Münz-Rabatte und Neukunden-Köder,
// Werbe-Aufkleber ("Top selling", "Great price in last month", "30-day lowest price",
// die Bild-Aufkleber "Schnell & kostenlos" und "Super Angebote" vor dem Titel),
// Ratenwerbung ("Zinsfrei 3 × 13,21€"), Warenkorb-Knopf und Sterne auf Produktkarten.
// Keine Seitenänderung: die Funktionen bekommen Text oder gemessene Eigenschaften
// und antworten, ob etwas ausgeblendet werden darf. Dadurch ohne echte Seite prüfbar.
//
// AliExpress ändert bei jedem Update die Klassennamen (`price--lastOrigin--vV459Fr`),
// deshalb zählt zuerst die Form (Uhrzeit-Muster, ganzer Text eines Elements, ein
// Text, der sekündlich herunterzählt), dann stabile Namensbestandteile ohne Hash.
// Texte gibt es auf Deutsch und Englisch.
//
// Im Zweifel bleibt alles sichtbar: Es wird nur ein Element ausgeblendet, dessen
// GANZER Text der Hinweis ist. Preise, Versand, Lieferzeit, Steuerhinweis,
// kommender Preis, Zoll-Hinweis, Anzeigen-Kennzeichnung, Bewertungen, Bestand
// ("88879 available") und der Aufkleber "Choice" sind nie Ziel.

(function (root) {
  const MAX_TEXT = 60; // längere Texte sind Inhalt, kein Hinweis
  const norm = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();

  const MONEY = '(?:[€$£]\\s*)?\\d[\\d.,]*\\s*(?:[€$£]|eur|usd)?';
  const DAYS = '(?:d|days?|tage?n?|t)';
  const UNIT = '(?:d|days?|tage?n?|t|h|hrs?|hours?|std\\.?|stunden?|m|mins?|minuten?|min\\.?|s|secs?|sek\\.?|sekunden?)';
  const CLOCK = `(?:\\d+\\s*${DAYS}\\.?\\s*)?\\d{1,2}\\s*:\\s*\\d{2}\\s*:\\s*\\d{2}`;
  const UNITS = `(?:\\d{1,2}\\s*${UNIT}\\s*){3,4}`; // "2d 03h 15m", "02 Std 15 Min 10 Sek", mindestens drei Einheiten
  const SPAN = '\\d{1,3}\\s*(?:days?|hours?|hrs?|tage?n?|std\\.?|stunden?)'; // "2 days", "5 Std." — nur zusammen mit ends/noch/left
  const DEAL = '(?:(?:sale|deal|offer|angebot|aktion|rabatt)\\s+)?';
  const ENDS = `${DEAL}(?:endet|ending|ends?)(?:\\s+in)?:?\\s*|(?:nur\\s+)?noch\\s+|time left:?\\s*|verbleibend:?\\s*`;

  const RULES = [
    // Ersparniswerbung aus den Empfehlungen (02.10.2026), nie der Preis selbst.
    ['discount', new RegExp(`^(?:save|spare|sparen)\\s+${MONEY}(?:\\s+(?:in|within)\\s+\\d+\\s*(?:h|hrs?|hours?|std\\.?|stunden?))?!?$|^-\\d+(?:[.,]\\d+)?\\s*%$|^\\d+(?:[.,]\\d+)?\\s*%\\s+(?:off|rabatt)$`, 'i')],
    ['badge', /^(?:sale|rabatt|super\s*deals?|super[ -]?angebote|sonderangebot|limited offer)$/i],
    // Ratenwerbung unter dem Preis: der Preis steht schon darüber.
    ['installment', new RegExp(`^(?:zinsfrei|interest[- ]free)\\s+\\d+\\s*[x×]\\s*${MONEY}$|^\\d+\\s*[x×]\\s*${MONEY}\\s+(?:zinsfrei|interest[- ]free)$`, 'i')],

    // Ablaufender Timer: "22:55:21", "Ends in 1d 22:55:21", "Endet in 03h 15m 10s",
    // "Ends in 2 days", "Noch 3 Tage", "5 hours left".
    ['timer', new RegExp(`^(?:${ENDS})?(?:${CLOCK}|${UNITS})$|^(?:${ENDS})${SPAN}!?$|^${SPAN}\\s+(?:left|übrig|verbleibend)!?$`, 'i')],
    // Dringlichkeit ohne Zahl.
    ['urgency', new RegExp(
      `^${DEAL}(?:ends?|ending|endet)\\s+(?:today|tonight|soon|heute|bald|in kürze|heute nacht)!?$`
      + '|^(?:limited[- ]time(?: offer| deal| sale)?|last chance|last day|flash (?:sale|deal)s?|lightning deals?|hurry(?:,? [\\w\\s]{1,25})?'
      + '|today only|only today|don\'?t miss (?:out|it)|while (?:stocks|supplies) last|limited (?:stock|quantity|quantities)'
      + '|zeitlich begrenzt(?:es angebot)?|nur für kurze zeit|letzte chance|letzter tag|blitz(?:angebot|deal)s?|beeil dich[\\w\\s,]{0,25}'
      + '|nur heute|heute nur|nicht verpassen|solange (?:der )?vorrat reicht|begrenzte (?:menge|stückzahl|anzahl))!?$', 'i')],
    // Knappheit und Zeitdruck durch andere Käufer.
    ['scarcity', new RegExp(
      '^only\\s+\\d+\\s+(?:left|remaining|available)(?:\\s+in stock)?!?$'
      + '|^\\d+\\s+left(?:\\s+in stock)?!?$'
      + '|^(?:almost (?:sold out|gone)|selling fast|going fast|low stock|nearly sold out|hot selling|selling out fast)!?$'
      + '|^\\d+\\+?\\s+(?:people|others|buyers|shoppers)\\s+(?:are\\s+)?(?:viewing|watching|have this in (?:their|the) cart|added (?:this )?to (?:their )?cart)(?: now| right now|.{0,20})$'
      + '|^\\d[\\d.,]*\\s*[km]?\\+?\\s+(?:sold|verkauft|bought|purchased|gekauft)\\s+(?:in|within|innerhalb|in den|in the)\\b.{0,25}$'
      + '|^\\d{1,3}\\s*%\\s*(?:claimed|sold|beansprucht|verkauft|vergriffen|reserviert)!?$'
      + '|^(?:in\\s+)?\\d+\\+?\\s+(?:carts|warenkörben)$'
      + '|^nur noch\\s+\\d+(?:\\s+(?:verfügbar|übrig|auf lager|stück))?!?$'
      + '|^(?:frühbucher(?:angebot|rabatt)?|early bird(?: deal| offer| price)?)(?:\\s*[,·]\\s*(?:nur noch\\s+\\d+\\s+übrig|only\\s+\\d+\\s+left))?!?$'
      + '|^(?:fast|bald) ausverkauft!?$|^schnell weg!?$|^geringer bestand$|^verkauft sich schnell!?$'
      + '|^\\d+\\+?\\s+(?:personen|käufer|kunden)\\s+(?:sehen|beobachten|haben)\\b.{0,40}$', 'i')],
    // Rabatt-Lockmittel: Münz-Rabatt, "mehr kaufen, mehr sparen", Neukunden-Köder.
    // Der Gutschein ab Mindestbestellwert ("2,00€ off on 18,00€") bleibt: Er führt zu
    // den Codes, die man beim Bezahlen eingeben kann.
    ['coupon', new RegExp(
      '^(?:extra|zusätzlich(?:e|er)?|additional)\\s+\\d+(?:[.,]\\d+)?\\s*%\\s*(?:off|rabatt|ermäßigung)?\\s*(?:with|mit|durch|via)\\s+(?:coins|münzen)$'
      + `|^(?:save|spare|sparen)\\s+(?:\\d+(?:[.,]\\d+)?\\s*%|${MONEY})\\s+(?:with|mit)\\s+(?:coins|münzen)$`
      + '|^(?:save more|spare mehr|mehr sparen)\\s+(?:on|with|ab|bei|mit)\\s+\\d+\\+?\\s*(?:items?|pieces?|pcs|artikeln?|stück)$'
      + `|^${MONEY}\\s+(?:saved|gespart),?\\s+(?:explore|entdecke|shop|kaufe)\\b.{0,50}$`
      + '|^(?:welcome deals?|new user (?:deals?|offer|only|exclusive)|new shoppers? (?:only|deals?)|for new users'
      + '|willkommens(?:angebot|deal|geschenk)e?|neukunden(?:angebot|deal|rabatt)e?|nur für neukunden)!?$', 'i')],
    // Werbe-Aufkleber: Verkaufsrang und selbst verliehene Preisurteile. Keine Pflichtangabe
    // (die ist "30-day lowest price") und nicht nachprüfbar.
    ['badge', new RegExp(
      '^(?:top selling on aliexpress|auf aliexpress meistverkauft|best ?sell(?:er|ing)(?: on aliexpress)?|#?\\d+\\s+best ?seller'
      + '|best price in similar (?:deals|items)|bester preis (?:bei|unter|in) ähnlichen (?:angeboten|artikeln)'
      + '|(?:great|good|best) price in (?:the )?last (?:month|\\d+ days)|(?:toller|guter|bester|super) preis im letzten monat'
      + '|best priced item|günstigster artikel|(?:compared|verglichen)\\s+(?:mit\\s+)?\\d+\\s*·\\s*.{1,25})!?$', 'i')],
    // 30-Tage-Tiefstpreis unter jedem Angebot: nicht belastbar, deshalb weg. Der Preis
    // selbst bleibt.
    ['badge', new RegExp(`^(?:niedrigster preis (?:seit|der letzten) 30 tag(?:e|en)?|30-day lowest price|lowest price in (?:the )?(?:last )?30 days)(?::?\\s*${MONEY})?$`, 'i')],
  ];

  // Aufkleber vor dem Produkttitel sind Bilder ohne Text (alt=""), erkennbar nur am
  // Bildnamen (eingebaute Liste, vom Dienst über useRules ergänzbar): "Schnell & kostenlos" (EU- und DE-Flagge) und "Super Angebote".
  // "Choice" (S135d2af8…, S1887a285…) und "Marke+" (Sd3587a28…, S833c1647…) bleiben,
  // unbekannte Bilder auch.
  const BADGE_IMAGES = Object.freeze(['S48f4137a4f334970b8a8e12c32f83cdds', 'Sf3185d7756c84d9f9919fe070e7a9c97A', 'Se68130362d444ef2a75627a80bebf09aA']);
  let badgeImages = BADGE_IMAGES;
  const badgeImageSelector = () => badgeImages.map((id) => `img[src*="/kf/${id}"]`).join(', ');
  const classifyImage = (src) => (badgeImages.some((id) => String(src ?? '').includes(`/kf/${id}`)) ? 'badge' : null);

  // Warenkorb-Knopf auf Produktkarten (Suche, Startseite, Empfehlungen): ein leeres Element mit
  // diesem Bild als Hintergrund. Die Klassennamen unterscheiden sich je Seite, das Bild nicht.
  const CART_ICONS = Object.freeze(['S7f30d81c064b4494a41c81eed1ca47eaR']);
  const isCartIcon = (backgroundImage) => CART_ICONS.some((id) => String(backgroundImage ?? '').includes(`/kf/${id}`));

  // Sternbewertung auf Produktkarten: die Zahl („4.9“) neben kleinen Sternbildern, danach
  // manchmal die Zahl der Bewertungen („(139)“). „x verkauft“ daneben bleibt.
  const isRating = (text) => /^[0-5](?:[.,]\d)?$/.test(norm(text));
  const isRatingCount = (text) => /^\(\d[\d.,]*\s*[kK+]*\)$/.test(norm(text));

  /** Bildkennungen des Dienstes (fetch-contracts.js readRules: badgeImages) zu den eingebauten nehmen. */
  function useRules(rules = {}) {
    badgeImages = [...new Set([...BADGE_IMAGES, ...(Array.isArray(rules?.badgeImages) ? rules.badgeImages : [])])];
  }

  /**
   * Ordnet den GANZEN Text eines Elements einer Art von Druck-Hinweis zu.
   * @param {string} text sichtbarer Text des Elements
   * @returns {'timer'|'urgency'|'scarcity'|'coupon'|'badge'|'installment'|null}
   */
  function classifyText(text) {
    const t = norm(text);
    if (t.length < 3 || t.length > MAX_TEXT) return null;
    for (const [kind, pattern] of RULES) if (pattern.test(t)) return kind;
    return null;
  }

  // Die Klasse "countdown" ist nur ein Hinweis: Timer ist der Baustein erst mit einer
  // Zeitangabe ("19:51:24", "2d 03h 15m"). Ein Betrag ("countdown-price", "19,99€") oder
  // ein festes Datum ("Starts: Oct 1, 00:00 CET") ist Information.
  const DATE_LIKE = /\b(?:jan|feb|mar|apr|may|mai|jun|jul|aug|sep|oct|okt|nov|dec|dez)[a-zä]*\.?\s+\d{1,2}\b|\b\d{1,2}\.\s?(?:\d{1,2}\.|jan|feb|mär|mar|apr|mai|jun|jul|aug|sep|okt|nov|dez)|\b\d{4}-\d{2}-\d{2}\b/i;
  const COUNTDOWN_CLASS = /count-?down/i;
  const CURRENCY = /[€$£¥]|\b(?:eur|usd|gbp|chf)\b/i;
  const TIME_FORMAT = new RegExp(`\\d{1,2}\\s*:\\s*\\d{2}|${UNITS}`, 'i');

  /**
   * @param {string} className Klassen des Elements
   * @param {string} text sichtbarer Text des Elements
   */
  function isCountdownComponent(className, text) {
    const t = norm(text);
    if (!COUNTDOWN_CLASS.test(String(className ?? '')) || t.length > 80) return false;
    if (CURRENCY.test(t) || DATE_LIKE.test(t)) return false;
    return TIME_FORMAT.test(t);
  }

  // Beschriftung vor einem ausgeblendeten Timer ("Ends in"), die sonst allein stehen bliebe.
  const TIMER_LABEL = /^(?:(?:sale|deal|offer|angebot|aktion|rabatt)\s+)?(?:ends?|ending|endet)(?:\s+in)?:?$|^(?:noch|time left|verbleibend):?$/i;
  const isTimerLabel = (text) => TIMER_LABEL.test(norm(text));

  // Zähltext: nur Zahlen, Trennzeichen, Zeiteinheiten und höchstens eine
  // Beschriftung davor ("Ends in", "Endet in:"). Liefert die Zahlen, sonst null.
  const LABEL_PREFIX = new RegExp(`^(?:${ENDS})`, 'i');
  const UNIT_WORD = new RegExp(`(?<=\\d|\\s|^)${UNIT}(?=[\\s\\d:.]|$)`, 'gi');
  function clockNumbers(text) {
    const t = norm(text).replace(LABEL_PREFIX, '');
    if (t.length < 2 || t.length > 40) return null;
    const rest = t.replace(UNIT_WORD, ' ');
    if (!/^[\d\s:.]+$/.test(rest)) return null;
    const numbers = rest.match(/\d+/g) || [];
    if (numbers.length < 2 || numbers.join('').length < 3) return null;
    return numbers.map(Number);
  }

  const compare = (a, b) => {
    for (let i = 0; i < Math.max(a.length, b.length); i++) {
      const d = (a[i] ?? 0) - (b[i] ?? 0);
      if (d) return d;
    }
    return 0;
  };

  /**
   * Zählt ein Text sichtbar herunter? Dann ist er ein Timer, egal wie er
   * aussieht ("14:59", "00:12:34.5"). Eine Videozeit zählt hoch, ein
   * Bildwechsel ("1/5") ist kein Zähltext.
   * @param {{t: number, text: string}[]} samples Texte eines Elements mit Zeit (ms), alt → neu
   */
  function isCountingDown(samples) {
    const values = [];
    for (const { t, text } of samples || []) {
      const numbers = clockNumbers(text);
      if (!numbers) { values.length = 0; continue; }
      const last = values[values.length - 1];
      if (last && compare(numbers, last.numbers) === 0) continue;
      if (last && (compare(numbers, last.numbers) > 0 || numbers.length !== last.numbers.length || t - last.t > 2500)) values.length = 0;
      values.push({ t, numbers });
    }
    return values.length >= 3 && values[values.length - 1].t - values[values.length - 3].t <= 6000;
  }

  // Zeichen ohne Buchstaben/Ziffern zwischen zwei Hinweisen (";", "|", "·") verschwinden mit ihnen.
  const isSeparator = (text) => {
    const t = norm(text);
    return t.length > 0 && t.length <= 3 && !/[\p{L}\p{N}]/u.test(t);
  };

  // Stabile Namensbestandteile (ohne Hash) und Tracking-Attribute.
  function classifyMarker(m) {
    if (!m) return null;
    // Schwebende Seitenleiste mit Werbung für AliExpress' eigene Browser-Erweiterung,
    // "Business"-Seite und Gutscheine.
    if (m.spm === 'newsidebar') return 'promo';
    // Kleine schwebende Werbefläche am Rand (Rahmen „PopLayer“) und die Teilen-Leiste
    // (Facebook, Pinterest …) am Rand der Produktseite.
    if (/(?:^|\s)drogue-poplayer/i.test(m.className || '') || m.buttonType === 'detail-sns-shares') return 'promo';
    return null;
  }

  // Überschriften gliedern die Seite („Super Angebote“ über einem Bereich): nie allein ausblenden.
  const NEVER_TAGS = new Set(['HTML', 'BODY', 'MAIN', 'HEADER', 'FOOTER', 'NAV', 'ASIDE', 'FORM', 'A', 'BUTTON',
    'INPUT', 'SELECT', 'TEXTAREA', 'LABEL', 'IMG', 'VIDEO', 'CANVAS', 'SVG', 'PICTURE', 'TABLE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

  /**
   * Darf dieses Element (samt allem darin) ausgeblendet werden?
   * @param {object} f Gemessene Eigenschaften:
   *   tag, ownUi (gehört zu dieser Erweiterung), interactive (ist oder enthält
   *   Link/Knopf/Eingabe), bigMedia (enthält ein Bild/Video über 40 px),
   *   background (hat ein Hintergrundbild), landmark (liegt in Kopfzeile,
   *   Navigation oder Fußzeile).
   */
  function mayHide(f) {
    if (!f || f.ownUi || f.landmark || f.interactive || f.bigMedia || f.background) return false;
    return !NEVER_TAGS.has(String(f.tag).toUpperCase());
  }

  // Bestell-, Warenkorb- und Zahlungsseiten bleiben unberührt: Dort zählt jede Angabe.
  const SKIP_PATH = /\/(?:shoppingcart|trade|order|orders|payment|checkout|cashier)(?:\/|\.|$)/i;
  const shouldSkipPage = (pathname) => SKIP_PATH.test(String(pathname ?? ''));

  const api = { BADGE_IMAGES, CART_ICONS, useRules, classifyText, classifyImage, isCartIcon, isRating, isRatingCount, badgeImageSelector, classifyMarker, isCountdownComponent, isTimerLabel, clockNumbers, isCountingDown, isSeparator, mayHide, shouldSkipPage, norm };
  root.NOCHBILLIGER_CLEAN = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
