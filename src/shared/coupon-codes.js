// Gutschein-Codes der AliExpress-Code-Seite ("Codes for Germany: DELD02 …"):
// Antwort der Seitenschnittstelle lesen, Ländergruppe zum Lieferland finden,
// Bestellwert aus dem Seitentext lesen, den passenden Code wählen und
// entscheiden, wann gemerkte Codes neu geholt werden oder nicht mehr gelten.
// Reine Funktionen ohne Seiten-, Speicher- oder Netzwerkzugriff; das
// Kästchen im Warenkorb und beim Bezahlen (src/content/coupon-panel.js) zeigt
// das Ergebnis nur an — eintragen muss man den Code selbst.
//
// Aufbau der Antwort (mtop.aliexpress.fc.gateway.campaign.data, data.resultValue.data):
// je Modul { fields: { locale: { locale: { mainTitle: " Codes for Germany:" } },
// data: [{ couponCode, discount: "6€", basicConsumption: "45€",
// validityTime: "2026-10-07 14:59:59" }] } }. Die Zeit ist AliExpress-Serverzeit
// (Los Angeles): 14:59:59 dort zeigt die Seite als "23:59 CET".

(function (root) {
  // Eingebaute Code-Seite der Aktion; die Dienst-Regeln dürfen sie später ersetzen.
  const CODE_PAGE_DEFAULT = 'https://www.aliexpress.com/ssr/300000486/FEc2nfAFp4?disableNav=YES&pha_manifest=ssr&_immersiveMode=true';
  const SERVER_TIME_ZONE = 'America/Los_Angeles';

  // Warenkorb und Bezahlseite: nur dort erscheint das Kästchen.
  const isCouponPage = (pathname) => /^\/p\/(?:shoppingcart|trade\/confirm)/i.test(String(pathname ?? ''));

  // ------------------------------------------------------------ Geld

  const CURRENCY = { '€': 'EUR', 'EUR': 'EUR', '$': 'USD', 'US$': 'USD', 'USD': 'USD', '£': 'GBP', 'GBP': 'GBP', 'R$': 'BRL', 'C$': 'CAD', 'CA$': 'CAD',
    'A$': 'AUD', 'AU$': 'AUD', 'MX$': 'MXN', '¥': 'JPY', 'JP¥': 'JPY', '₪': 'ILS', 'ZŁ': 'PLN', 'PLN': 'PLN', 'KČ': 'CZK', 'CHF': 'CHF', 'KR': 'SEK' };

  function parseNumber(raw) {
    let s = String(raw).replace(/\s/g, '');
    const lastDot = s.lastIndexOf('.');
    const lastComma = s.lastIndexOf(',');
    if (lastDot >= 0 && lastComma >= 0) {
      const decimal = lastDot > lastComma ? '.' : ',';
      s = s.split(decimal === '.' ? ',' : '.').join('').replace(decimal, '.');
    } else if (lastDot >= 0 || lastComma >= 0) {
      const sep = lastDot >= 0 ? '.' : ',';
      const parts = s.split(sep);
      // "18,00" / "4.5" = Dezimalstellen; "1.234" / "1,234" = Tausender.
      s = parts.length === 2 && parts[1].length !== 3 ? `${parts[0]}.${parts[1]}` : parts.join('');
    }
    const value = Number(s);
    return Number.isFinite(value) ? value : null;
  }

  /**
   * "2€", "US $4", "$2", "18,00 €", "€52.30" -> { value, currency } oder null.
   * Ohne Währungszeichen ist es kein Geldbetrag.
   */
  function parseMoney(text) {
    const t = String(text ?? '').replace(/ /g, ' ').trim();
    const m = t.match(/^([^\d\s]*\s?[^\d\s]*?)\s*(\d[\d.,\s]*\d|\d)\s*([^\d\s]*)$/u);
    if (!m) return null;
    const token = `${m[1]}${m[3]}`.replace(/\s/g, '').toUpperCase();
    if (!token) return null;
    const value = parseNumber(m[2]);
    if (value === null) return null;
    return { value, currency: CURRENCY[token] || token };
  }

  // Beträge mitten in einer Zeile ("Gesamt 52,30 €").
  const MONEY_IN_TEXT = /(?:US\s?\$|[A-Z]{1,2}\$|[€£¥₪$])\s?\d[\d.,]*|\d[\d.,]*\s?(?:€|£|zł|Kč|CHF|kr)/iu;
  const moneyIn = (line) => {
    const m = String(line ?? '').replace(/ /g, ' ').match(MONEY_IN_TEXT);
    return m ? parseMoney(m[0]) : null;
  };

  // Text mit Wörtern außer Währungskürzeln und Klammerzusätzen ("(inkl. MwSt.)").
  const hasWords = (text) => /\p{L}/u.test(String(text).replace(/\([^)]*\)/g, '').replace(/(?<!\p{L})(?:US|EUR|USD|CHF|zł|Kč|kr)(?!\p{L})/giu, ''));

  // Beschriftung der Summe, in dieser Reihenfolge bevorzugt (Warenkorb, Bezahlseite).
  // Keine Zwischensumme: ohne Versand und Rabatte wäre der Mindestwert womöglich nicht erreicht.
  const TOTAL_LABELS = [
    /^(?:ungefährer gesamtpreis|estimated total|gesamtpreis)\b/i,
    /^(?:gesamtsumme|gesamtbetrag|summe|gesamt|total|order total|zu zahlen|insgesamt)\b/i,
  ];

  /**
   * Bestellwert aus dem sichtbaren Text der Seite (innerText, zeilenweise): der
   * Betrag hinter der Beschriftung, in derselben oder einer der zwei folgenden Zeilen.
   * @param {string[]} lines
   * @returns {{value: number, currency: string, label: string}|null}
   */
  function findOrderTotal(lines) {
    const list = (lines || []).map((l) => String(l ?? '').replace(/\s+/g, ' ').trim()).filter(Boolean);
    for (const label of TOTAL_LABELS) {
      for (let i = 0; i < list.length; i++) {
        if (list[i].length > 60 || !label.test(list[i])) continue;
        // Nach der Beschriftung darf nur noch ein Betrag stehen ("Total savings" ist keine Summe).
        const rest = list[i].replace(label, '').replace(/^[\s:：]+/u, '');
        if (hasWords(rest)) continue;
        for (let j = i; j <= Math.min(i + 2, list.length - 1); j++) {
          // Eine Folgezeile mit Wörtern ist die nächste Beschriftung ("Versand 2,99 €"):
          // ihr Betrag gehört nicht hierher, und darunter wird es zu unsicher.
          if (j > i && hasWords(list[j])) break;
          const money = moneyIn(j === i ? rest : list[j]);
          if (money) return { ...money, label: list[i].replace(/[:：].*$/u, '').trim() };
        }
      }
    }
    return null;
  }

  // ------------------------------------------------------------ Zeit

  /** "2026-10-07 14:59:59" (Serverzeit Los Angeles) -> Millisekunden seit 1970, oder null. */
  function serverTimeToEpoch(text) {
    const m = String(text ?? '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) return null;
    const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +(m[6] || 0));
    const offset = (at) => {
      const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
        timeZone: SERVER_TIME_ZONE, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
      }).formatToParts(new Date(at)).map((p) => [p.type, p.value]));
      return Date.UTC(+parts.year, +parts.month - 1, +parts.day, +parts.hour, +parts.minute, +parts.second) - at;
    };
    const first = asUtc - offset(asUtc);
    return asUtc - offset(first); // zweiter Schritt trifft auch Tage mit Zeitumstellung
  }

  // ------------------------------------------------------------ Länder

  // Schreibweisen der Code-Seite, die Intl nicht kennt.
  const ALIASES = { netherland: 'NL', holland: 'NL', korea: 'KR', 'south korea': 'KR', 'czech republic': 'CZ', uk: 'GB', 'great britain': 'GB',
    usa: 'US', us: 'US', turkey: 'TR', 'hong kong': 'HK', russia: 'RU', uae: 'AE' };
  let namesToCode = null;
  function countryCode(name) {
    const key = String(name ?? '').toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim();
    if (!key) return null;
    if (/^[a-z]{2}$/.test(key) && !ALIASES[key]) return key.toUpperCase();
    if (ALIASES[key]) return ALIASES[key];
    if (!namesToCode) {
      namesToCode = new Map();
      const display = new Intl.DisplayNames(['en'], { type: 'region' });
      for (let a = 65; a <= 90; a++) {
        for (let b = 65; b <= 90; b++) {
          const code = String.fromCharCode(a, b);
          let label;
          try { label = display.of(code); } catch { continue; }
          // Veraltete Codes (DD -> DE, UK -> GB) heißen genauso wie das Land: überspringen.
          let canonical = code;
          try { canonical = Intl.getCanonicalLocales(`und-${code}`)[0].slice(4); } catch { /* bleibt */ }
          if (label && label !== code && canonical === code) namesToCode.set(label.toLowerCase().replace(/[^a-z\s]/g, ' ').replace(/\s+/g, ' ').trim(), code);
        }
      }
    }
    return namesToCode.get(key) || null;
  }

  /**
   * "Codes for AT, BE, DK:" -> ['AT', 'BE', 'DK']; "Codes for Others:" -> ['*'].
   * Ein unbekannter Name wird zu '?': dann ist unklar, welche Länder "Others" meint.
   */
  function regionsOfTitle(title) {
    const rest = String(title ?? '').replace(/^\s*codes?\s+(?:for|für)\s+/i, '').replace(/[:：\s]+$/u, '');
    if (/^(?:others?|other countries|andere(?: länder)?)$/i.test(rest.trim())) return ['*'];
    return [...new Set(rest.split(/[,，、/&]|\band\b/).map((name) => countryCode(name) || '?'))];
  }

  // ------------------------------------------------------------ Antwort lesen

  /**
   * Module einer Antwort der Code-Seite lesen.
   * @param {object} data resultValue.data (Modul-Kennung -> Modul)
   * @returns {{ ids: string[], groups: {title, regions, codes}[] }} ids = alle Module
   *   (für den nächsten Abschnitt als "excludes"); groups alle Module mit Code-Einträgen,
   *   auch wenn keiner anzeigbar ist: die Länderzuordnung ("Others" gilt nicht) bleibt.
   */
  function parseCampaignData(data) {
    const ids = [];
    const groups = [];
    for (const [id, module] of Object.entries(data || {})) {
      ids.push(id);
      const fields = module?.fields || {};
      const title = String(fields.locale?.locale?.mainTitle ?? '').replace(/\s+/g, ' ').trim();
      const entries = (Array.isArray(fields.data) ? fields.data : [])
        .filter((c) => c && /^[A-Z0-9]{3,30}$/i.test(String(c.couponCode ?? '').trim()));
      const codes = entries
        .map((c) => ({
          code: String(c.couponCode).trim(),
          discountText: String(c.discount ?? '').trim(),
          minimumText: String(c.basicConsumption ?? '').trim(),
          discount: parseMoney(c.discount),
          minimum: parseMoney(c.basicConsumption),
          validUntil: serverTimeToEpoch(String(c.validityTime ?? '').trim()),
        }))
        .filter((c) => c.validUntil); // ohne lesbares Ablaufdatum kein Code
      if (entries.length) groups.push({ title, regions: regionsOfTitle(title), codes });
    }
    return { ids, groups };
  }

  /** Gruppe des Lieferlands; sonst "Others", aber nur, wenn alle Ländergruppen lesbar waren. */
  function groupForRegion(groups, region) {
    const list = groups || [];
    const r = String(region ?? '').toUpperCase();
    const own = list.find((g) => g.regions.includes(r));
    if (own || list.some((g) => g.regions.includes('?'))) return own || null;
    return list.find((g) => g.regions.includes('*')) || null;
  }

  /**
   * Gültige Codes einer Gruppe, nach Mindestbestellwert sortiert, und der beste
   * erreichbare: höchster Rabatt mit Mindestwert <= Bestellwert, Rabatt, Mindestwert
   * und Bestellwert in derselben Währung. Sonst gibt es keinen besten, nur die Liste.
   * @returns {{ codes: {…, reachable: boolean|null, missing: number|null}[], best: object|null, comparable: boolean }}
   */
  function pickCodes(group, total, now = Date.now()) {
    const valid = (group?.codes || []).filter((c) => c.validUntil > now);
    const known = (c) => !!total && c.minimum?.currency === total.currency && c.discount?.currency === total.currency;
    const comparable = valid.some(known);
    const codes = valid
      .map((c) => {
        const same = known(c);
        return {
          ...c,
          reachable: same ? c.minimum.value <= total.value + 1e-9 : null,
          missing: same ? Math.max(0, Math.round((c.minimum.value - total.value) * 100) / 100) : null,
        };
      })
      .sort((a, b) => (a.minimum?.value ?? Infinity) - (b.minimum?.value ?? Infinity));
    const best = codes.filter((c) => c.reachable).sort((a, b) => (b.discount?.value ?? 0) - (a.discount?.value ?? 0))[0] || null;
    return { codes, best, comparable };
  }

  // ------------------------------------------------------------ Gemerkte Codes auffrischen

  const H = 60 * 60 * 1000;
  const CACHE_MS = 6 * H; // gemerkte Codes gelten so lange, dann neu holen
  const MAX_AGE_MS = 24 * H; // älter zeigt das Kästchen nichts mehr
  const FAIL_PAUSE_MS = 30 * 60 * 1000; // nach einem Fehlschlag so lange nicht erneut fragen
  const FAIL_LIMIT = 3; // so viele Fehlschläge in Folge …
  const FAIL_LONG_PAUSE_MS = 24 * H; // … dann so lange Pause

  /**
   * Der Speicher (couponCodesCache) gilt für eine Code-Seite (url) und einen Markt
   * (Lieferland|Währung, z. B. "DE|EUR"): { url, market, fetchedAt, groups,
   * failedAt?, failures? }. Ein anderer Markt sieht ihn als leer.
   */
  const cacheFor = (cache, url, market) => (cache?.url === url && cache.market === market ? cache : null);

  /** Ab wann neu geholt werden soll, in ms seit 1970; 0 = sofort. Nach Fehlschlägen wartet jeder Tab die Pause ab. */
  function cacheDueAt(cache, url, market) {
    const own = cacheFor(cache, url, market);
    const freshUntil = own?.fetchedAt ? own.fetchedAt + CACHE_MS : 0;
    const pause = (own?.failures || 0) >= FAIL_LIMIT ? FAIL_LONG_PAUSE_MS : FAIL_PAUSE_MS;
    const pausedUntil = own?.failedAt ? own.failedAt + pause : 0;
    return Math.max(freshUntil, pausedUntil);
  }

  /** Gruppen, die angezeigt werden dürfen: richtiger Markt und höchstens 24 h alt. */
  function usableGroups(cache, url, market, now = Date.now()) {
    const own = cacheFor(cache, url, market);
    return own?.fetchedAt && now - own.fetchedAt < MAX_AGE_MS ? own.groups || [] : [];
  }

  /**
   * Wann eine offene Warenkorb- oder Bezahlseite wieder nachsehen soll: die Codes
   * werden fällig, die Sperre eines anderen Tabs läuft ab (lockedUntil), ein Code
   * läuft ab oder der Speicher wird zu alt. Liegt die Fälligkeit schon zurück,
   * zählt sie nicht: dann holt der Tab beim Sichtbarwerden.
   * @returns {number|null}
   */
  function nextCheckAt(cache, url, market, lockedUntil = 0, now = Date.now()) {
    const own = cacheFor(cache, url, market);
    const times = usableGroups(cache, url, market, now).flatMap((g) => (g.codes || []).map((c) => c.validUntil));
    if (own?.fetchedAt) times.push(own.fetchedAt + MAX_AGE_MS);
    times.push(Math.max(cacheDueAt(cache, url, market), lockedUntil));
    const future = times.filter((t) => t > now);
    return future.length ? Math.min(...future) : null;
  }

  const api = {
    CODE_PAGE_DEFAULT, isCouponPage, parseMoney, findOrderTotal, serverTimeToEpoch,
    countryCode, regionsOfTitle, parseCampaignData, groupForRegion, pickCodes,
    CACHE_MS, MAX_AGE_MS, FAIL_PAUSE_MS, FAIL_LIMIT, FAIL_LONG_PAUSE_MS, cacheDueAt, usableGroups, nextCheckAt,
  };
  root.NOCHBILLIGER_COUPONS = api;
  if (typeof module === 'object' && module.exports) module.exports = api;
})(globalThis);
