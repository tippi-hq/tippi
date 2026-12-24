import { join } from 'node:path';
import {
  Body,
  ConflictException,
  Controller,
  Delete,
  Get,
  Headers,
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
  type Artifact,
  type Attachment,
  ExportArtifacts,
  type FileLocation,
  Id,
  type ProjectEntry,
  ProjectPath,
} from '@tippi/protocol';
import { z } from 'zod';
import { transaction } from '../db/transaction.js';
import type { Engine } from '../engine.js';
import { log } from '../log.js';
import { exportArtifacts } from '../projects/export-artifacts.js';
import type { FilePart } from '../projects/files.js';
import { mediaTypeOf } from '../projects/media-types.js';
import { sessionPath } from '../projects/paths.js';
import { uploadPath } from '../tools/files.js';
import { ENGINE } from './engine.token.js';
import { FROM_PHONE, MAX_PHONE_FILE_BYTES } from './phone-requests.js';
import { parseInput } from './validation.js';

/** The part of Fastify's reply we use, so the controller needs no Fastify types. */
interface HeaderSink {
  header(name: string, value: string): HeaderSink;
  code(status: number): HeaderSink;
}

const PathQuery = z.object({ path: ProjectPath.default('') });
const UploadQuery = z.object({
  name: z.string().min(1).max(255),
  /** A file that came in pieces before. Without one, the body is the file. */
  upload: z.uuid().optional(),
});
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
    @Headers('range') range: string | undefined,
    @Headers(FROM_PHONE) fromPhone: string | undefined,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const { path } = parseInput(PathQuery, query);
    const projectId = await this.#project(id);
    const limits = { range, maxBytes: maxBytes(fromPhone) };
    return sendPart(reply, path, await this.engine.files.readPart(projectId, path, limits));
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
  ): Promise<{ path: string; size: number }> {
    const { path } = parseInput(PathQuery, query);
    const projectId = await this.#project(id, true);
    return { path, ...(await this.engine.files.write(projectId, path, parseInput(Bytes, body))) };
  }

  @Delete('projects/:id/content')
  @HttpCode(204)
  async remove(@Param('id') id: string, @Query() query: unknown): Promise<void> {
    const { path } = parseInput(PathQuery, query);
    await this.engine.files.remove(await this.#project(id, true), path);
  }

  /** Every chat's artifacts in the project (TP-310). */
  @Get('projects/:id/artifacts')
  async projectArtifacts(@Param('id') id: string): Promise<Artifact[]> {
    const projectId = await this.#project(id);
    return this.engine.artifacts.list(this.engine.tenantId, { projectId });
  }

  @Get('sessions/:id/artifacts')
  async artifacts(@Param('id') id: string): Promise<Artifact[]> {
    const sessionId = parseInput(Id, id);
    return this.engine.artifacts.list(this.engine.tenantId, { sessionId });
  }

  @Delete('sessions/:id/artifacts')
  @HttpCode(204)
  async removeArtifact(@Param('id') id: string, @Query() query: unknown): Promise<void> {
    const { path } = parseInput(PathQuery, query);
    const { tenantId, chat, artifacts } = this.engine;
    const session = await chat.getSession(tenantId, parseInput(Id, id));
    if (!session) throw new NotFoundException();
    const projectId = await this.#project(session.projectId, true);
    const owner = { tenantId, projectId, sessionId: session.id, taskId: null };
    if (!(await artifacts.remove(owner, path))) throw new NotFoundException();
  }

  /** Copy a chat's artifacts out before it is deleted, to a folder the user picked (TP-310). */
  @Post('sessions/:id/artifacts/export')
  async exportArtifacts(@Param('id') id: string, @Body() body: unknown): Promise<FileLocation> {
    const { folder } = parseInput(ExportArtifacts, body);
    const { tenantId, chat, files, artifacts } = this.engine;
    const sessionId = parseInput(Id, id);
    // Deleting the chat waits for the copy to finish.
    return artifacts.exclusive(sessionId, async () => {
      const session = await chat.getSession(tenantId, sessionId);
      if (!session) throw new NotFoundException();
      const chatFolder = join(files.root(session.projectId), sessionPath(sessionId));
      return { path: await exportArtifacts(artifacts, tenantId, session, folder, chatFolder) };
    });
  }

  @Get('projects/:id/versions/:versionId')
  async version(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Headers('range') range: string | undefined,
    @Headers(FROM_PHONE) fromPhone: string | undefined,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const projectId = await this.#project(id);
    const { version, ...part } = await this.engine.artifacts.read(
      this.engine.tenantId,
      projectId,
      parseInput(Id, versionId),
      { range, maxBytes: maxBytes(fromPhone) },
    );
    return sendPart(reply, version.file, part);
  }

  /**
   * An HTML artifact, running (TP-310). It has an origin of its own and may load from the
   * internet over https, but not from the engine, which is on http and refuses its origin.
   */
  @Get('projects/:id/versions/:versionId/live')
  async live(
    @Param('id') id: string,
    @Param('versionId') versionId: string,
    @Headers(FROM_PHONE) fromPhone: string | undefined,
    @Res({ passthrough: true }) reply: HeaderSink,
  ): Promise<Buffer> {
    const { version, content } = await this.engine.artifacts.read(
      this.engine.tenantId,
      await this.#project(id),
      parseInput(Id, versionId),
      { maxBytes: maxBytes(fromPhone) },
    );
    if (mediaTypeOf(version.path) !== 'text/html') throw new NotFoundException();
    reply
      .header('content-type', 'text/html; charset=utf-8')
      .header('content-security-policy', LIVE_POLICY)
      .header('referrer-policy', 'no-referrer')
      .header('x-content-type-options', 'nosniff')
      .header('cache-control', 'no-store');
    return content;
  }

  /** Upload a file to attach to a message (CHAT-3): raw bytes, or pieces that came before. */
  @Post('sessions/:id/uploads')
  async upload(
    @Param('id') id: string,
    @Query() query: unknown,
    @Body() body: unknown,
  ): Promise<Attachment> {
    const { name, upload } = parseInput(UploadQuery, query);
    if (upload === undefined) return this.#attach(id, name, parseInput(Bytes, body));
    return this.engine.uploads.attach(upload, (content) => this.#attach(id, name, content));
  }

  async #attach(id: string, name: string, bytes: Buffer): Promise<Attachment> {
    const session = await this.engine.chat.getSession(this.engine.tenantId, parseInput(Id, id));
    if (!session) throw new NotFoundException();
    const projectId = await this.#project(session.projectId, true);
    // Files of the same name each keep their own: `nov.pdf`, `nov (1).pdf` (TP-308).
    const path = await this.engine.files.create(projectId, uploadPath(session.id, name), bytes);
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
    return { name, path, mediaType: mediaTypeOf(path), size: bytes.length };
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

const LIVE_POLICY = [
  'sandbox allow-scripts allow-forms allow-popups',
  "default-src https: data: blob: 'unsafe-inline' 'unsafe-eval'",
  'connect-src https: wss: data: blob:',
  'form-action https:',
  "base-uri 'none'",
  "frame-ancestors 'self'",
].join('; ');

/** A phone gets no answer larger than this, so a larger file isn't read for one. */
function maxBytes(fromPhone: string | undefined): number | undefined {
  return fromPhone === undefined ? undefined : MAX_PHONE_FILE_BYTES;
}

/** WebKit plays audio and video only from a server that answers ranges. */
function sendPart(reply: HeaderSink, path: string, { content, size, range }: FilePart): Buffer {
  sendFileHeaders(reply, path);
  reply.header('accept-ranges', 'bytes');
  if (range) reply.code(206).header('content-range', `bytes ${range.start}-${range.end}/${size}`);
  return content;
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
