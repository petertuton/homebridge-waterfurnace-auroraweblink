import { Handlers } from './accessory.ts';
import type { AccessoryContext } from './accessory.ts';
import { CommunicationError } from './mqtt.ts';
import { numericValue } from './temperature.ts';

export class SystemHumidity {
  private readonly handlers: Handlers;

  constructor(context: AccessoryContext) {
    const { hap, accessory, name, mqtt, deviceId, nodeId } = context;
    const service = accessory.getService(hap.Service.HumiditySensor)
      ?? accessory.addService(hap.Service.HumiditySensor, name);
    service.setCharacteristic(hap.Characteristic.Name, name);
    this.handlers = new Handlers(context);
    this.handlers.bind(service.getCharacteristic(hap.Characteristic.CurrentRelativeHumidity), () => {
      const value = numericValue(mqtt.property(deviceId, nodeId, 'relative-humidity'));
      if (value < 0 || value > 100) {
        throw new CommunicationError('Humidity is outside 0-100 percent');
      }
      return value;
    });
  }

  update(): void {
    this.handlers.update();
  }
}
