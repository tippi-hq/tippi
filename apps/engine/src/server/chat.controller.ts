import {
  Body,
  Controller,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Query,
} from '@nestjs/common';
import {
  type Approval,
  DecideApproval,
  Id,
  type Message,
  NewSession,
  SendMessage,
  type Session,
} from '@tippi/protocol';
import { z } from 'zod';
import { UNTITLED } from '../chat/chat-store.js';
import { transaction } from '../db/transaction.js';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListSessions = z.object({ agentId: Id.optional() });

/** Sessions, messages and approvals (CHAT-1, CHAT-2, SAFE-2). Replies stream over `/v1/events`. */
@Controller('v1')
export class ChatController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('sessions')
  sessions(@Query() query: unknown): Promise<Session[]> {
    const { agentId } = parseInput(ListSessions, query);
    return this.engine.chat.listSessions(this.engine.tenantId, agentId);
  }

  @Post('sessions')
  async createSession(@Body() body: unknown): Promise<Session> {
    const input = parseInput(NewSession, body);
    const agent = await this.engine.agents.get(this.engine.tenantId, input.agentId);
    if (!agent || agent.status === 'fired') throw new NotFoundException();
    return transaction(this.engine.db, (tx) =>
      this.engine.chat.createSession(tx, {
        tenantId: this.engine.tenantId,
        workspaceId: agent.workspaceId,
        agentId: agent.id,
        title: input.title ?? UNTITLED,
      }),
    );
  }

  /** The user opened the chat: it is read in every app. */
  @Post('sessions/:id/seen')
  @HttpCode(204)
  async seen(@Param('id') id: string): Promise<void> {
    const found = await this.engine.chat.markSeen(this.engine.tenantId, parseInput(Id, id));
    if (!found) throw new NotFoundException();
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
    return this.engine.approvals.decide(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(DecideApproval, body),
    );
  }
}
