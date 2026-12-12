import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { buildSnacksSvg } from './build-svg.mjs';
import { DEFAULT_ITEMS } from './server.mjs';

const require = createRequire(import.meta.url);
const local = file => new URL(file, import.meta.url);
const text = file => readFile(local(file), 'utf8');
const target = process.argv[2];
const siteUrl = target === '--cdn-preview' ? undefined
  : target || process.env.SNACKS_SITE_URL || process.env.RENDER_EXTERNAL_URL || 'http://127.0.0.1:8080/';

async function inlineFont(packageName, name, family, weight) {
  const root = dirname(require.resolve(`${packageName}/package.json`));
  const fontPath = join(root, 'files', `${name}-latin-${weight}-normal.woff2`);
  const data = (await readFile(fontPath)).toString('base64');
  return `@font-face{font-family:'${family}';font-style:normal;font-weight:${weight};font-display:swap;src:url(data:font/woff2;base64,${data}) format('woff2')}`;
}

const [template, css, art, storefront, admin, fonts] = await Promise.all([
  text('template.html'), text('styles.css'), text('art.js'), text('app.js'), text('admin.js'),
  Promise.all([
    inlineFont('@fontsource/barlow-condensed', 'barlow-condensed', 'Barlow Condensed', 700),
    inlineFont('@fontsource/ibm-plex-sans', 'ibm-plex-sans', 'IBM Plex Sans', 400),
    inlineFont('@fontsource/ibm-plex-sans', 'ibm-plex-sans', 'IBM Plex Sans', 600),
  ]),
]);

const offlineMenu = JSON.stringify(DEFAULT_ITEMS).replace(/</g, '\\u003c');
const script = `(() => {\n'use strict';\nconst OFFLINE_MENU = ${offlineMenu};\n${art}\n${storefront}\n${admin}\n})();`;
const styles = css.replace('/* STANDALONE_FONTS */', () => fonts.join('\n'));
if (/<\/script/i.test(script) || /<\/style/i.test(styles)) {
  throw new Error('Embedded JavaScript and CSS must omit HTML closing tags.');
}
const html = template.replace('/* STANDALONE_STYLES */', () => styles)
  .replace('/* STANDALONE_SCRIPT */', () => script);
const svg = buildSnacksSvg({ html, siteUrl, items: DEFAULT_ITEMS });

await mkdir(local('public/'), { recursive: true });
await Promise.all([
  writeFile(local('public/index.html'), html),
  writeFile(local('public/learn123.svg'), svg),
]);
console.log('Built public/index.html and public/learn123.svg');
