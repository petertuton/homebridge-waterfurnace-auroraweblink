import type { Service } from 'homebridge';
import { Handlers, numberInput } from './accessory.ts';
import type { AccessoryContext } from './accessory.ts';
import { bounds, numericValue, setpointPayload, temperature, toCelsius } from './temperature.ts';
import { CommunicationError, InputError } from './mqtt.ts';

export const THERMOSTAT_PROPERTIES = [
  'current-mode', 'target-mode', 'ambient-temperature',
  'heating-target-temperature', 'cooling-target-temperature',
];

const HEATING = 'heating-target-temperature';
const COOLING = 'cooling-target-temperature';

export class ZoneThermostat {
  readonly service: Service;
  private readonly context: AccessoryContext;
  private readonly handlers: Handlers;
  private displayUnits: 'C' | 'F';

  constructor(context: AccessoryContext, displayUnits: 'C' | 'F') {
    this.context = context;
    this.displayUnits = displayUnits;
    const { hap, accessory, name } = context;
    const C = hap.Characteristic;
    this.service = accessory.getService(hap.Service.Thermostat)
      ?? accessory.addService(hap.Service.Thermostat, name);
    this.service.setCharacteristic(C.Name, name);
    this.service.getCharacteristic(C.CurrentTemperature).setProps({ minStep: 0.01 });
    for (const characteristic of [C.TargetTemperature, C.HeatingThresholdTemperature, C.CoolingThresholdTemperature]) {
      this.service.getCharacteristic(characteristic).value = null;
    }
    this.handlers = new Handlers(context);
    this.handlers.bind(this.service.getCharacteristic(C.CurrentTemperature),
      () => temperature(this.property('ambient-temperature')));
    this.handlers.bind(this.service.getCharacteristic(C.CurrentHeatingCoolingState), () => {
      const state = this.value('current-mode');
      if (state === 'standby') {
        return C.CurrentHeatingCoolingState.OFF;
      }
      if (['h1', 'h2', 'h3'].includes(state)) {
        return C.CurrentHeatingCoolingState.HEAT;
      }
      if (['c1', 'c2'].includes(state)) {
        return C.CurrentHeatingCoolingState.COOL;
      }
      throw new CommunicationError('Unknown zone demand');
    });
    this.handlers.bind(this.service.getCharacteristic(C.TargetHeatingCoolingState), () => {
      const state = this.value('target-mode');
      switch (state) {
        case 'off': return C.TargetHeatingCoolingState.OFF;
        case 'heat':
        case 'eheat': return C.TargetHeatingCoolingState.HEAT;
        case 'cool': return C.TargetHeatingCoolingState.COOL;
        case 'auto': return C.TargetHeatingCoolingState.AUTO;
        default: throw new CommunicationError('Unknown target mode');
      }
    }, value => this.execute(async () => {
      const mode = ['off', 'heat', 'cool', 'auto'][numberInput(value)];
      if (!mode) {
        throw new InputError('Unsupported HomeKit thermostat mode');
      }
      await this.write('target-mode', mode);
    }));
    this.handlers.bind(this.service.getCharacteristic(C.TargetTemperature), () => {
      const mode = this.value('target-mode');
      if (mode === 'heat' || mode === 'eheat') {
        return this.setpoint(HEATING);
      }
      if (mode === 'cool') {
        return this.setpoint(COOLING);
      }
      if (mode === 'auto' || mode === 'off') {
        return (this.setpoint(HEATING) + this.setpoint(COOLING)) / 2;
      }
      throw new CommunicationError('Unknown target mode');
    }, value => this.execute(async () => {
      const mode = this.value('target-mode');
      if (mode === 'auto' || mode === 'off') {
        throw new InputError('Single Target Temperature is unavailable in Auto/Off; use thresholds in Auto');
      }
      if (!['heat', 'eheat', 'cool'].includes(mode)) {
        throw new CommunicationError('Unknown target mode');
      }
      await this.writeSetpoint(mode === 'cool' ? COOLING : HEATING, numberInput(value));
    }));
    this.handlers.bind(this.service.getCharacteristic(C.HeatingThresholdTemperature),
      () => this.setpoint(HEATING),
      value => this.execute(() => this.writeSetpoint(HEATING, numberInput(value))));
    this.handlers.bind(this.service.getCharacteristic(C.CoolingThresholdTemperature),
      () => this.setpoint(COOLING),
      value => this.execute(() => this.writeSetpoint(COOLING, numberInput(value))));
    this.handlers.bind(this.service.getCharacteristic(C.TemperatureDisplayUnits),
      () => this.displayUnits === 'C' ? C.TemperatureDisplayUnits.CELSIUS : C.TemperatureDisplayUnits.FAHRENHEIT,
      async value => {
        if (value !== C.TemperatureDisplayUnits.CELSIUS && value !== C.TemperatureDisplayUnits.FAHRENHEIT) {
          throw new InputError('Unsupported display units');
        }
        this.displayUnits = value === C.TemperatureDisplayUnits.CELSIUS ? 'C' : 'F';
      });
  }

