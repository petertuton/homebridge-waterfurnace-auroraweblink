import type { Characteristic, CharacteristicValue, HAP, Logging, PlatformAccessory } from 'homebridge';
import type { AuroraMqtt } from './mqtt.ts';
import { InputError } from './mqtt.ts';

export interface AccessoryContext {
  hap: HAP;
  mqtt: AuroraMqtt;
  log: Pick<Logging, 'warn'>;
  accessory: PlatformAccessory;
  deviceId: string;
  nodeId: string;
  name: string;
}

export class Handlers {
  private readonly context: AccessoryContext;
  private readonly updates: (() => void)[] = [];

  constructor(context: AccessoryContext) {
    this.context = context;
  }

  private error(error: unknown): Error {
    this.context.log.warn('%s: %s', this.context.name,
      error instanceof Error ? error.message : 'Unexpected accessory error');
    return new this.context.hap.HapStatusError(error instanceof InputError
      ? this.context.hap.HAPStatus.INVALID_VALUE_IN_REQUEST
      : this.context.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  bind(characteristic: Characteristic, get: () => CharacteristicValue,
    set?: (value: CharacteristicValue) => Promise<void>): void {
    characteristic.onGet(() => {
      try {
        return get();
      } catch (error) {
        throw this.error(error);
      }
    });
    if (set) {
      characteristic.onSet(async value => {
        try {
          await set(value);
        } catch (error) {
          throw this.error(error);
        }
      });
    }
    let previousError: string | undefined;
    this.updates.push(() => {
      try {
        characteristic.updateValue(get());
        previousError = undefined;
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Unexpected accessory error';
        if (previousError !== message) {
          previousError = message;
          characteristic.updateValue(this.error(error));
        }
      }
    });
  }

  update(): void {
    this.updates.forEach(update => update());
  }
}

export function numberInput(value: CharacteristicValue): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new InputError('Expected a finite number');
  }
  return value;
}

export function booleanInput(value: CharacteristicValue): boolean {
  if (value !== true && value !== false && value !== 0 && value !== 1) {
    throw new InputError('Expected a boolean');
  }
  return value === true || value === 1;
}
