import {
  Body,
  Controller,
  Delete,
  Get,
  HttpCode,
  Inject,
  Param,
  Patch,
  Post,
  Query,
} from '@nestjs/common';
import {
  AddProjectFolder,
  DuplicateProject,
  Id,
  MoveChat,
  NewProject,
  type Project,
  type SearchHit,
  SearchQuery,
  UpdateProject,
} from '@tippi/protocol';
import { searchChats } from '../chat/search.js';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Projects: settings, picks, folders, archive and delete; moving chats; ⌘K search (TP-280). */
@Controller('v1')
export class ProjectsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('projects')
  list(): Promise<Project[]> {
    return this.engine.projects.list(this.engine.tenantId);
  }

  @Post('projects')
  create(@Body() body: unknown): Promise<Project> {
    return this.engine.projects.create(this.engine.tenantId, parseInput(NewProject, body));
  }

  @Patch('projects/:id')
  async update(@Param('id') id: string, @Body() body: unknown): Promise<Project> {
    const change = parseInput(UpdateProject, body);
    const project = await this.engine.projects.update(
      this.engine.tenantId,
      parseInput(Id, id),
      change,
    );
    // Switched on, or fewer days: chats already past them are archived now, not within the hour.
    if (change.autoArchive !== undefined || change.autoArchiveDays !== undefined) {
      await this.engine.autoArchive.soon(this.engine.tenantId);
    }
    return project;
  }

  @Delete('projects/:id')
  @HttpCode(204)
  async delete(@Param('id') id: string): Promise<void> {
    await this.engine.lifecycle.delete(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('projects/:id/duplicate')
  duplicate(@Param('id') id: string, @Body() body: unknown): Promise<Project> {
    const { name } = parseInput(DuplicateProject, body);
    return this.engine.projects.duplicate(this.engine.tenantId, parseInput(Id, id), name);
  }

  @Post('projects/:id/archive')
  @HttpCode(200)
  archive(@Param('id') id: string): Promise<Project> {
    return this.engine.lifecycle.archive(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('projects/:id/unarchive')
  @HttpCode(200)
  unarchive(@Param('id') id: string): Promise<Project> {
    return this.engine.lifecycle.unarchive(this.engine.tenantId, parseInput(Id, id));
  }

  @Post('projects/:id/folders')
  addFolder(@Param('id') id: string, @Body() body: unknown): Promise<Project> {
    const { path } = parseInput(AddProjectFolder, body);
    return this.engine.projects.addFolder(this.engine.tenantId, parseInput(Id, id), path);
  }

  @Delete('projects/:id/folders/:folderId')
  removeFolder(@Param('id') id: string, @Param('folderId') folderId: string): Promise<Project> {
    return this.engine.lifecycle.removeFolder(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(Id, folderId),
    );
  }

  /** Forget what agents learned in the project. About you is not touched. */
  @Delete('projects/:id/memories')
  @HttpCode(204)
  async clearMemory(@Param('id') id: string): Promise<void> {
    const project = await this.engine.projects.row(this.engine.tenantId, parseInput(Id, id));
    await this.engine.memory.clearProject(this.engine.tenantId, project.id);
  }

  @Post('sessions/:id/move')
  @HttpCode(204)
  async moveChat(@Param('id') id: string, @Body() body: unknown): Promise<void> {
    const { projectId } = parseInput(MoveChat, body);
    await this.engine.lifecycle.moveChat(this.engine.tenantId, parseInput(Id, id), projectId);
  }

  @Get('search')
  search(@Query() query: unknown): Promise<SearchHit[]> {
    const { q } = parseInput(SearchQuery, query);
    return searchChats(this.engine.db, this.engine.tenantId, q);
  }
}
