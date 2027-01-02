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
  Put,
  Query,
} from '@nestjs/common';
import {
  AddMcpServer,
  type AuthConfig,
  type ComposioSetup,
  type Connector,
  ConnectRegistry,
  type ConnectStarted,
  ConnectToolkit,
  Id,
  type RegistryList,
  ReplaceKey,
  SetComposioKey,
  type Toolkit,
  ToolkitSlug,
  UpdateConnector,
} from '@tippi/protocol';
import { z } from 'zod';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

const ToolkitSearch = z.object({ search: z.string().trim().max(100).optional() });

/** Connectors (J8): Composio with the user's own key, and MCP servers. Secrets never come back. */
@Controller('v1/connectors')
export class ConnectorsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  list(): Promise<Connector[]> {
    return this.engine.connectors.list(this.engine.tenantId);
  }

  /** Checks sign-ins in progress; the page polls this while one is open. */
  @Post('refresh')
  refresh(): Promise<Connector[]> {
    return this.engine.connectors.refresh(this.engine.tenantId);
  }

  /** Rename an account, e.g. "work". */
  @Patch(':id')
  update(@Param('id') id: string, @Body() body: unknown): Promise<Connector> {
    const { label } = parseInput(UpdateConnector, body);
    return this.engine.connectors.setLabel(this.engine.tenantId, parseInput(Id, id), label);
  }

  @Delete(':id')
  @HttpCode(204)
  async remove(@Param('id') id: string): Promise<void> {
    await this.engine.connectors.remove(this.engine.tenantId, parseInput(Id, id));
  }

  @Get('composio')
  composio(): Promise<ComposioSetup> {
    return this.engine.connectors.composioSetup(this.engine.tenantId);
  }

  @Put('composio/key')
  @HttpCode(204)
  async setComposioKey(@Body() body: unknown): Promise<void> {
    const { apiKey } = parseInput(SetComposioKey, body);
    await this.engine.connectors.setComposioKey(this.engine.tenantId, apiKey);
  }

  @Get('composio/toolkits')
  toolkits(@Query() query: unknown): Promise<Toolkit[]> {
    const { search } = parseInput(ToolkitSearch, query);
    return this.engine.connectors.toolkits(this.engine.tenantId, search || undefined);
  }

  @Get('composio/toolkits/:toolkit/auth-configs')
  authConfigs(@Param('toolkit') toolkit: string): Promise<AuthConfig[]> {
    return this.engine.connectors.authConfigChoices(
      this.engine.tenantId,
      parseInput(ToolkitSlug, toolkit),
    );
  }

  @Post('composio/connect')
  connect(@Body() body: unknown): Promise<ConnectStarted> {
    const { toolkit, ...options } = parseInput(ConnectToolkit, body);
    return this.engine.connectors.connect(this.engine.tenantId, toolkit, options);
  }

  @Get('registry')
  registry(): Promise<RegistryList> {
    return this.engine.connectors.registry();
  }

  @Post('registry/connect')
  connectRegistry(@Body() body: unknown): Promise<Connector> {
    return this.engine.connectors.connectRegistry(
      this.engine.tenantId,
      parseInput(ConnectRegistry, body),
    );
  }

  @Post(':id/sign-in')
  signIn(@Param('id') id: string): Promise<Connector> {
    return this.engine.connectors.signIn(this.engine.tenantId, parseInput(Id, id));
  }

  @Put(':id/key')
  replaceKey(@Param('id') id: string, @Body() body: unknown): Promise<Connector> {
    return this.engine.connectors.replaceKey(
      this.engine.tenantId,
      parseInput(Id, id),
      parseInput(ReplaceKey, body),
    );
  }

  @Post('mcp')
  addMcpServer(@Body() body: unknown): Promise<Connector> {
    return this.engine.connectors.addMcpServer(
      this.engine.tenantId,
      parseInput(AddMcpServer, body),
    );
  }
}
