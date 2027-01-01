import { Controller, Get, Header, Inject, Query } from '@nestjs/common';
import { z } from 'zod';
import { SIGN_IN_PATH } from '../connectors/mcp-servers.js';
import type { Engine } from '../engine.js';
import { SIGN_IN_PAGE_POLICY, signInPage } from '../sign-in-page/sign-in-page.js';
import { ENGINE } from './engine.token.js';

const Answer = z.object({
  state: z.string(),
  code: z.string().optional(),
  iss: z.string().optional(),
});

/**
 * Where an MCP server's sign-in sends the browser back to. The browser has no session with the
 * engine, so what lets it in is `state`: random, known only to this sign-in, and good once.
 */
@Controller(SIGN_IN_PATH)
export class SignInController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  @Header('content-type', 'text/html; charset=utf-8')
  @Header('content-security-policy', SIGN_IN_PAGE_POLICY)
  @Header('referrer-policy', 'no-referrer')
  @Header('cache-control', 'no-store')
  async finish(@Query() query: unknown): Promise<string> {
    const answer = Answer.safeParse(query);
    const { connectors } = this.engine;
    return answer.success && (await connectors.finishSignIn(answer.data.state, answer.data))
      ? signInPage('done')
      : signInPage('failed');
  }
}
