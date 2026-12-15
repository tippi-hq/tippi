import { DecideInboxItem, Id, type InboxItem, InboxStatus } from '@dotkin/protocol';
import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ListInbox = z.object({
  status: InboxStatus.optional(),
  agentId: Id.optional(),
  limit: z.coerce.number().int().min(1).max(200).default(100),
});

/** What agents bring to the user: approvals, reports and findings (SAFE-1). */
@Controller('v1/inbox')
export class InboxController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  list(@Query() query: unknown): Promise<InboxItem[]> {
    return this.engine.inbox.list(this.engine.tenantId, parseInput(ListInbox, query));
  }

  @Post(':id/decide')
  decide(@Param('id') id: string, @Body() body: unknown): Promise<InboxItem> {
    return this.engine.inbox.decide(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(DecideInboxItem, body),
    );
  }
}
