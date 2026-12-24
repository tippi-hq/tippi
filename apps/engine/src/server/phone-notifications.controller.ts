import {
  Body,
  Controller,
  Delete,
  Get,
  Headers,
  HttpCode,
  Inject,
  NotFoundException,
  Post,
  Put,
} from '@nestjs/common';
import {
  type PhoneNews,
  PhoneNotificationSettings,
  type PhoneNotifications,
  SetWakeKey,
  ToldNews,
} from '@tippi/protocol';
import type { Engine } from '../engine.js';
import { ENGINE } from './engine.token.js';
import { FROM_PHONE } from './phone-requests.js';
import { parseInput } from './validation.js';

/** Notifications on the phone that asks (APP-2). A computer's own app has nothing here. */
@Controller('v1/notifications/phone')
export class PhoneNotificationsController {
  constructor(@Inject(ENGINE) private readonly engine: Engine) {}

  @Get('settings')
  async settings(@Headers(FROM_PHONE) phone?: string): Promise<PhoneNotifications> {
    const { phoneStore } = this.engine;
    const canWake = (await phoneStore.wakeable()).some(({ id }) => id === asPhone(phone));
    return { ...(await phoneStore.notify(asPhone(phone))), canWake };
  }

  @Put('settings')
  @HttpCode(204)
  async setSettings(@Body() body: unknown, @Headers(FROM_PHONE) phone?: string): Promise<void> {
    const settings = parseInput(PhoneNotificationSettings, body);
    await this.engine.phoneStore.setNotify(asPhone(phone), settings);
  }

  /** How to wake it. From the app itself, once its user has allowed notifications. */
  @Put('key')
  @HttpCode(204)
  async setKey(@Body() body: unknown, @Headers(FROM_PHONE) phone?: string): Promise<void> {
    await this.engine.phoneStore.setWakeKey(asPhone(phone), parseInput(SetWakeKey, body).key);
  }

  @Delete('key')
  @HttpCode(204)
  async deleteKey(@Headers(FROM_PHONE) phone?: string): Promise<void> {
    await this.engine.phoneStore.setWakeKey(asPhone(phone), undefined);
    this.engine.phoneNews.forget(asPhone(phone));
  }

  @Get('news')
  news(@Headers(FROM_PHONE) phone?: string): Promise<PhoneNews> {
    return this.engine.phoneNews.news(asPhone(phone));
  }

  /** What it has shown and taken back, so that it isn't told again. */
  @Post('news/told')
  @HttpCode(204)
  told(@Body() body: unknown, @Headers(FROM_PHONE) phone?: string): void {
    this.engine.phoneNews.told(asPhone(phone), parseInput(ToldNews, body));
  }
}

function asPhone(phone: string | undefined): string {
  if (phone === undefined) throw new NotFoundException('Only a phone has these');
  return phone;
}
