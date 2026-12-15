import { type DynamicModule, Module } from '@nestjs/common';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { HealthController } from './health.controller.js';
import { TasksController } from './tasks.controller.js';

@Module({})
class AppModule {}

/** One module: Nest is the transport layer; the engine holds the logic. */
export function appModule(engine: Engine): DynamicModule {
  return {
    module: AppModule,
    controllers: [HealthController, TasksController],
    providers: [{ provide: ENGINE, useValue: engine }],
  };
}
