// Google Play Games achievement icons, one per medal: the medal's own line
// icon (web/src/ui/icons.js) on the brass disc the Medals screen gives an
// earned medal. World medals get an enamel ring in their world's accent
// colour, so the icons a world shares with a base medal stay unique.
// Writes 512x512 PNGs, a preview sheet and the three CSVs of Play Console's
// "Import achievements" (no header rows, no commas allowed in any field) into
// docs/play-games/achievements/. Zip the CSVs and PNGs, without a folder, for
// the import. Needs Playwright, like the smoke test (NODE_PATH is enough).
//
//   node scripts/achievement-icons.mjs

import path from 'node:path';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { MEDALS } from '../web/src/data/medals.js';
import { WORLDS } from '../web/src/data/worlds.js';
import { icon } from '../web/src/ui/icons.js';
import { ES } from '../web/src/i18n/es.js';
import { HI } from '../web/src/i18n/hi.js';
import { ID } from '../web/src/i18n/id.js';
import { PT } from '../web/src/i18n/pt.js';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const out = path.join(root, 'docs', 'play-games', 'achievements');
const SIZE = 512;

const accentOf = (medal) => {
  const id = medal.id.startsWith('world-') ? medal.id.slice(6) : null;
  return id && (WORLDS.find((w) => w.id === id) || {}).accent;
};

// The line icon's inner paths, without the 24 px <svg> wrapper.
const paths = (name) => icon(name).replace(/^<svg[^>]*>/, '').replace(/<\/svg>$/, '');