  private property(id: string) {
    return this.context.mqtt.property(this.context.deviceId, this.context.nodeId, id);
  }

  private value(id: string): string {
    return this.context.mqtt.value(this.context.deviceId, this.context.nodeId, id);
  }

  private setpoint(id: string): number {
    const property = this.property(id);
    const value = numericValue(property);
    const [minimum, maximum] = bounds(property);
    const celsius = toCelsius(value, property);
    if (celsius < minimum || celsius > maximum) {
      throw new CommunicationError('Setpoint state is outside advertised bounds');
    }
    return celsius;
  }

  private execute(operation: () => Promise<void>): Promise<void> {
    return this.context.mqtt.execute(this.context.deviceId, this.context.nodeId, operation);
  }

  private write(id: string, value: string): Promise<void> {
    return this.context.mqtt.write(this.context.deviceId, this.context.nodeId, id, value);
  }

  private async writeSetpoint(id: string, celsius: number): Promise<void> {
    const property = this.property(id);
    const payload = setpointPayload(celsius, property);
    const quantized = toCelsius(Number(payload), property);
    const heating = id === HEATING ? quantized : this.setpoint(HEATING);
    const cooling = id === COOLING ? quantized : this.setpoint(COOLING);
    if (heating >= cooling) {
      throw new InputError('Heating must remain below cooling; the other setpoint will not be moved');
    }
    await this.write(id, payload);
  }

  update(): void {
    if (this.context.mqtt.ready(this.context.deviceId)) {
      try {
        const C = this.context.hap.Characteristic;
        const [heatMin, heatMax] = bounds(this.property(HEATING));
        const [coolMin, coolMax] = bounds(this.property(COOLING));
        this.service.getCharacteristic(C.HeatingThresholdTemperature)
          .setProps({ minValue: heatMin, maxValue: heatMax, minStep: 0.01 });
        this.service.getCharacteristic(C.CoolingThresholdTemperature)
          .setProps({ minValue: coolMin, maxValue: coolMax, minStep: 0.01 });
        const mode = this.value('target-mode');
        this.service.getCharacteristic(C.TargetTemperature).setProps({
          minValue: mode === 'cool' ? coolMin : mode === 'heat' || mode === 'eheat' ? heatMin : Math.min(heatMin, coolMin),
          maxValue: mode === 'cool' ? coolMax : mode === 'heat' || mode === 'eheat' ? heatMax : Math.max(heatMax, coolMax),
          minStep: 0.01,
        });
      } catch (error) {
        this.context.log.warn('Cannot configure thermostat limits: %s',
          error instanceof Error ? error.message : 'Unexpected metadata error');
      }
    }
    this.handlers.update();
  }
}
