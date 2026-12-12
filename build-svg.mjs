const xmlAttribute = value => value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
const prices = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });

export function buildSnacksSvg({ html, siteUrl, items = [] }) {
  const site = siteUrl ? new URL(siteUrl) : null;
  if (site && (!['http:', 'https:'].includes(site.protocol) || site.username || site.password)) {
    throw new Error('The Snacks site URL must be an HTTP or HTTPS address without credentials.');
  }

  const payload = Buffer.from(html, 'utf8').toString('base64');
  const description = site ? 'Open the Snacks site to browse the menu and place a preorder.'
    : 'Snacks menu preview with the complete standalone HTML embedded in this file.';
  const menu = site ? 'Browse the menu and place a preorder.'
    : items.slice(0, 2).map(item => `${xmlAttribute(item.name)} · ${prices.format(item.price)}`).join('<br/>');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 680 340" aria-labelledby="title description">
  <title id="title">Snacks</title>
  <desc id="description">${description}</desc>
  <metadata><snacks:html xmlns:snacks="urn:snacks:standalone" media-type="text/html" encoding="base64">${payload}</snacks:html></metadata>
  <defs>
    <linearGradient id="background" x2="1" y2="1">
      <stop stop-color="#9ee16d"/>
      <stop offset="1" stop-color="#90dfe3"/>
    </linearGradient>
    <clipPath id="edge"><rect width="680" height="340" rx="24"/></clipPath>
  </defs>
  <g clip-path="url(#edge)">
    <rect width="680" height="340" fill="url(#background)"/>
    <circle cx="560" cy="125" r="118" fill="#ffd23f"/>
    <circle cx="685" cy="324" r="99" fill="#ff79b5"/>
    <g transform="translate(511 63) rotate(12 48 80)" stroke="#29153c" stroke-width="4" stroke-linejoin="round">
      <path d="M17 12h66l-4 12 6 123H15l6-123z" fill="#8338ec"/>
      <path d="M20 26h60M16 134h68" fill="none"/>
      <ellipse cx="50" cy="82" rx="22" ry="17" transform="rotate(-18 50 82)" fill="#ffd23f"/>
      <path d="M42 80q5-5 14-3m-12 11q5-4 12-3" fill="none" stroke-width="2.5" stroke-linecap="round"/>
    </g>
  </g>
  <foreignObject x="42" y="55" width="380" height="155">
    <div xmlns="http://www.w3.org/1999/xhtml" style="color:#1b1030;font-family:system-ui,sans-serif">
      <h1 style="font-size:72px;line-height:1;letter-spacing:-.035em;margin:0 0 10px">Snacks</h1>
      <p style="font-size:25px;line-height:1.28;margin:0;max-width:${site ? 19 : 28}ch">${menu}</p>
    </div>
  </foreignObject>
  ${site ? `<a href="${xmlAttribute(site.href)}" aria-label="Open Snacks website">
    <rect x="42" y="225" width="228" height="54" rx="14" fill="#1b1030"/>
    <text x="64" y="259" fill="#fff" font-family="system-ui, sans-serif" font-size="20" font-weight="700">Open Snacks site</text>
    <path d="M239 252h12m-5-5 5 5-5 5" fill="none" stroke="#ffd23f" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </a>` : '<text x="42" y="256" fill="#1b1030" font-family="system-ui, sans-serif" font-size="20" font-weight="700">Live ordering pending</text>'}
</svg>\n`;
}