export function badge(medal) {
  const accent = accentOf(medal);
  const c = SIZE / 2;
  const glyph = 290; // the Medals screen draws a 26 px icon on a 46 px disc
  const at = c - glyph / 2;
  const ring = accent
    ? `<circle cx="${c}" cy="${c}" r="194" fill="none" stroke="#0b2a3c" stroke-width="30"/>
       <circle cx="${c}" cy="${c}" r="194" fill="none" stroke="${accent}" stroke-width="12"/>`
    : '';
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${SIZE} ${SIZE}" width="${SIZE}" height="${SIZE}">
  <defs>
    <radialGradient id="brass" cx="35%" cy="30%" r="75%">
      <stop offset="0" stop-color="#f4d58d"/><stop offset="0.6" stop-color="#d9a441"/><stop offset="1" stop-color="#a8741f"/>
    </radialGradient>
    <radialGradient id="glow"><stop offset="0.8" stop-color="#d9a441" stop-opacity="0.35"/><stop offset="1" stop-color="#d9a441" stop-opacity="0"/></radialGradient>
  </defs>
  <rect width="${SIZE}" height="${SIZE}" fill="#0b2a3c"/>
  <circle cx="${c}" cy="${c}" r="250" fill="url(#glow)"/>
  <circle cx="${c}" cy="${c}" r="222" fill="url(#brass)" stroke="#f4d58d" stroke-width="14"/>
  ${ring}
  <svg x="${at}" y="${at}" width="${glyph}" height="${glyph}" viewBox="0 0 24 24" fill="none" stroke="#06141d" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${paths(medal.icon)}</svg>
</svg>`;
}

// Points per medal (multiples of 5, 5 to 200, 2000 at most in all): one-voyage
// feats are worth less than a whole campaign. Every world medal is 25.
export const POINTS = {
  'cast-off': 5, 'gold-wind': 10, 'pearl-diver': 10, 'not-a-scratch': 25, 'pure-wind': 25,
  'personal-best': 15, 'storm-rider': 25, 'kraken-dodger': 25, 'ice-pilot': 25, 'bow-rider': 20,
  'whale-watcher': 20, 'clean-getaway': 25, navigator: 40, 'treasure-hunter': 50, admiral: 75,
  beachcomber: 40, shipwright: 50, 'fleet-captain': 40, 'day-sailor': 10, 'week-at-sea': 40,
  'long-haul': 30, 'far-horizon': 30, 'line-honours': 20, lifeline: 20, 'no-one-left-behind': 40,
};
const pointsOf = (m) => POINTS[m.id] || (m.id.startsWith('world-') ? 25 : 0);

// The store listing's locales, with the game's own translations.
const LOCALES = [['es-419', ES], ['es-ES', ES], ['hi-IN', HI], ['id', ID], ['pt-BR', PT]];

// The import splits on commas and has no quoting: a comma before a joining
// word goes, any other becomes a dash.
const field = (s) => String(s).replace(/,\s*(?=(and|y|e|dan|और)\s)/g, ' ').replace(/\s*,\s*/g, ' – ').replace(/[\r\n]+/g, ' ').trim();

function csvs(medals) {
  const total = medals.reduce((a, m) => a + pointsOf(m), 0);
  const bad = medals.filter((m) => { const p = pointsOf(m); return p < 5 || p > 200 || p % 5; });
  if (bad.length || total > 2000) throw new Error(`Points out of range: ${bad.map((m) => m.id)} total ${total}`);
  const meta = medals.map((m, i) => [field(m.name), field(m.text), 'False', '', m.seal ? 'Hidden' : 'Revealed', pointsOf(m), i + 1].join(','));
  const icons = medals.map((m) => `${field(m.name)},${m.id}.png`);
  const local = medals.flatMap((m) => LOCALES.map(([code, dict]) => [field(m.name), field(dict[m.name] || m.name), field(dict[m.text] || m.text), code].join(',')));
  fs.writeFileSync(path.join(out, 'AchievementsMetadata.csv'), meta.join('\n') + '\n');
  fs.writeFileSync(path.join(out, 'AchievementsIconsMappings.csv'), icons.join('\n') + '\n');
  fs.writeFileSync(path.join(out, 'AchievementsLocalizations.csv'), local.join('\n') + '\n');
  return total;
}

const esc = (s) => String(s).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[ch]);

function sheet(medals) {
  const cards = medals
    .map((m, i) => `<figure><img src="${m.id}.png" width="150" height="150"><figcaption><b>${i + 1}. ${esc(m.name)}</b><small>${m.seal ? 'Hidden' : 'Revealed'}</small></figcaption></figure>`)
    .join('');
  const small = medals.map((m) => `<img src="${m.id}.png" width="48" height="48">`).join('');
  return `<!doctype html><meta charset="utf-8"><style>
    body{margin:0;padding:24px;background:#06141d;color:#e8f4f2;font:14px system-ui,sans-serif;width:1240px}
    h1{font-size:20px;margin:0 0 4px} p{margin:0 0 16px;color:rgba(232,244,242,.66)}
    .grid{display:grid;grid-template-columns:repeat(7,1fr);gap:14px}
    figure{margin:0;text-align:center} img{display:block;margin:0 auto}
    figcaption b{display:block;margin-top:6px;font-size:13px} figcaption small{color:#d9a441}
    .row{display:flex;flex-wrap:wrap;gap:8px;margin-top:20px;padding-top:14px;border-top:1px solid rgba(232,244,242,.14)}
  </style><h1>No Paddle: 35 achievement icons (512 x 512 PNG)</h1>
  <p>Base medals: plain brass disc. World medals: brass disc with an enamel ring in the world's colour. Bottom row: all 35 at 48 px, about the size Play Games lists them.</p>
  <div class="grid">${cards}</div><div class="row">${small}</div>`;
}

async function main() {
  fs.mkdirSync(out, { recursive: true });
  const browser = await chromium.launch({ channel: 'chrome' });
  const page = await browser.newPage({ viewport: { width: SIZE, height: SIZE } });
  for (const m of MEDALS) {
    await page.setContent(`<!doctype html><style>html,body{margin:0}svg{display:block}</style>${badge(m)}`);
    await page.screenshot({ path: path.join(out, `${m.id}.png`), clip: { x: 0, y: 0, width: SIZE, height: SIZE } });
  }
  const preview = path.join(out, 'preview.html');
  fs.writeFileSync(preview, sheet(MEDALS));
  const tab = await browser.newPage({ viewport: { width: 1288, height: 800 } });
  await tab.goto(`file://${preview}`);
  await tab.screenshot({ path: path.join(out, 'preview.png'), fullPage: true });
  fs.unlinkSync(preview);
  await browser.close();
  const total = csvs(MEDALS);
  console.log(`${MEDALS.length} icons, preview.png and the import CSVs (${total} points) in ${path.relative(root, out)}`);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
