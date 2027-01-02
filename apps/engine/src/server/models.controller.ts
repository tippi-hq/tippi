import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post } from '@nestjs/common';
import {
  AddModelSource,
  type AvailableModel,
  type CodexStatus,
  type DetectedSource,
  Id,
  type ModelSource,
  SignInKind,
  type SignInStatus,
  StartSignIn,
  type SubscriptionSourceKind,
} from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { detectLocalSources } from '../models/discovery.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Model sources and the models they offer (MOD-1..3, AGT-3). Keys go in and are never sent back. */
@Controller('v1/models')
export class ModelsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('sources')
  sources(): Promise<ModelSource[]> {
    return this.engine.models.listSources(this.engine.tenantId);
  }

  @Post('sources')
  async addSource(@Body() body: unknown): Promise<ModelSource> {
    const source = await this.engine.models.addSource(
      this.engine.tenantId,
      parseInput(AddModelSource, body),
    );
    // Install Codex now, while the user sets up, rather than when the first task needs it.
    if (source.kind === 'codex') await this.engine.codex.prepare();
    return source;
  }

  /** Checks a key and lists what it offers, without saving it. */
  @Post('verify')
  @HttpCode(200)
  verify(@Body() body: unknown): Promise<AvailableModel[]> {
    return this.engine.models.verify(parseInput(AddModelSource, body));
  }

  @Delete('sources/:id')
  @HttpCode(204)
  async removeSource(@Param('id') id: string): Promise<void> {
    await this.engine.models.removeSource(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('sources/:id/models')
  models(@Param('id') id: string): Promise<AvailableModel[]> {
    return this.engine.models.models(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('codex')
  codex(): Promise<CodexStatus> {
    return this.engine.codex.status();
  }

  /** Installs Codex if it isn't on this Mac. Answers at once; `GET codex` follows it. */
  @Post('codex/download')
  @HttpCode(202)
  downloadCodex(): Promise<CodexStatus> {
    return this.engine.codex.prepare();
  }

  /** Signs in, installing the subscription's CLI first if needed. `GET sign-in/:kind` follows it. */
  @Post('sign-in')
  @HttpCode(202)
  startSignIn(@Body() body: unknown): Promise<SignInStatus> {
    return this.engine.signIns.start(parseInput(StartSignIn, body).kind);
  }

  @Get('sign-in/:kind')
  signIn(@Param('kind') kind: string): SignInStatus {
    return this.engine.signIns.status(parseInput(SignInKind, kind));
  }

  @Delete('sign-in/:kind')
  @HttpCode(204)
  cancelSignIn(@Param('kind') kind: string): void {
    this.engine.signIns.cancel(parseInput(SignInKind, kind));
  }

  /** The subscriptions this computer's system can use. A phone can't tell which system that is. */
  @Get('subscriptions')
  async subscriptions(): Promise<SubscriptionSourceKind[]> {
    const { offeredSubscriptions } = await import('../cli-agents/cli-agents.js');
    return offeredSubscriptions();
  }

  /** Local model servers and subscription CLIs found on this machine (MOD-2, MOD-3). */
  @Get('detect')
  async detect(): Promise<DetectedSource[]> {
    const { detectCliAgents } = await import('../cli-agents/cli-sign-in.js');
    const [local, cli] = await Promise.all([
      detectLocalSources(),
      detectCliAgents(this.engine.sandbox),
    ]);
    return [...local, ...cli];
  }
}
