import { type ArgumentsHost, Catch, HttpException } from '@nestjs/common';
import { BaseExceptionFilter } from '@nestjs/core';
import { HireError } from '../agents/agent-store.js';
import { NotHandedOver } from '../browser/browsers.js';
import { ApprovalError } from '../chat/approvals.js';
import { ChatError } from '../chat/chat-error.js';
import { CliMissingError } from '../cli-agents/cli-agents.js';
import { ComposioError } from '../connectors/composio.js';
import { ConnectorError } from '../connectors/connector-error.js';
import { McpUnreachableError } from '../connectors/mcp-clients.js';
import { RegistryError } from '../connectors/registry.js';
import { SourceAuthError } from '../models/discovery.js';
import { MissingSourceError, UnknownModelError } from '../models/model-store.js';
import { PhoneError } from '../phones/phone-error.js';
import { UploadError } from '../phones/uploads.js';
import {
  ProjectFileMissingError,
  ProjectFileTooLargeError,
  ProjectPathError,
} from '../projects/files.js';
import { ProjectError } from '../projects/project-error.js';
import { SandboxError } from '../sandbox/sandbox.js';
import { ScheduleError } from '../schedules/rule.js';
import { ScheduledJobError } from '../schedules/scheduler.js';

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
  if (error instanceof ApprovalError) {
    return error.code === 'not-found' ? 404 : error.code === 'conflict' ? 409 : 400;
  }
  if (error instanceof ChatError) {
    // 423: the same message goes through once the new agent has the chat.
    return { 'not-found': 404, conflict: 409, 'changing-hands': 423 }[error.code];
  }
  if (error instanceof HireError) return 400;
  if (error instanceof MissingSourceError) return 404;
  if (error instanceof SourceAuthError || error instanceof CliMissingError) return 400;
  if (error instanceof UnknownModelError) return 400;
  if (error instanceof ProjectPathError) return 400;
  if (error instanceof SandboxError) return 503;
  if (error instanceof ProjectFileMissingError) return 404;
  if (error instanceof ProjectFileTooLargeError) return 413;
  if (error instanceof ProjectError) {
    return error.code === 'not-found' ? 404 : error.code === 'conflict' ? 409 : 400;
  }
  if (error instanceof ConnectorError) {
    return error.code === 'not-found' ? 404 : error.code === 'conflict' ? 409 : 400;
  }
  // A refused key is the user's to fix; anything else is Composio's or the server's trouble.
  if (error instanceof ComposioError) {
    return error.status === 401 || error.status === 403 ? 400 : 502;
  }
  if (error instanceof McpUnreachableError || error instanceof RegistryError) return 502;
  if (error instanceof NotHandedOver) return 409;
  if (error instanceof PhoneError) return error.code === 'not-found' ? 404 : 502;
  if (error instanceof UploadError) return error.code === 'conflict' ? 409 : 413;
  if (error instanceof ScheduleError) return 400;
  if (error instanceof ScheduledJobError) {
    return error.code === 'not-found' ? 404 : error.code === 'conflict' ? 409 : 400;
  }
  return undefined;
}
