import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  NotFoundException,
  Param,
  Post,
  Put,
  Query,
  Res,
} from '@nestjs/common';
import {
  type ArtifactVersion,
  type Attachment,
  type FileLocation,
  Id,
  type Workspace,
  type WorkspaceEntry,
  WorkspacePath,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { uploadPath } from '../tools/files.js';
import { mediaTypeOf } from '../workspaces/media-types.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The part of Fastify's reply we use, so the controller needs no Fastify types. */
interface HeaderSink {
  header(name: string, value: string): HeaderSink;
}

const PathQuery = z.object({ path: WorkspacePath.default('') });
const UploadQuery = z.object({ name: z.string().min(1).max(255) });
const Bytes = z.instanceof(Buffer);

/**
 * Workspace files for the workspace pane, uploads and artifacts (WS-2, WS-8, CHAT-3). Files are
 * served with a sandboxing policy: an uploaded HTML page can never run script on our origin.
 */
@Controller('v1')
export class FilesController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('workspaces')
  async workspaces(): Promise<Workspace[]> {
    const rows = await this.engine.db.kysely
      .selectFrom('workspaces')
      .select(['id', 'name', 'created_at'])
      .where('tenant_id', '=', this.engine.tenantId)
      .orderBy('created_at')
      .execute();
    return rows.map((row) => ({ id: row.id, name: row.name, createdAt: Number(row.created_at) }));
  }

  @Get('workspaces/:id/files')
  async list(@Param('id') id: string, @Query() query: unknown): Promise<WorkspaceEntry[]> {
    const { path } = parseInput(PathQuery, query);
    return this.engine.files.list(await this.#workspace(id), path);
  }

  @Get('workspaces/:id/content')
  async content(
    @Param('id') id: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const { path } = parseInput(PathQuery, query);
    const body = await this.engine.files.read(await this.#workspace(id), path);
    sendFileHeaders(reply, path);
    return body;
  }

  /** A file's path on this machine, so the Mac app can open the file itself (WS-2). */
  @Get('workspaces/:id/location')
  async location(@Param('id') id: string, @Query() query: unknown): Promise<FileLocation> {
    const { path } = parseInput(PathQuery, query);
    return { path: await this.engine.files.location(await this.#workspace(id), path) };
  }

  @Put('workspaces/:id/content')
  async write(
    @Param('id') id: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<{ path: string; size: number; version: number | null }> {
    const { path } = parseInput(PathQuery, query);
    const workspaceId = await this.#workspace(id);
    return this.engine.files.write(
      this.engine.tenantId,
      workspaceId,
      path,
      parseInput(Bytes, body),
    );
  }

  @Delete('workspaces/:id/content')
  @HttpCode(204)
  async remove(@Param('id') id: string, @Query() query: unknown): Promise<void> {
    const { path } = parseInput(PathQuery, query);
    await this.engine.files.remove(await this.#workspace(id), path);
  }

  @Get('workspaces/:id/versions')
  async versions(@Param('id') id: string, @Query() query: unknown): Promise<ArtifactVersion[]> {
    const { path } = parseInput(PathQuery, query);
    return this.engine.files.versions(this.engine.tenantId, await this.#workspace(id), path);
  }

  @Get('workspaces/:id/versions/:versionId')
  async version(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const workspaceId = await this.#workspace(id);
    const [entry] = await this.engine.db.kysely
      .selectFrom('artifact_versions')
      .select('path')
      .where('id', '=', parseInput(Id, versionId))
      .execute();
    if (!entry) throw new NotFoundException();
    const body = await this.engine.files.readVersion(this.engine.tenantId, workspaceId, versionId);
    sendFileHeaders(reply, entry.path);
    return body;
  }

  /** Upload a file to attach to a message (CHAT-3). The body is the raw bytes. */
  @Post('sessions/:id/uploads')
  async upload(
    @Param('id') id: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<Attachment> {
    const { name } = parseInput(UploadQuery, query);
    const session = await this.engine.chat.getSession(this.engine.tenantId, parseInput(Id, id));
    if (!session) throw new NotFoundException();
    const path = uploadPath(session.id, name);
    const bytes = parseInput(Bytes, body);
    await this.engine.files.write(this.engine.tenantId, session.workspaceId, path, bytes);
    const stored = path.split('/').at(-1) ?? name;
    return { name: stored, path, mediaType: mediaTypeOf(stored), size: bytes.length };
  }

  async #workspace(id: string): Promise<string> {
    const row = await this.engine.db.kysely
      .selectFrom('workspaces')
      .select('id')
      .where('tenant_id', '=', this.engine.tenantId)
      .where('id', '=', parseInput(Id, id))
      .executeTakeFirst();
    if (!row) throw new NotFoundException();
    return row.id;
  }
}

function sendFileHeaders(reply: HeaderSink, path: string): void {
  const type = mediaTypeOf(path);
  const inline =
    type.startsWith('image/') || type.startsWith('text/') || type === 'application/pdf';
  const name = encodeURIComponent(path.split('/').at(-1) ?? 'file');
  reply
    // HTML is shown as source: a workspace file must never run as part of the app.
    .header('content-type', type === 'text/html' ? 'text/plain; charset=utf-8' : type)
    .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`)
    .header(
      'content-security-policy',
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    )
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'no-store');
}
