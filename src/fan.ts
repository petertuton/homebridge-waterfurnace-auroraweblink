import type { Service } from 'homebridge';
import { Handlers, booleanInput } from './accessory.ts';
import type { AccessoryContext } from './accessory.ts';
import { CommunicationError } from './mqtt.ts';

export class ZoneFan {
  readonly service: Service;
  readonly intermittent: Service;
  private readonly handlers: Handlers;

  constructor(context: AccessoryContext) {
    const { hap, accessory, name, mqtt, deviceId, nodeId } = context;
    const C = hap.Characteristic;
    this.service = accessory.getService(hap.Service.Fan)
      ?? accessory.addService(hap.Service.Fan, name);
    this.intermittent = accessory.getServiceById(hap.Service.Switch, 'intermittent')
      ?? accessory.addService(hap.Service.Switch, `${name} Intermittent`, 'intermittent');
    this.service.setCharacteristic(C.Name, name);
    this.intermittent.setCharacteristic(C.Name, `${name} Intermittent`);
    const mode = (): string => {
      const state = mqtt.value(deviceId, nodeId, 'target-fan-mode');
      if (!['auto', 'continuous', 'intermittent'].includes(state)) {
        throw new CommunicationError('Unknown fan request mode');
      }
      return state;
    };
    const write = (value: string) => mqtt.write(deviceId, nodeId, 'target-fan-mode', value);
    this.handlers = new Handlers(context);
    this.handlers.bind(this.service.getCharacteristic(C.On), () => mode() === 'continuous',
      value => mqtt.execute(deviceId, nodeId,
        () => write(booleanInput(value) ? 'continuous' : 'auto')));
    this.handlers.bind(this.intermittent.getCharacteristic(C.On), () => mode() === 'intermittent',
      value => mqtt.execute(deviceId, nodeId, async () => {
        if (booleanInput(value)) {
          await write('intermittent');
        } else if (mode() === 'intermittent') {
          await write('auto');
        }
      }));
  }

  update(): void {
    this.handlers.update();
  }
}
