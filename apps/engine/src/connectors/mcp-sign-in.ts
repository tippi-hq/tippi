import { randomBytes } from 'node:crypto';
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {
  InvalidClientError,
  InvalidGrantError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  OAuthClientInformationFullSchema,
  OAuthMetadataSchema,
  OAuthTokensSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { z } from 'zod';
import { assertPublicHost, isLocalHost } from '../tools/web-fetch.js';
import { ConnectorError } from './connector-error.js';
import { McpUnreachableError, type SignInChallenge } from './mcp-clients.js';

// Loaded only when a server wants a sign-in, as the MCP SDK is.

const TIMEOUT_MS = 20_000;

/** What a server says about answers (RFC 9207). The SDK doesn't know it, and may drop it. */
const SaysIssuer = z.object({ authorization_response_iss_parameter_supported: z.literal(true) });

/** What a finished sign-in leaves, kept in the vault: enough to renew its access token. */
export const SignIn = z.object({
  serverUrl: z.string(),
  issuer: z.string(),
  metadata: OAuthMetadataSchema,
  client: OAuthClientInformationFullSchema,
  resource: z.string().optional(),
  tokens: OAuthTokensSchema,
});
export type SignIn = z.infer<typeof SignIn>;

/** What the sign-in page sent the browser back with. */
export interface SignInAnswer {
  code?: string | undefined;
  /** Who answered (RFC 9207). */
  iss?: string | undefined;
}

export interface StartedSignIn {
  /** The page to open in the browser. */
  url: string;
  /** Names this sign-in when the browser comes back; nobody else can know it. */
  state: string;
  finish(answer: SignInAnswer): Promise<SignIn>;
}

/** Start an MCP server's own sign-in: OAuth with PKCE, registering tippi as we go. */
export async function startSignIn(
  name: string,
  serverUrl: string,
  challenge: SignInChallenge,
  redirectUrl: string,
): Promise<StartedSignIn> {
  const check = await signInUrlCheck(serverUrl);
  const fetchFn = checkedFetch(check);
  let saysIssuer = false;
  const found = await discoverOAuthServerInfo(serverUrl, {
    resourceMetadataUrl: challenge.resourceMetadataUrl,
    fetchFn: async (url, init) => {
      const response = await fetchFn(url, init);
      const body: unknown = await response
        .clone()
        .json()
        .catch(() => undefined);
      saysIssuer ||= SaysIssuer.safeParse(body).success;
      return response;
    },
  });
  const issuer = found.authorizationServerUrl;
  const metadata = found.authorizationServerMetadata;
  if (!metadata?.registration_endpoint) {
    throw new ConnectorError(`${name} has no sign-in that tippi can use yet`, 'invalid');
  }
  // Else a server could pass its own sign-in off as another's, and be sent that one's codes.
  if (!sameUrl(metadata.issuer, issuer)) {
    throw new ConnectorError(`${name}’s sign-in isn’t set up correctly`, 'invalid');
  }
  // The browser opens this one, so no request of ours checks it.
  await check(metadata.authorization_endpoint);
  const resource = found.resourceMetadata?.resource;
  if (resource && new URL(resource).origin !== new URL(serverUrl).origin) {
    throw new ConnectorError(`${name}’s sign-in is for another server`, 'invalid');
  }
  const scope = withRefresh(
    challenge.scope ?? found.resourceMetadata?.scopes_supported?.join(' '),
    metadata.scopes_supported,
  );
  const canRenew = metadata.grant_types_supported?.includes('refresh_token') ?? true;
  const client = await registerClient(issuer, {
    metadata,
    clientMetadata: {
      client_name: 'tippi',
      client_uri: 'https://tippi.dev',
      redirect_uris: [redirectUrl],
      grant_types: ['authorization_code', ...(canRenew ? ['refresh_token'] : [])],
      response_types: ['code'],
      token_endpoint_auth_method: clientAuth(metadata.token_endpoint_auth_methods_supported),
    },
    scope,
    fetchFn,
  });
  const state = randomBytes(32).toString('base64url');
  const { authorizationUrl, codeVerifier } = await startAuthorization(issuer, {
    metadata,
    clientInformation: client,
    redirectUrl,
    scope,
    state,
    resource,
  });
  return {
    url: authorizationUrl.toString(),
    state,
    finish: async ({ code, iss }) => {
      if (code === undefined) throw new Error('The sign-in was refused');
      if (iss === undefined ? saysIssuer : iss !== metadata.issuer) {
        throw new Error('Another server answered the sign-in');
      }
      const tokens = await exchangeAuthorization(issuer, {
        metadata,
        clientInformation: client,
        authorizationCode: code,
        codeVerifier,
        redirectUri: redirectUrl,
        resource,
        fetchFn,
      });
      return SignIn.parse({ serverUrl, issuer, metadata, client, resource, tokens });
    },
  };
}

/** The sign-in with a new access token, or undefined once only the user can renew it. */
export async function renewSignIn(signIn: SignIn): Promise<SignIn | undefined> {
  if (!signIn.tokens.refresh_token) return undefined;
  try {
    const tokens = await refreshAuthorization(signIn.issuer, {
      metadata: signIn.metadata,
      clientInformation: signIn.client,
      refreshToken: signIn.tokens.refresh_token,
      resource: signIn.resource,
      fetchFn: checkedFetch(await signInUrlCheck(signIn.serverUrl)),
    });
    return { ...signIn, tokens };
  } catch (error) {
    const isOver =
      error instanceof InvalidGrantError ||
      error instanceof InvalidClientError ||
      error instanceof UnauthorizedClientError;
    if (isOver) return undefined;
    // Anything else, such as a lost connection, may work next time. An agent reads the message, and
    // the server's own may quote the tokens it was sent.
    throw new McpUnreachableError('Could not renew the sign-in', { cause: error });
  }
}

/**
 * The server says where its sign-in is, so a public one must not point at this computer or the
 * network it is on. A server that is there itself may.
 */
async function signInUrlCheck(serverUrl: string): Promise<(url: string | URL) => Promise<void>> {
  const isLocal = await isLocalHost(new URL(serverUrl).hostname);
  return async (url) => {
    const { protocol, hostname } = new URL(url);
    if (isLocal) {
      // The browser would hand any other address to whichever app opens it.
      if (!/^https?:$/.test(protocol)) throw new Error('A sign-in must be a web page');
      return;
    }
    if (protocol !== 'https:') throw new Error('A sign-in must use https');
    await assertPublicHost(hostname);
  };
}

function checkedFetch(check: (url: string | URL) => Promise<void>): FetchLike {
  return async (url, init) => {
    await check(url);
    return fetch(url, { ...init, signal: AbortSignal.timeout(TIMEOUT_MS) });
  };
}

/** Some servers hand out a refresh token only when asked; without one, sign-ins last an hour. */
function withRefresh(scope: string | undefined, supported: string[] | undefined) {
  const canAsk = scope && supported?.includes('offline_access');
  return canAsk && !scope.split(' ').includes('offline_access') ? `${scope} offline_access` : scope;
}

/** No client secret when the server allows that: an app on the user's computer can't hide one. */
function clientAuth(supported = ['client_secret_basic']): string {
  if (supported.includes('none')) return 'none';
  return supported.includes('client_secret_basic') ? 'client_secret_basic' : 'client_secret_post';
}

function sameUrl(a: string, b: string): boolean {
  const bare = (url: string) => url.replace(/\/$/, '');
  return bare(a) === bare(b);
}
