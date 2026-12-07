// Designsystem für alle Oberflächen (Panel der Produktseite, Gutschein-Kästchen,
// Popup): dieselben `--ca-*`-Variablen, Schrift und Maße wie Zack KI und Zack
// Typing, mit dem eigenen Akzent Rot. Hell und dunkel folgen dem Farbschema des
// Browsers; eine eigene Einstellung gibt es nicht. Dazu die Marke und die
// gemeinsamen Bausteine: Zeichen, Schriftzug, Knopf, Kopf, Wartebild, Wartesprüche.
// Klassisches Skript wie messages.js; legt `NOCHBILLIGER_THEME` global ab.
// Gestaltung: Designvorgaben von Zack billiger.
//
// Der Block unten wird aus den Quellen der Desktop-Apps erzeugt (tokens.css,
// status-colors.css, fonts.css und deriveAccent aus theme.ts); Werte nur dort ändern.

(function (root) {
  // <zack-tokens> erzeugt von tools/theme-tokens.mjs aus dem Designsystem der Zack-Apps — nicht von Hand ändern
  const ZACK = Object.freeze({
    root: '--ca-r-window: 8px; --ca-r-tile: 12px; --ca-r-bubble: 14px; --ca-r-mark: 18px; --ca-r-control: 8px; --ca-r-pill: 999px; --ca-fs-2xs: 10px; --ca-fs-xs: 11px; --ca-fs-sm: 12px; --ca-fs-base: 14px; --ca-fs-lg: 16px; --ca-fs-xl: 20px; --ca-fs-2xl: 24px; --ca-lh-body: 1.5; --ca-h-control: 32px; --ca-h-control-sm: 28px; --ca-h-control-lg: 36px; --ca-h-chip: 36px; --settings-control-height: var(--ca-h-control); --ca-h-titlebar: 36px; --ca-icon-btn: 32px; --ca-icon-btn-sm: 28px; --ca-icon-glyph-sm: 16px; --ca-icon-glyph: 18px; --ca-icon-glyph-lg: 20px; --ca-chat-gutter: 10px; --ca-msg-gap: 12px; --ca-msg-gap-tight: 6px; --ca-measure-empty: 360px; --ca-measure-empty-text: 280px; --ca-gutter: 12px; --ca-col-content: 480px; --ca-field-gap: 12px; --ca-field-control: 164px; --ca-field-control-min: 104px; --ca-field-label-min: 116px; --ca-pad-control: 10px; --ca-rail-labels: 120px; --ca-rail-icons: 48px; --ca-pad-input-y: 6px; --ca-pad-input-x: 9px; --ca-card-pad-y: 10px; --ca-card-pad-x: 12px; --ca-stack-gap: 8px; --ca-textarea-min: 76px; --ca-toggle-w: 36px; --ca-toggle-h: 20px; --ca-toggle-knob: 14px; --ca-shadow-menu: 0 8px 24px rgb(0 0 0 / 0.18), 0 2px 6px rgb(0 0 0 / 0.1); --ca-shadow-dialog: 0 16px 48px rgb(0 0 0 / 0.28);',
    light: '--ca-bg: 255 255 255; --ca-surface: 243 244 246; --ca-surface-2: 233 235 238; --ca-surface-3: 219 222 226; --ca-surface-4: 203 206 212; --ca-edge: 214 217 222; --ca-bubble: 226 229 234; --ca-fg: 20 21 24; --ca-fg-muted: 78 83 90; --ca-fg-subtle: 116 121 129; --ca-code-bg: 243 244 246; --ca-code-inline: 231 233 237; --ca-scrollbar: 176 180 186; --ca-scrim: 20 21 24; --ca-accent-soft: 0.12; --ca-accent-soft-strong: 0.2; --ca-danger: 197 34 31; --ca-danger-soft: 252 232 230; --ca-warn: 184 78 0; --ca-warn-soft: 254 243 224; --ca-warn-mark: 240 122 0; --ca-ok: 24 128 56; --ca-ok-soft: 236 247 239; --ca-accent: 211 3 28; --ca-accent-hover: 181 3 24; --ca-accent-press: 156 2 21; --ca-on-accent: 255 255 255; --ca-accent-text: 211 3 28; --ca-focus: 211 3 28;',
    dark: '--ca-bg: 17 18 20; --ca-surface: 26 27 30; --ca-surface-2: 36 38 41; --ca-surface-3: 48 50 54; --ca-surface-4: 62 64 69; --ca-edge: 42 44 48; --ca-bubble: 42 44 49; --ca-fg: 236 237 240; --ca-fg-muted: 160 164 170; --ca-fg-subtle: 120 124 131; --ca-code-bg: 26 27 30; --ca-code-inline: 36 38 41; --ca-scrollbar: 78 81 86; --ca-scrim: 0 0 0; --ca-accent-soft: 0.2; --ca-accent-soft-strong: 0.28; --ca-danger: 242 139 130; --ca-danger-soft: 56 33 31; --ca-warn: 251 146 60; --ca-warn-soft: 58 45 20; --ca-warn-mark: 251 146 60; --ca-ok: 129 201 149; --ca-ok-soft: 33 53 39; --ca-accent: 252 64 87; --ca-accent-hover: 252 94 113; --ca-accent-press: 253 119 136; --ca-on-accent: 17 18 20; --ca-accent-text: 252 64 87; --ca-focus: 252 64 87;',
    fonts: Object.freeze([
      Object.freeze({ family: 'Roboto', file: 'roboto/roboto-latin-wght-normal.woff2', weight: '100 900', range: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD' }),
      Object.freeze({ family: 'Roboto', file: 'roboto/roboto-latin-ext-wght-normal.woff2', weight: '100 900', range: 'U+0100-02BA,U+02BD-02C5,U+02C7-02CC,U+02CE-02D7,U+02DD-02FF,U+0304,U+0308,U+0329,U+1D00-1DBF,U+1E00-1E9F,U+1EF2-1EFF,U+2020,U+20A0-20AB,U+20AD-20C0,U+2113,U+2C60-2C7F,U+A720-A7FF' }),
      Object.freeze({ family: 'Roboto Mono', file: 'roboto-mono/roboto-mono-latin-wght-normal.woff2', weight: '100 700', range: 'U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD' }),
    ]),
  });
  // </zack-tokens>

  // Auf AliExpress heißt die mitgebrachte Schrift "Zack Roboto" (fontFaces),
  // damit sie nie eine gleichnamige Schrift der Seite ersetzt; im Popup lädt
  // fonts.css der Zack-Apps die echte "Roboto".
  const FONTS = `
    --ca-font: "Zack Roboto", Roboto, system-ui, -apple-system, "Segoe UI", sans-serif;
    --ca-font-mono: "Zack Roboto Mono", "Roboto Mono", ui-monospace, Consolas, monospace;`;

  /** CSS mit allen Zack-Variablen für selector, hell und (nach Farbschema des Browsers) dunkel. */
  function css(selector) {
    return `${selector} { ${ZACK.root} ${ZACK.light}${FONTS} color-scheme: light; }
      @media (prefers-color-scheme: dark) { ${selector} { ${ZACK.dark} color-scheme: dark; } }`;
  }

  /** @font-face-Regeln für Roboto auf fremden Seiten; url(file) → Adresse der Datei im Paket. */
  function fontFaces(url) {
    return ZACK.fonts.map((f) => `@font-face { font-family: "Zack ${f.family}"; font-style: normal; font-display: swap; font-weight: ${f.weight}; src: url("${url(f.file)}") format("woff2"); unicode-range: ${f.range}; }`).join('\n');
  }

  /**
   * Roboto einmal ins Dokument legen (Shadow DOM sieht nur @font-face des
   * Dokuments). Ohne Erweiterungskontext (Tests, Vorschau) bleibt es bei der
   * Systemschrift.
   */
  function ensureFonts(doc) {
    const runtime = root.chrome && root.chrome.runtime;
    if (!doc || !doc.head || !runtime || typeof runtime.getURL !== 'function') return;
    if (doc.getElementById('zack-billiger-fonts')) return;
    const style = doc.createElement('style');
    style.id = 'zack-billiger-fonts';
    style.textContent = fontFaces((file) => runtime.getURL(`src/zack/fonts/${file}`));
    doc.head.append(style);
  }

  // Zeichen der Zack-Familie: dasselbe schräge Z wie in Zack KI (mit Blitz) und
  // Zack Typing (mit Cursor), hier mit einem fallenden Preis-Pfeil im Akzent.
  // Z in --zmark-z (sonst currentColor), Pfeil in --zmark-accent (sonst der Akzent,
  // auch ohne die Variablen dieser Datei rot). Der Schnitt um den Pfeil ist aus dem
  // Z ausgespart, passt also auf jede Fläche. Immer zweifarbig; auf Rot: CHIP.
  // Erzeugt von tools/make-icons.py, dort die Form ändern.
  const LOGO = '<svg class="zmark" viewBox="3.86 3.25 25.46 25.46" width="20" height="20" aria-hidden="true">'
    + '<path d="M10.23 5.42L9.23 10.57L17.23 10.57L6.06 22.62L5.29 26.58L18.84 26.58L17.03 21.43L14.11 21.43L21.2 13.78L22.82 5.42Z" fill="var(--zmark-z, currentColor)"/>'
    + '<path d="M24.52 3.72L24.54 3.61L24.58 3.51L24.64 3.43L24.7 3.37L24.78 3.32L24.82 3.3L24.91 3.27L25.02 3.25L27.56 3.25L27.66 3.27L27.7 3.28L27.78 3.32L27.83 3.37L27.85 3.4L27.88 3.47L27.9 3.56L27.89 3.66L27.88 3.72L24.75 19.83L27.42 19.83L27.58 19.85L27.64 19.87L27.69 19.89L27.74 19.92L27.77 19.96L27.79 20L27.8 20.04L27.81 20.1L27.8 20.15L27.75 20.28L27.71 20.35L27.61 20.52L21.82 28.34L21.76 28.42L21.63 28.57L21.5 28.66L21.45 28.69L21.39 28.71L21.34 28.71L21.29 28.71L21.24 28.69L21.2 28.66L21.15 28.62L21.11 28.57L21.07 28.5L21 28.34L18.26 20.52L18.23 20.43L18.21 20.28L18.2 20.21L18.21 20.15L18.22 20.1L18.25 20.04L18.28 20L18.31 19.96L18.36 19.92L18.41 19.89L18.48 19.87L18.63 19.84L18.81 19.83L21.38 19.83Z" fill="var(--zmark-accent, rgb(var(--ca-accent, 211 3 28)))"/>'
    + '</svg>';

  // ------------------------------------------------------------ Marke
  // Schriftzug, Zeichen, Knopf, Kopf und Wartebild stehen hier einmal; Panel,
  // Gutschein-Kästchen, Kombi-Leiste und Popup nehmen sie von hier, damit die
  // Marke überall gleich aussieht.

  // Schriftzug "Zack billiger": "Zack" ruhig, "billiger" fett im Akzent, immer in einer Zeile.
  const WORDMARK = '<span class="wm"><span class="wm-a">Zack</span> <span class="wm-b">billiger</span></span>';

  // Zeichen auf rotem Grund: immer schwarz-rot in einem weißen Kreis, nie einfarbig.
  const CHIP = `<span class="zchip">${LOGO}</span>`;

  const CLOSE_ICON = '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true"><path d="M6 6l12 12M18 6 6 18"/></svg>';

  // Wartesprüche je Abschnitt der Suche (Namen wie die Phasen des RunView,
  // dazu start = Artikel wird von der Seite gelesen). Solange ein Abschnitt
  // läuft, wechselt der Spruch alle WAIT_MS.
  const WAIT = Object.freeze({
    start: Object.freeze(['Artikel wird beschnuppert …', 'Der Steckbrief wird aufgenommen …', 'Titel, Bild und Preis werden eingesackt …', 'Wir nehmen einmal Maß am Artikel …']),
    understanding: Object.freeze(['Was ist das überhaupt? Die KI grübelt …', 'Der Buchstabensalat wird entziffert …', 'Wir geben dem Dingsbums einen Namen …', 'Die grauen Zellen werden angeworfen …', 'Wir übersetzen den Titel in Suchsprache …', 'Suchbegriffe werden ausgetüftelt …', 'Suchwörter werden aus dem Hut gezaubert …']),
    collecting: Object.freeze(['Händler werden abgeklappert …', 'Wir werfen das große Schleppnetz aus …', 'Wir klopfen bei der Konkurrenz an …', 'Gleiches Teil, kleinerer Preis? Mal sehen …', 'Wir schicken die Suchhunde los …', 'Wir gehen mal kurz fremdsuchen …', 'Regale werden bis ganz hinten abgesucht …', 'Wir halten Ausschau nach Zwillingen …', 'Wir wühlen uns durch AliExpress …']),
    judging: Object.freeze(['Wir spielen kurz Türsteher …', 'Äpfel werden von Birnen getrennt …', 'Der Beifang wird wieder freigelassen …', 'Halbe Portionen werden aussortiert …', 'Zubehör wird höflich rausgeworfen …', 'Mogelpackungen fliegen raus …', 'Mit fast gleich geben wir uns nicht ab …', 'Wir lassen nur echte Zwillinge rein …']),
    reading: Object.freeze(['Wir holen kurz die Lesebrille raus …', 'Wir nehmen die Favoriten ins Einzelverhör …', 'Varianten werden abgeglichen …', 'Das Kleingedruckte wird gelesen …', 'Wir machen die Rechnung mit dem Versand …', 'Versand wird mitgerechnet, wir sind ja nicht naiv …', 'Wir rechnen, was unterm Strich steht …', 'Letzter Blick aufs Preisschild …']),
  });
  const WAIT_MS = 2600;

  /**
   * Wechselnde Wartesprüche in node: set(phase) zeigt sofort einen Spruch des
   * Abschnitts (nicht denselben wie gerade) und danach alle WAIT_MS den
   * nächsten; set(null) leert und hält an. Hängt node nicht mehr im Dokument,
   * hält der Zeitgeber von selbst an.
   */
  function ticker(node) {
    let phase = null;
    let index = 0;
    let timer = null;
    let flip = false;
    const stop = () => {
      if (timer) clearInterval(timer);
      timer = null;
    };
    const show = () => {
      const lines = WAIT[phase] || [];
      node.textContent = lines.length ? lines[index % lines.length] : '';
      flip = !flip; // abwechselnde Klasse startet die Einblende-Animation neu
      node.classList.toggle('tick-a', flip);
      node.classList.toggle('tick-b', !flip);
    };
    function set(next) {
      if ((next || null) === phase) return;
      const before = node.textContent;
      stop();
      phase = next || null;
      index = 0;
      if (!phase) {
        node.textContent = '';
        return;
      }
      const lines = WAIT[phase] || [];
      if (lines.length > 1 && lines[0] === before) index = 1;
      show();
      if (lines.length > 1) {
        timer = setInterval(() => {
          if (node.isConnected === false) { stop(); return; }
          index += 1;
          show();
        }, WAIT_MS);
        if (typeof timer?.unref === 'function') timer.unref(); // Node-Tests nicht aufhalten
      }
    }
    return { set, phase: () => phase };
  }

  // Gemeinsame Bausteine: Schriftzug (.wm), Zeichen im Kreis (.zchip), roter Knopf
  // (.zpill, mit .zbadge), Kopf eines Kästchens (.zhead, .zclose), Kästchen (.zcard)
  // und Wartebild (.zload: Zeichen, dessen Pfeil fällt, Spruch, Balken).
  const BRAND_CSS = `
    .wm { white-space: nowrap; letter-spacing: -.01em; }
    .wm-a { font-weight: 500; }
    .wm-b { font-weight: 700; color: rgb(var(--ca-accent-text)); }

    .zmark { display: block; flex: none; }
    .zmark path:nth-child(2) { transform-box: fill-box; }
    .zchip { flex: none; display: grid; place-items: center; width: 32px; height: 32px; border-radius: 50%; background: #fff; --zmark-z: #141518; --zmark-accent: #d3031c; }
    .zchip .zmark { width: 20px; height: 20px; }

    .zpill { display: inline-flex; align-items: center; gap: 10px; height: 48px; margin: 0; padding: 0 18px 0 8px; border: 0; border-radius: var(--ca-r-pill); background: rgb(var(--ca-accent)); color: rgb(var(--ca-on-accent)); font: 600 15px/1 var(--ca-font); white-space: nowrap; cursor: pointer; box-shadow: 0 8px 24px rgb(var(--ca-accent) / .32), 0 2px 6px rgb(0 0 0 / .16); transition: background-color .15s, transform .15s; }
    .zpill:hover { background: rgb(var(--ca-accent-hover)); transform: translateY(-1px); }
    .zpill:active { transform: scale(.97); }
    .zpill:focus-visible { outline: 2px solid rgb(var(--ca-fg)); outline-offset: 2px; }
    .zpill .wm-b { color: inherit; }
    .zpill code { font: 700 15px/1 var(--ca-font-mono); letter-spacing: .02em; }
    .zbadge { margin-right: -8px; border-radius: var(--ca-r-pill); padding: 6px 10px; background: rgb(255 255 255 / .22); font-weight: 700; font-variant-numeric: tabular-nums; }
    .zpill.busy .zmark path:nth-child(2) { animation: nb-fall 1.5s cubic-bezier(.3,.7,.4,1) infinite; }

    .zcard { display: flex; flex-direction: column; background: rgb(var(--ca-bg)); border-radius: 20px; box-shadow: 0 24px 64px rgb(0 0 0 / .24), 0 0 0 1px rgb(var(--ca-edge)); overflow: hidden; animation: nb-rise .18s ease-out; }
    .zhead { flex: none; display: flex; align-items: center; gap: 10px; padding: 14px 12px 10px 18px; }
    .zhead .zmark { width: 26px; height: 26px; color: rgb(var(--ca-fg)); }
    .zhead h2 { flex: 1; min-width: 0; margin: 0; font-size: 17px; font-weight: 500; line-height: 1.25; outline: none; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .zclose { flex: none; display: grid; place-items: center; width: 32px; height: 32px; padding: 0; border: 0; border-radius: 50%; background: none; color: rgb(var(--ca-fg-muted)); cursor: pointer; transition: background-color .15s, color .15s; }
    .zclose:hover { background: rgb(var(--ca-surface-2)); color: rgb(var(--ca-fg)); }
    .zclose:active { background: rgb(var(--ca-surface-3)); }

    .zload { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 6px; min-height: 320px; padding: 4px 24px 44px; text-align: center; } /* der leere Kopf darüber drückt die Mitte sonst nach unten */
    .zload-mark { display: grid; place-items: center; width: 104px; height: 104px; margin-bottom: 14px; border-radius: 50%; background: rgb(var(--ca-surface)); color: rgb(var(--ca-fg)); }
    .zload-mark .zmark { width: 58px; height: 58px; }
    .zload.run .zmark path:nth-child(2) { animation: nb-fall 1.5s cubic-bezier(.3,.7,.4,1) infinite; }
    .zload-title { margin: 0; font-size: 19px; font-weight: 500; line-height: 1.3; }
    .zload-title b { font-weight: 700; color: rgb(var(--ca-accent-text)); }
    .zload-sub { margin: 0; min-height: 1.45em; font-size: 14.5px; line-height: 1.45; color: rgb(var(--ca-fg-muted)); }
    .tick-a { animation: nb-in-a .35s ease-out; }
    .tick-b { animation: nb-in-b .35s ease-out; }
    .zbar { width: 168px; height: 4px; margin-top: 16px; border-radius: var(--ca-r-pill); background: rgb(var(--ca-surface-2)); overflow: hidden; }
    .zbar i { position: relative; display: block; width: 0; height: 100%; border-radius: inherit; background: rgb(var(--ca-accent)); overflow: hidden; transition: width .6s cubic-bezier(.2,.8,.2,1); }
    .zbar i::after { content: ""; position: absolute; inset: 0; background: linear-gradient(90deg, transparent, rgb(255 255 255 / .6), transparent); animation: nb-sheen 1.1s ease-in-out infinite; }

    @keyframes nb-fall { 0% { transform: translateY(-38%); opacity: 0; } 30% { transform: translateY(0); opacity: 1; } 40% { transform: translateY(-5%); } 50%, 78% { transform: translateY(0); opacity: 1; } 100% { transform: translateY(16%); opacity: 0; } }
    @keyframes nb-rise { from { opacity: 0; transform: translateY(8px); } }
    @keyframes nb-in-a { from { opacity: 0; transform: translateY(.5em); } }
    @keyframes nb-in-b { from { opacity: 0; transform: translateY(.5em); } }
    @keyframes nb-sheen { from { transform: translateX(-100%); } to { transform: translateX(100%); } }

    @media (prefers-reduced-motion: reduce) {
      .zpill, .zclose, .zcard, .zbar i, .zbar i::after, .tick-a, .tick-b, .zmark path { animation: none !important; transition: none !important; }
    }
  `;

  const theme = Object.freeze({ css, fontFaces, ensureFonts, LOGO, CHIP, CLOSE_ICON, WORDMARK, WAIT, WAIT_MS, BRAND_CSS, ticker });
  root.NOCHBILLIGER_THEME = theme;
  if (typeof module === 'object' && module.exports) module.exports = theme;
})(globalThis);
