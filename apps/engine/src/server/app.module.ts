import { type DynamicModule, Module } from '@nestjs/common';
import { APP_FILTER } from '@nestjs/core';
import type { Engine } from '../engine.js';
import { AgentsController } from './agents.controller.js';
import { BrowserController } from './browser.controller.js';
import { ChatController } from './chat.controller.js';
import { ConnectorsController } from './connectors.controller.js';
import { DomainErrorsFilter } from './domain-errors.filter.js';
import { ENGINE } from './engine.token.js';
import { FilesController } from './files.controller.js';
import { HealthController } from './health.controller.js';
import { MemoryController } from './memory.controller.js';
import { ModelsController } from './models.controller.js';
import { NotificationsController } from './notifications.controller.js';
import { PhoneNotificationsController } from './phone-notifications.controller.js';
import { PhonesController } from './phones.controller.js';
import { PreferencesController } from './preferences.controller.js';
import { ProjectsController } from './projects.controller.js';
import { SandboxController } from './sandbox.controller.js';
import { ScheduledJobsController } from './scheduled-jobs.controller.js';
import { SignInController } from './sign-in.controller.js';
import { TasksController } from './tasks.controller.js';
import { UpdatesController } from './updates.controller.js';
import { UploadsController } from './uploads.controller.js';
import { WebUiController } from './web-ui.controller.js';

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
      ProjectsController,
      FilesController,
      SandboxController,
      MemoryController,
      ConnectorsController,
      SignInController,
      NotificationsController,
      PreferencesController,
      PhoneNotificationsController,
      PhonesController,
      ScheduledJobsController,
      UpdatesController,
      UploadsController,
      WebUiController,
      BrowserController,
    ],
    providers: [
      { provide: ENGINE, useValue: engine },
      { provide: APP_FILTER, useClass: DomainErrorsFilter },
    ],
  };
}
