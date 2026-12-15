import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { Engine } from '../engine.js';
import { AgentsController } from './agents.controller.js';
import { ChatController } from './chat.controller.js';
import { ConnectorsController } from './connectors.controller.js';
import { DomainErrorsFilter } from './domain-errors.filter.js';
import { ENGINE } from './engine.token.js';
import { FilesController } from './files.controller.js';
import { HealthController } from './health.controller.js';
import { InboxController } from './inbox.controller.js';
import { MemoryController } from './memory.controller.js';
import { ModelsController } from './models.controller.js';
import { PlaybooksController } from './playbooks.controller.js';
import { ProactivityController } from './proactivity.controller.js';
import { SandboxController } from './sandbox.controller.js';
import { TasksController } from './tasks.controller.js';

@Module({})
class AppModule {}

/** One module: Nest is the transport layer; the engine holds the logic. */
export function appModule(engine: Engine): DynamicModule {
  return {
    module: AppModule,
    controllers: [
      HealthController,
      TasksController,
      AgentsController,
      ModelsController,
      ChatController,
      FilesController,
      SandboxController,
      MemoryController,
      InboxController,
      ProactivityController,
      ConnectorsController,
      PlaybooksController,
    ],
    providers: [
      { provide: ENGINE, useValue: engine },
      { provide: APP_FILTER, useClass: DomainErrorsFilter },
    ],
  };
}
