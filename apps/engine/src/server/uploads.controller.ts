import { Body, Controller, Get, Inject, Param, Put, Query } from '@nestjs/common';
import type { UploadProgress } from '@tippi/protocol';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const UploadId = z.uuid();
const PieceQuery = z.object({ at: z.coerce.number().int().nonnegative() });
const Piece = z.instanceof(Buffer);

/** Files that come in pieces, because a phone can't send a large one at once (RLY-7). */
@Controller('v1/uploads')
export class UploadsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get(':id')
  progress(@Param('id') id: string): Promise<UploadProgress> {
    return this.engine.uploads.progress(parseInput(UploadId, id));
  }

  @Put(':id')
  add(
    @Param('id') id: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<UploadProgress> {
    const { at } = parseInput(PieceQuery, query);
    return this.engine.uploads.add(parseInput(UploadId, id), at, parseInput(Piece, body));
  }
}
