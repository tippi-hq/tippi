import { Body, Controller, Delete, Get, HttpCode, Inject, Param, Post, Put } from '@nestjs/common';
import {
  DeviceId,
  type PairingCodes,
  type PhonesStatus,
  SetRelay,
  ShowCodes,
} from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { parseInput } from './validation.js';

/** Paired phones and the relay (RLY-5, RLY-9). What happens next arrives as `phones` events. */
@Controller('v1/phones')
export class PhonesController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get()
  status(): Promise<PhonesStatus> {
    return this.engine.phones.status();
  }

  /** New codes to show. The ones before stop working. */
  @Post('codes')
  showCodes(@Body() body: unknown): Promise<PairingCodes> {
    return this.engine.phones.showCodes(parseInput(ShowCodes, body));
  }

  @Delete('codes')
  @HttpCode(204)
  async hideCodes(): Promise<void> {
    await this.engine.phones.hideCodes();
  }

  /** Every phone has to pair again on the new relay. */
  @Put('relay')
  @HttpCode(204)
  async setRelay(@Body() body: unknown): Promise<void> {
    await this.engine.phones.setRelay(parseInput(SetRelay, body).url);
  }

  @Delete(':id')
  @HttpCode(204)
  async unpair(@Param('id') id: string): Promise<void> {
    await this.engine.phones.unpair(parseInput(DeviceId, id));
  }
}
