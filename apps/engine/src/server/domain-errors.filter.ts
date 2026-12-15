import { type ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { HireError } from '../agents/agent-store.js';
import { ChatError } from '../chat/chat-task.js';
import { CliMissingError } from '../cli-agents/cli-agents.js';
import { InboxError } from '../inbox/inbox-store.js';
import { SourceAuthError } from '../models/discovery.js';
import { UnknownAliasError } from '../models/model-store.js';
import { InvalidTimeZoneError } from '../proactivity/attention.js';
import { GoalNotFoundError } from '../proactivity/goals.js';
import { SandboxError } from '../sandbox/provider.js';
import { WorkspaceFileMissingError, WorkspacePathError } from '../workspaces/files.js';

/** Maps domain errors to HTTP statuses, so domain code never imports Nest. */
@Catch()
export class DomainErrorsFilter extends BaseExceptionFilter {
  override catch(error: unknown, host: ArgumentsHost): void {
    const status = statusFor(error);
    if (status && error instanceof Error) {
      super.catch(new HttpException({ error: error.message }, status), host);
      return;
    }
    super.catch(error, host);
  }
}

function statusFor(error: unknown): number | undefined {
  if (error instanceof InboxError) return error.code === 'not-found' ? 404 : 409;
  if (error instanceof ChatError) return error.code === 'not-found' ? 404 : 409;
  if (error instanceof HireError || error instanceof UnknownAliasError) return 400;
  if (error instanceof SourceAuthError || error instanceof CliMissingError) return 400;
  if (error instanceof WorkspacePathError || error instanceof InvalidTimeZoneError) return 400;
  if (error instanceof GoalNotFoundError) return 404;
  if (error instanceof SandboxError) return 503;
  if (error instanceof WorkspaceFileMissingError) return 404;
  return undefined;
}
