import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Patch,
  Post,
  Put,
  Query,
} from '@nestjs/common';
import {
  type Approval,
  AssignChat,
  DecideApproval,
  Id,
  type Message,
  NewSession,
  PermissionSettings,
  SendMessage,
  type Session,
  SetPermissionMode,
  UpdateSession,
} from '@tippi/protocol';
import { z } from 'zod';
import { UNTITLED } from '../chat/chat-store.js';
import { deleteChat } from '../chat/delete-chat.js';
import { transaction } from '../db/transaction.js';
import type { Engine } from '../engine.js';
import { decideApproval } from '../pdf/unlock.js';
import { permissionSettings, setPermissionSettings } from '../permissions/modes.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListSessions = z.object({ agentId: Id.optional(), projectId: Id.optional() });

/**
 * Sessions, messages, approvals and permission modes (CHAT-1, CHAT-2, SAFE-2). Replies stream
 * over `/v1/events`.
 */
@Controller('v1')
export class ChatController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('sessions')
  sessions(@Query() query: unknown): Promise<Session[]> {
    return this.engine.chat.listSessions(this.engine.tenantId, parseInput(ListSessions, query));
  }

  @Post('sessions')
  async createSession(@Body() body: unknown): Promise<Session> {
    const input = parseInput(NewSession, body);
    const tenantId = this.engine.tenantId;
    const agent = await this.engine.agents.get(tenantId, input.agentId);
    if (!agent || agent.status === 'fired') throw new NotFoundException();
    return transaction(this.engine.db, async (tx) =>
      this.engine.chat.createSession(tx, {
        tenantId,
        projectId: await this.engine.projects.projectForChat(tenantId, input.projectId, agent, tx),
        agentId: agent.id,
        title: input.title ?? UNTITLED,
      }),
    );
  }

  /** Rename the chat, archive it or bring it back, or pin or unpin it. */
  @Patch('sessions/:id')
  async updateSession(@Param('id') id: string, @Body() body: unknown): Promise<Session> {
    await this.#refuseArchivedProject(parseInput(Id, id));
    const session = await this.engine.chat.updateSession(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(UpdateSession, body),
    );
    if (!session) throw new NotFoundException();
    return session;
  }

  /** Delete the chat for good, with its files and scheduled jobs. */
  @Delete('sessions/:id')
  @HttpCode(204)
  async deleteSession(@Param('id') id: string): Promise<void> {
    await this.#refuseArchivedProject(parseInput(Id, id));
    const deleted = await deleteChat(this.engine, this.engine.tenantId, parseInput(Id, id));
    if (!deleted) throw new NotFoundException();
  }

  /** The user opened the chat: it is read in every app. */
  @Post('sessions/:id/seen')
  @HttpCode(204)
  async seen(@Param('id') id: string): Promise<void> {
    const found = await this.engine.chat.markSeen(this.engine.tenantId, parseInput(Id, id));
    if (!found) throw new NotFoundException();
  }

  /** The chat's own mode, or null for its agent's: applies from the next message. */
  @Put('sessions/:id/permission-mode')
  @HttpCode(204)
  async setPermissionMode(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { mode } = parseInput(SetPermissionMode, body);
    const found = await this.engine.chat.setPermissionMode(
      this.engine.tenantId,
      parseInput(Id, id),
      mode,
    );
    if (!found) throw new NotFoundException();
  }

  /** Assign the chat to another agent, which takes over once the reply under way is complete. */
  @Put('sessions/:id/agent')
  async assign(@Param('id') id: string, @Body() body: unknown): Promise<Session> {
    const { agentId } = parseInput(AssignChat, body);
    await this.#refuseArchivedProject(parseInput(Id, id));
    return this.engine.assignments.assign(this.engine.tenantId, parseInput(Id, id), agentId);
  }

  @Post('sessions/:id/stop')
  @HttpCode(204)
  async stopChat(@Param('id') id: string): Promise<void> {
    await this.engine.chatService.stopChat(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('sessions/:id/messages')
  async messages(@Param('id') id: string): Promise<Message[]> {
    const session = await this.engine.chat.getSession(this.engine.tenantId, parseInput(Id, id));
    if (!session) throw new NotFoundException();
    return this.engine.chat.listMessages(this.engine.tenantId, session.id);
  }

  @Post('sessions/:id/messages')
  send(
    @Param('id') id: string,
    @Body() body: unknown,
  ): Promise<{ message: Message; reply: Message }> {
    return this.engine.chatService.send(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(SendMessage, body),
    );
  }

  @Post('messages/:id/stop')
  @HttpCode(204)
  async stop(@Param('id') id: string): Promise<void> {
    await this.engine.chatService.stop(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('messages/:id/retry')
  retry(@Param('id') id: string): Promise<Message> {
    return this.engine.chatService.retry(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('sessions/:id/approvals')
  approvals(@Param('id') id: string): Promise<Approval[]> {
    return this.engine.approvals.ofSession(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('approvals/:id/decide')
  @HttpCode(200)
  decide(@Param('id') id: string, @Body() body: unknown): Promise<Approval> {
    const { db, files, approvals, chat, pdfPasswords } = this.engine;
    return decideApproval(
      { db, files, approvals, chat, passwords: pdfPasswords },
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(DecideApproval, body),
    );
  }

  @Get('permissions/settings')
  permissions(): Promise<PermissionSettings> {
    return permissionSettings(this.engine.db.kysely, this.engine.tenantId);
  }

  @Put('permissions/settings')
  @HttpCode(204)
  async setPermissions(@Body() body: unknown): Promise<void> {
    const settings = parseInput(PermissionSettings, body);
    await setPermissionSettings(this.engine.db, this.engine.clock, this.engine.tenantId, settings);
  }

  /** A chat in an archived project can be read, not changed: it is read-only. */
  async #refuseArchivedProject(sessionId: string): Promise<void> {
    const session = await this.engine.chat.getSession(this.engine.tenantId, sessionId);
    if (session)
      await this.engine.projects.row(this.engine.tenantId, session.projectId, undefined, true);
  }
}
