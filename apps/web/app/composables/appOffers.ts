import type { RegistryConnector, RegistryList, Toolkit } from '@tippi/protocol';
import { appBrand, type Brand } from './logos';

/** How many apps of each kind show until the user browses them all. */
const FIRST_APPS = 6;
/** The ready-made connectors to show first; the registry is in alphabetical order. */
const WELL_KNOWN = ['notion', 'linear', 'atlassian', 'figma', 'stripe', 'canva'];

/** An app the user can connect, by one of the two ways. An app available both ways shows twice. */
export type AppOffer = {
  key: string;
  name: string;
  description: string;
  brand: Brand;
  categories: string[];
} & ({ via: 'MCP'; connector: RegistryConnector } | { via: 'Composio'; toolkit: Toolkit });

export interface OfferFilter {
  term: string;
  /** A category ID, or undefined for all of them. */
  category: string | undefined;
  connectedKeys: ReadonlySet<string>;
}

/** The apps not connected yet that match, ready-made MCP servers first: they need no key. */
export function appOffers(
  registry: Pick<RegistryList, 'connectors'>,
  toolkits: readonly Toolkit[],
  { term, category, connectedKeys }: OfferFilter,
): AppOffer[] {
  const rank = ({ id }: RegistryConnector) =>
    WELL_KNOWN.includes(id) ? WELL_KNOWN.indexOf(id) : WELL_KNOWN.length;
  const servers = registry.connectors
    .toSorted((a, b) => rank(a) - rank(b))
    .filter(({ name, description }) => `${name} ${description}`.toLowerCase().includes(term))
    .map(
      (connector): AppOffer => ({
        via: 'MCP',
        connector,
        key: registryKey(connector),
        name: connector.name,
        description: connector.description,
        brand: { logo: connector.logo },
        categories: [connector.category],
      }),
    );
  // Composio does its own searching.
  const apps = toolkits.map(
    (toolkit): AppOffer => ({
      via: 'Composio',
      toolkit,
      key: toolkit.slug,
      name: toolkit.name,
      description: toolkit.description,
      brand: appBrand(toolkit.slug),
      categories: toolkit.categories ?? [],
    }),
  );
  return [...servers, ...apps].filter(
    (offer) => !connectedKeys.has(offer.key) && (!category || offer.categories.includes(category)),
  );
}

/** A few of each kind, so neither hides the other. */
export function firstOffers(offers: readonly AppOffer[]): AppOffer[] {
  return (['MCP', 'Composio'] as const).flatMap((via) =>
    offers.filter((offer) => offer.via === via).slice(0, FIRST_APPS),
  );
}

/** Whether it connects with a key or password, rather than with a sign-in in the browser. */
export const asksForSecret = ({ inputs }: Pick<RegistryConnector, 'inputs'>) =>
  inputs?.some((input) => input.secret) ?? false;

/** The key its connected accounts have. */
export const registryKey = ({ id }: Pick<RegistryConnector, 'id'>) => `mcp:${id}`;
