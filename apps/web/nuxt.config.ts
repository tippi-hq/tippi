// The engine serves the static build, so the UI and API share an origin. In `nuxt dev`, API
// calls are proxied to a dev engine started with a fixed port and token (see README).
const engineUrl = process.env.DOTKIN_ENGINE_URL ?? 'http://127.0.0.1:4100';
const engineHeaders = {
  origin: engineUrl,
  authorization: `Bearer ${process.env.DOTKIN_TOKEN ?? ''}`,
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
      title: 'Dotkin',
      // No icon yet; an empty one stops browsers requesting /favicon.ico.
      link: [{ rel: 'icon', href: 'data:,' }],
    },
  },
  // Everything ships in the build: no font or icon requests leave the machine.
  ui: { fonts: false },
  icon: {
    provider: 'none',
    clientBundle: {
      scan: { globInclude: ['**/*.{vue,ts}'] },
      // Role icons come from role files at runtime.
      icons: ['lucide:inbox', 'lucide:code', 'lucide:pen', 'lucide:banknote', 'lucide:user'],
    },
  },
  nitro: {
    devProxy: {
      '/v1': { target: `${engineUrl}/v1`, changeOrigin: true, ws: true, headers: engineHeaders },
    },
  },
});
