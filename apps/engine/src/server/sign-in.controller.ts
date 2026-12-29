import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { SIGN_IN_PATH } from '../connectors/mcp-servers.js';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';

const Answer = z.object({
  state: z.string(),
  code: z.string().optional(),
  iss: z.string().optional(),
});

/** Nothing from the address goes on the page: whoever made the link chose that. */
const page = (title: string, text: string) => `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="light dark">
<title>${title}</title>
<style>body{font:16px/1.5 system-ui;margin:20vh auto;max-width:24rem;padding:0 1rem;text-align:center}</style>
<h1>${title}</h1>
<p>${text}</p>
</html>
`;

/**
 * Where an MCP server's sign-in sends the browser back to. The browser has no session with the
 * engine, so what lets it in is `state`: random, known only to this sign-in, and good once.
 */
@Controller(SIGN_IN_PATH)
export class SignInController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  @Header('content-type', 'text/html; charset=utf-8')
  @Header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'")
  @Header('referrer-policy', 'no-referrer')
  @Header('cache-control', 'no-store')
  async finish(@Query() query: unknown): Promise<string> {
    const answer = Answer.safeParse(query);
    const { connectors } = this.engine;
    return answer.success && (await connectors.finishSignIn(answer.data.state, answer.data))
      ? page('You’re signed in', 'You can close this page and go back to tippi.')
      : page('The sign-in didn’t work', 'Close this page and try again in tippi.');
  }
}
