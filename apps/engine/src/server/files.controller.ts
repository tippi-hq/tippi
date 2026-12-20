import {
  Body,
  ConflictException,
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
  type ProjectEntry,
  ProjectPath,
} from '@tippi/protocol';
import { z } from 'zod';
import { transaction } from '../db/transaction.js';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import { mediaTypeOf } from '../projects/media-types.js';
import { uploadPath } from '../tools/files.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** The part of Fastify's reply we use, so the controller needs no Fastify types. */
interface HeaderSink {
  header(name: string, value: string): HeaderSink;
}

const PathQuery = z.object({ path: ProjectPath.default('') });
const UploadQuery = z.object({ name: z.string().min(1).max(255) });
const Bytes = z.instanceof(Buffer);

/**
 * Project files for the project pane, uploads and artifacts (WS-2, WS-8, CHAT-3). Files are
 * served with a sandboxing policy: an uploaded HTML page can never run script on our origin.
 */
@Controller('v1')
export class FilesController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('projects/:id/files')
  async list(@Param('id') id: string, @Query() query: unknown): Promise<ProjectEntry[]> {
    const { path } = parseInput(PathQuery, query);
    return this.engine.files.list(await this.#project(id), path);
  }

  @Get('projects/:id/content')
  async content(
    @Param('id') id: string,
    @Query() query: unknown,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const { path } = parseInput(PathQuery, query);
    const body = await this.engine.files.read(await this.#project(id), path);
    sendFileHeaders(reply, path);
    return body;
  }

  /** A file's path on this machine, so the Mac app can open the file itself (WS-2). */
  @Get('projects/:id/location')
  async location(@Param('id') id: string, @Query() query: unknown): Promise<FileLocation> {
    const { path } = parseInput(PathQuery, query);
    return { path: await this.engine.files.location(await this.#project(id), path) };
  }

  @Put('projects/:id/content')
  async write(
    @Param('id') id: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<{ path: string; size: number; version: number | null }> {
    const { path } = parseInput(PathQuery, query);
    const projectId = await this.#project(id, true);
    return this.engine.files.write(this.engine.tenantId, projectId, path, parseInput(Bytes, body));
  }

  @Delete('projects/:id/content')
  @HttpCode(204)
  async remove(@Param('id') id: string, @Query() query: unknown): Promise<void> {
    const { path } = parseInput(PathQuery, query);
    await this.engine.files.remove(await this.#project(id, true), path);
  }

  @Get('projects/:id/versions')
  async versions(@Param('id') id: string, @Query() query: unknown): Promise<ArtifactVersion[]> {
    const { path } = parseInput(PathQuery, query);
    return this.engine.files.versions(this.engine.tenantId, await this.#project(id), path);
  }

  @Get('projects/:id/versions/:versionId')
  async version(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const projectId = await this.#project(id);
    const [entry] = await this.engine.db.kysely
      .selectFrom('artifact_versions')
      .select('path')
      .where('id', '=', parseInput(Id, versionId))
      .execute();
    if (!entry) throw new NotFoundException();
    const body = await this.engine.files.readVersion(this.engine.tenantId, projectId, versionId);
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
    const projectId = await this.#project(session.projectId, true);
    await this.engine.files.write(this.engine.tenantId, projectId, path, bytes);
    // Moving a chat holds it while its folder moves: read held, a move that took the folder
    // before this file landed has committed, and the file is left in the old project.
    const now = await transaction(this.engine.db, (tx) =>
      this.engine.chat.lockSession(tx, this.engine.tenantId, session.id),
    );
    if (!now) throw new NotFoundException();
    if (now.projectId !== projectId) {
      await this.engine.files
        .remove(projectId, path)
        .catch((error: unknown) => log.warn('files.upload_left', { error: String(error) }));
      throw new ConflictException(
        'This chat just moved to another project. Attach the file again.',
      );
    }
    const stored = path.split('/').at(-1) ?? name;
    return { name: stored, path, mediaType: mediaTypeOf(stored), size: bytes.length };
  }

  /** With `open`, an archived project is refused: it is read-only. */
  async #project(id: string, open = false): Promise<string> {
    const row = await this.engine.projects.row(
      this.engine.tenantId,
      parseInput(Id, id),
      undefined,
      open,
    );
    return row.id;
  }
}

function sendFileHeaders(reply: HeaderSink, path: string): void {
  const type = mediaTypeOf(path);
  const inline =
    type.startsWith('image/') || type.startsWith('text/') || type === 'application/pdf';
  const name = encodeURIComponent(path.split('/').at(-1) ?? 'file');
  reply
    // HTML is shown as source: a project file must never run as part of the app.
    .header('content-type', type === 'text/html' ? 'text/plain; charset=utf-8' : type)
    .header('content-disposition', `${inline ? 'inline' : 'attachment'}; filename*=UTF-8''${name}`)
    .header(
      'content-security-policy',
      "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; sandbox",
    )
    .header('x-content-type-options', 'nosniff')
    .header('cache-control', 'no-store');
}
