import type { API } from 'homebridge';
import { AuroraPlatform } from './platform.ts';
import { PLUGIN_NAME, PLATFORM_NAME } from './settings.ts';

export default function register(api: API): void {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, AuroraPlatform);
}
