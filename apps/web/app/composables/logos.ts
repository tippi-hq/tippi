import type { Connector, ModelSourceKind } from '@tippi/protocol';

/** logo.dev's publishable key: it is made to sit in pages and can only fetch logos. */
const LOGO_DEV_TOKEN = 'pk_Bu04ep5vR-6qiPQvkhLk5A';

/**
 * Whose logo to show: a company's domain, or its name when the domain isn't known. The tippi
 * Registry has the logos of its own connectors.
 */
export type Brand = { domain: string } | { name: string } | { logo: string };

/**
 * 64px at 2x, enough for the 30px tiles, in the variant drawn for the theme's background (a
 * black mark turns light on dark). A 404 when logo.dev has none, so a letter shows instead.
 */
export function logoUrl(brand: Brand, theme: 'light' | 'dark'): string {
  if ('logo' in brand) return brand.logo;
  const path = 'domain' in brand ? brand.domain : `name/${encodeURIComponent(brand.name)}`;
  return `https://img.logo.dev/${path}?token=${LOGO_DEV_TOKEN}&size=64&format=png&retina=true&theme=${theme}&fallback=404`;
}

// logo.dev knows Google's apps only under google.com, and Composio names them gmail, googledrive…
const GOOGLE_APP = /^(gmail|google)/;

/** A Composio toolkit, by its slug. */
export function appBrand(slug: string): Brand {
  return GOOGLE_APP.test(slug) ? { domain: 'google.com' } : { name: slug };
}

/** An app by its toolkit; an MCP server by the host it reaches, or by its name when it runs here. */
export function connectorBrand(connector: Connector): Brand {
  if (connector.kind === 'composio') return appBrand(connector.key);
  if (connector.logo) return { logo: connector.logo };
  if (URL.canParse(connector.detail)) return { domain: new URL(connector.detail).hostname };
  return { name: connector.name };
}

const SOURCE_DOMAINS: Partial<Record<ModelSourceKind, string>> = {
  anthropic: 'anthropic.com',
  'claude-code': 'claude.com',
  openai: 'openai.com',
  codex: 'openai.com',
  google: 'google.com',
  antigravity: 'antigravity.google',
  opencode: 'opencode.ai',
  openrouter: 'openrouter.ai',
  ollama: 'ollama.com',
  lmstudio: 'lmstudio.ai',
};

/** A model source's maker. Ones logo.dev can't know, like a self-hosted endpoint, get a letter. */
export function sourceBrand(kind: ModelSourceKind, name: string): Brand {
  const domain = SOURCE_DOMAINS[kind];
  return domain ? { domain } : { name };
}
