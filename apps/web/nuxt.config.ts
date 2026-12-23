import { fileURLToPath } from 'node:url';

// The engine serves the static build, so the UI and API share an origin. In `nuxt dev`, API
// calls are proxied to a dev engine started with a fixed port and token (see README).
const engineUrl = process.env.TIPPI_ENGINE_URL ?? 'http://127.0.0.1:4100';
const engineHeaders = {
  origin: engineUrl,
  authorization: `Bearer ${process.env.TIPPI_TOKEN ?? ''}`,
};

export default defineNuxtConfig({
  compatibilityDate: '2026-12-01',
  ssr: false,
  devtools: { enabled: false },
  telemetry: false,
  modules: ['@nuxt/ui', '@comark/nuxt'],
  css: ['~/assets/css/main.css'],
  app: {
    head: {
      title: 'tippi',
      link: [{ rel: 'icon', type: 'image/svg+xml', href: '/favicon.svg' }],
    },
  },
  // Everything ships in the build: no font or icon requests leave the machine.
  ui: { fonts: false },
  // Light, dark or the Mac's own setting, chosen in Settings. The engine keeps it and sends this
  // cookie with the page, so the first paint is already in it (server.ts).
  colorMode: { storageKey: 'tippi-theme', storage: 'cookie' },
  icon: {
    // Inline SVG, so the design's 1.75 stroke can be set in CSS.
    mode: 'svg',
    provider: 'none',
    clientBundle: {
      scan: { globInclude: ['**/*.{vue,ts}'] },
    },
  },
  nitro: {
    // pdf.js reads these when a PDF needs them: Asian character maps, and image decoders.
    publicAssets: ['cmaps', 'wasm'].map((folder) => ({
      dir: fileURLToPath(new URL(`node_modules/pdfjs-dist/${folder}`, import.meta.url)),
      baseURL: `/pdfjs/${folder}`,
      maxAge: 0,
    })),
    devProxy: {
      '/v1': { target: `${engineUrl}/v1`, changeOrigin: true, ws: true, headers: engineHeaders },
    },
  },
});
