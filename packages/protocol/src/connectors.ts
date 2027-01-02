import { z } from 'zod';
import { Id, Timestamp } from './ids.js';

/** Composio toolkits (CON-1, CON-2), or any MCP server (CON-3). */
export const ConnectorKind = z.enum(['composio', 'mcp']);
export type ConnectorKind = z.infer<typeof ConnectorKind>;

/**
 * `pending` while the user signs in to the service; `failed` if that sign-in did not finish, or the
 * server no longer takes the sign-in or key.
 */
export const ConnectorStatus = z.enum(['pending', 'active', 'failed']);
export type ConnectorStatus = z.infer<typeof ConnectorStatus>;

/** One tool a connector declares (CON-4). Tools that change things go through approvals. */
export const ConnectorTool = z.object({
  name: z.string(),
  title: z.string(),
  description: z.string(),
  changes: z.boolean(),
  /** The ladder action type for tools that change things, e.g. `gmail.send`. */
  actionType: z.string().nullable(),
});
export type ConnectorTool = z.infer<typeof ConnectorTool>;

/** What a connector may do, shown when the user grants it to an agent (CON-4). */
export const ConnectorPermissions = z.object({
  tools: z.array(ConnectorTool),
  /** Provider scopes the tools use, e.g. Google OAuth scopes. Empty for MCP servers. */
  scopes: z.array(z.string()),
});
export type ConnectorPermissions = z.infer<typeof ConnectorPermissions>;

export const Connector = z.object({
  id: Id,
  /**
   * What an agent's `access.connectors` lists: the toolkit slug, `mcp:<registry ID>` for a server
   * from the tippi Registry, or `mcp:<id>` for one the user added.
   */
  key: z.string(),
  kind: ConnectorKind,
  name: z.string(),
  /** Tells accounts of one app apart, e.g. "work". Empty for an app's only account. */
  label: z.string(),
  status: ConnectorStatus,
  /** What it reaches: the toolkit, the server URL, or the command it runs on this Mac. */
  detail: z.string(),
  permissions: ConnectorPermissions,
  /** An MCP server that takes a key the user entered, which they can replace, not a sign-in. */
  hasKey: z.boolean().optional(),
  /** Its logo, when it came from the tippi Registry. */
  logo: z.url().optional(),
  /** While an MCP server's sign-in is open: the page that finishes it, in a browser here. */
  signInUrl: z.url().optional(),
  createdAt: Timestamp,
});
export type Connector = z.infer<typeof Connector>;

/** How Composio is reached. Until the relay ships, only with the user's own key (CON-2). */
export const ComposioSetup = z.object({ hasKey: z.boolean() });
export type ComposioSetup = z.infer<typeof ComposioSetup>;

export const SetComposioKey = z.object({ apiKey: z.string().trim().min(10).max(500) });
export type SetComposioKey = z.infer<typeof SetComposioKey>;

export const ToolkitSlug = z.string().regex(/^[a-z0-9_-]{1,64}$/, 'expected a toolkit slug');

export const Toolkit = z.object({
  slug: ToolkitSlug,
  name: z.string(),
  description: z.string(),
  /** Category IDs, which the tippi Registry shares. */
  categories: z.array(z.string()).optional(),
});
export type Toolkit = z.infer<typeof Toolkit>;

/** One of the user's own auth configs in Composio: how people sign in to an app. */
export const AuthConfig = z.object({ id: z.string().min(1).max(100), name: z.string() });
export type AuthConfig = z.infer<typeof AuthConfig>;

export const ConnectToolkit = z.object({
  toolkit: ToolkitSlug,
  /** Connected from a project's page: switched on there, as well as wherever the app had no account. */
  projectId: Id.optional(),
  /** Which of the user's own auth configs to sign in with, when they have several for the app. */
  authConfigId: AuthConfig.shape.id.optional(),
});
export type ConnectToolkit = z.infer<typeof ConnectToolkit>;

/** Open `redirectUrl` in the browser to sign in; the connector turns active once that is done. */
export const ConnectStarted = z.object({ connector: Connector, redirectUrl: z.url() });
export type ConnectStarted = z.infer<typeof ConnectStarted>;

export const UpdateConnector = z.object({ label: z.string().trim().max(40) });
export type UpdateConnector = z.infer<typeof UpdateConnector>;

const ServerName = z.string().trim().min(1).max(60);
const HeaderName = z.string().regex(/^[A-Za-z0-9-]{1,100}$/, 'expected a header name');
const McpHeaders = z.record(HeaderName, z.string().max(4000));
const EnvName = z.string().regex(/^[A-Za-z_][A-Za-z0-9_]{0,99}$/, 'expected a variable name');

/**
 * An MCP server by URL (streamable HTTP) or by command (stdio, run on this Mac as the user).
 * Header and environment values are stored encrypted, since they usually hold tokens.
 */
export const AddMcpServer = z.discriminatedUnion('transport', [
  z.object({
    transport: z.literal('http'),
    name: ServerName,
    url: z.url({ protocol: /^https?$/ }),
    headers: McpHeaders.optional(),
  }),
  z.object({
    transport: z.literal('stdio'),
    name: ServerName,
    command: z.string().trim().min(1).max(500),
    args: z.array(z.string().max(2000)).max(50).optional(),
    env: z.record(EnvName, z.string().max(4000)).optional(),
  }),
]);
export type AddMcpServer = z.infer<typeof AddMcpServer>;

const HttpsUrl = z.url({ protocol: /^https$/ });

/** A ready-made MCP server from the tippi Registry (CON-6), as the user picks it. */
export const RegistryConnector = z.object({
  id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/),
  name: ServerName,
  description: z.string(),
  category: z.string(),
  logo: HttpsUrl,
  /** The tool's own company publishes this server. */
  official: z.boolean().optional(),
  /** What to ask the user first: an API key, say, or a choice such as their data centre. */
  inputs: z
    .array(
      z.object({
        id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,39}$/),
        label: z.string(),
        helpUrl: HttpsUrl.optional(),
        secret: z.boolean(),
        /** The answers to choose from. Without it, the user types one. */
        options: z
          .array(
            z.object({ value: z.string().regex(/^[A-Za-z0-9._-]{1,100}$/), label: z.string() }),
          )
          .min(1)
          .optional(),
      }),
    )
    .optional(),
  homepage: HttpsUrl.optional(),
  support: HttpsUrl.optional(),
});
export type RegistryConnector = z.infer<typeof RegistryConnector>;

export const RegistryList = z.object({
  categories: z.array(z.object({ id: z.string(), name: z.string() })),
  connectors: z.array(RegistryConnector),
});
export type RegistryList = z.infer<typeof RegistryList>;

/** The user's answers go into a server's headers or URL, so only what a header can carry. */
const RegistryInputs = z.record(
  z.string(),
  z
    .string()
    .trim()
    .regex(/^[\x20-\x7e]{1,4000}$/, 'expected plain text on one line'),
);

/** Connect a registry server. */
export const ConnectRegistry = z.object({
  registryId: RegistryConnector.shape.id,
  inputs: RegistryInputs.optional(),
});
export type ConnectRegistry = z.infer<typeof ConnectRegistry>;

/** A new key for a server: answers to what a registry one asks, or the headers of the user's own. */
export const ReplaceKey = z.union([
  z.strictObject({ inputs: RegistryInputs }),
  z.strictObject({ headers: McpHeaders }),
]);
export type ReplaceKey = z.infer<typeof ReplaceKey>;
