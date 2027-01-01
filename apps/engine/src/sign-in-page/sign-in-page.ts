import { INTER_WOFF2 } from './inter.js';

/**
 * Where a browser lands after a sign-in: outside the app, so it can't use the app's styles. All it
 * shows is in the page itself, as one server that sends it has no other files to give.
 */
export const SIGN_IN_PAGE_POLICY =
  "default-src 'none'; style-src 'unsafe-inline'; font-src data:; img-src data:";

/** The mark of the web app's `TippiLogo`. */
const mark = (fill: string) =>
  `<g fill="${fill}" transform="translate(-21.215 -24.038) scale(1.42572)"><rect x="14" y="24" width="72" height="13" rx="6.5" transform="rotate(-14 50 30.5)"/><circle cx="50" cy="65" r="22"/></g>`;

const ICON = encodeURIComponent(
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-40 -40 180 180"><rect x="-40" y="-40" width="180" height="180" rx="40" fill="#1e1e21"/>${mark('#e4e4e7')}</svg>`,
);

/** The colours are the tokens of the same names in the web app's `main.css`. */
const STYLE = `
@font-face{font-family:Inter;font-weight:400 600;src:url(data:font/woff2;base64,${INTER_WOFF2}) format("woff2")}
:root{color-scheme:light dark;--app:#f4f4f5;--panel:#fcfcfd;--border:#e6e6e9;--strong:#1e1e21;--text-2:#52525b;--add:#15803d;--danger:#b42318;--shadow:0 12px 32px rgba(0,0,0,.1),0 0 0 1px rgba(0,0,0,.06);--shadow-sm:0 1px 2px rgba(0,0,0,.06)}
@media(prefers-color-scheme:dark){:root{--app:#19191c;--panel:#1e1e21;--border:#2a2a30;--strong:#e4e4e7;--text-2:#b8b8bf;--add:#34d399;--danger:#f2a0a0;--shadow:0 12px 32px rgba(0,0,0,.4),0 0 0 1px rgba(255,255,255,.05);--shadow-sm:0 1px 2px rgba(0,0,0,.3)}}
*{box-sizing:border-box;margin:0}
body{display:grid;place-items:center;min-height:100vh;padding:24px;background:var(--app);color:var(--text-2);font:400 14px/22px Inter,ui-sans-serif,system-ui,sans-serif;text-align:center;-webkit-font-smoothing:antialiased}
main{width:100%;max-width:360px;padding:40px 24px 36px;border-radius:14px;background:var(--panel);box-shadow:var(--shadow)}
.tile{position:relative;display:grid;place-items:center;width:64px;height:64px;margin:0 auto 24px;border:1px solid var(--border);border-radius:16px;color:var(--strong);box-shadow:var(--shadow-sm)}
.badge{position:absolute;right:-8px;bottom:-8px;border:3px solid var(--panel);border-radius:50%;background:var(--add);color:var(--panel)}
.failed .badge{background:var(--danger)}
h1{margin-bottom:6px;color:var(--strong);font-size:20px;font-weight:600;line-height:28px;letter-spacing:-.01em;text-wrap:balance}
p{text-wrap:balance}
`;

const PAGES = {
  done: {
    title: 'You’re signed in',
    text: 'You can close this page and go back to tippi.',
    icon: 'M5 12l5 5L20 7',
  },
  failed: {
    title: 'The sign-in didn’t work',
    text: 'Close this page and try again in tippi.',
    icon: 'M18 6L6 18M6 6l12 12',
  },
};

/** Takes nothing from the page's address: whoever made the link chose that. */
export function signInPage(result: keyof typeof PAGES): string {
  const { title, text, icon } = PAGES[result];
  return `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<title>${title} · tippi</title>
<link rel="icon" href="data:image/svg+xml,${ICON}">
<style>${STYLE}</style>
<main class="${result}">
<div class="tile" aria-hidden="true">
<svg viewBox="0 0 100.14 100" width="30" height="30">${mark('currentColor')}</svg>
<svg class="badge" viewBox="-6 -6 36 36" width="26" height="26" fill="none" stroke="currentColor" stroke-width="4" stroke-linecap="round" stroke-linejoin="round"><path d="${icon}"/></svg>
</div>
<h1>${title}</h1>
<p>${text}</p>
</main>
</html>
`;
}
