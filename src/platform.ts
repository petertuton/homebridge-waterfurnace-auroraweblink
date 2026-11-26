import type { API, DynamicPlatformPlugin, Logging, PlatformAccessory, PlatformConfig } from 'homebridge';
import { parseConfig } from './config.ts';
import type { DeviceConfig, PluginConfig } from './config.ts';
import type { AccessoryContext } from './accessory.ts';
import { AuroraMqtt } from './mqtt.ts';
import { ZoneThermostat, THERMOSTAT_PROPERTIES } from './thermostat.ts';
import { ZoneFan } from './fan.ts';
import { SystemHumidity } from './humidity.ts';
import { PLUGIN_NAME, PLATFORM_NAME } from './settings.ts';

type Role = 'thermostat' | 'fan' | 'humidity';

interface Identity {
  deviceId: string;
  nodeId: string;
  role: Role;
}

interface Controller {
  update(): void;
}

type PlatformAPI = Pick<API, 'hap' | 'platformAccessory'
  | 'registerPlatformAccessories' | 'updatePlatformAccessories' | 'unregisterPlatformAccessories'> & {
    on(event: 'didFinishLaunching', listener: () => void): unknown;
    on(event: 'shutdown', listener: () => void): unknown;
  };

function identity(accessory: PlatformAccessory): Identity | undefined {
  const { deviceId, nodeId, role } = accessory.context;
  if (typeof deviceId !== 'string' || typeof nodeId !== 'string'
    || (role !== 'thermostat' && role !== 'fan' && role !== 'humidity')) {
    return undefined;
  }
  return { deviceId, nodeId, role };
}

export class AuroraPlatform implements DynamicPlatformPlugin {
  private readonly log: Logging;
  private readonly api: PlatformAPI;
  private readonly accessories = new Map<string, PlatformAccessory>();
  private readonly controllers = new Map<string, Controller>();
  private readonly config: PluginConfig | undefined;
  readonly mqtt: AuroraMqtt | undefined;

  constructor(log: Logging, config: PlatformConfig, api: PlatformAPI) {
    this.log = log;
    this.api = api;
    try {
      this.config = parseConfig(config);
      this.mqtt = new AuroraMqtt(this.config, log);
    } catch (error) {
      log.error('Plugin not started: %s', error instanceof Error ? error.message : 'Invalid configuration');
    }
    api.on('didFinishLaunching', () => {
      if (!this.config || !this.mqtt) {
        return;
      }
      this.removeExplicitlyDisabled();
      this.mqtt.onChange(() => this.refresh());
      try {
        this.mqtt.start();
      } catch {
        log.error('MQTT initialization failed; check broker configuration and TLS CA file.');
        this.mqtt.stop();
      }
    });
    api.on('shutdown', () => this.mqtt?.stop());
  }

  configureAccessory(accessory: PlatformAccessory): void {
    this.accessories.set(accessory.UUID, accessory);
    const id = identity(accessory);
    const device = this.config?.devices.find(device => device.id === id?.deviceId);
    if (id && device) {
      this.attach(accessory, id, this.name(device, id.nodeId, id.role));
    }
  }

  private name(device: DeviceConfig, nodeId: string, role: Role): string {
    const homie = this.mqtt?.devices.get(device.id);
    const deviceName = device.name ?? homie?.attributes.get('$name') ?? 'WaterFurnace';
    if (role === 'humidity') {
      return device.humidityName ?? `${deviceName} Humidity`;
    }
    const zoneName = device.zones.find(zone => zone.id === nodeId)?.name
      ?? homie?.nodes.get(nodeId)?.attributes.get('$name') ?? nodeId;
    return role === 'fan' ? `${zoneName} Fan` : zoneName;
  }

  private attach(accessory: PlatformAccessory, id: Identity, name: string): void {
    if (!this.mqtt || !this.config) {
      return;
    }
    accessory.updateDisplayName(name);
    const context: AccessoryContext = {
      hap: this.api.hap, mqtt: this.mqtt, log: this.log, accessory, name,
      deviceId: id.deviceId, nodeId: id.nodeId,
    };
    const info = accessory.getService(this.api.hap.Service.AccessoryInformation);
    info?.setCharacteristic(this.api.hap.Characteristic.Manufacturer, 'WaterFurnace')
      .setCharacteristic(this.api.hap.Characteristic.Model, `Aurora ${id.role}`)
      .setCharacteristic(this.api.hap.Characteristic.SerialNumber, `${id.deviceId}-${id.nodeId}-${id.role}`)
      .setCharacteristic(this.api.hap.Characteristic.Name, name);
    const controller = id.role === 'thermostat' ? new ZoneThermostat(context, this.config.displayUnits)
      : id.role === 'fan' ? new ZoneFan(context) : new SystemHumidity(context);
    this.controllers.set(accessory.UUID, controller);
    controller.update();
  }

  private ensure(device: DeviceConfig, nodeId: string, role: Role): void {
    const uuid = this.api.hap.uuid.generate(`${PLUGIN_NAME}:${device.id}:${nodeId}:${role}`);
    const name = this.name(device, nodeId, role);
    let accessory = this.accessories.get(uuid);
    if (!accessory) {
      accessory = new this.api.platformAccessory(name, uuid);
      accessory.context = { deviceId: device.id, nodeId, role };
      this.accessories.set(uuid, accessory);
      this.attach(accessory, { deviceId: device.id, nodeId, role }, name);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      this.log.info('Registered %s.', name);
    } else if (accessory.displayName !== name || !this.controllers.has(uuid)) {
      this.attach(accessory, { deviceId: device.id, nodeId, role }, name);
      this.api.updatePlatformAccessories([accessory]);
    }
  }

  private hasProperties(deviceId: string, nodeId: string, properties: string[]): boolean {
    const node = this.mqtt?.devices.get(deviceId)?.nodes.get(nodeId);
    const advertised = node?.attributes.get('$properties')?.split(',');
    return !!node && properties.every(id => {
      const property = node.properties.get(id);
      if (!advertised?.includes(id) || !property?.attributes.has('$datatype') || property.value === undefined) {
        return false;
      }
      if (id.includes('temperature')) {
        const unit = property.attributes.get('$unit');
        if (unit !== '\u00b0C' && unit !== '\u00b0F') {
          return false;
        }
        if (id.includes('target') && !property.attributes.has('$format')) {
          return false;
        }
      }
      if (id.endsWith('mode') && !property.attributes.has('$format')) {
        return false;
      }
      return true;
    });
  }

  private refresh(): void {
    if (!this.config || !this.mqtt) {
      return;
    }
    try {
      for (const device of this.config.devices) {
        if (!this.mqtt.ready(device.id)) {
          continue;
        }
        const homie = this.mqtt.devices.get(device.id);
        const nodes = homie?.attributes.get('$nodes')?.split(',').filter(Boolean);
        if (!nodes) {
          continue;
        }
        const zones = nodes.filter(node => /^zone[1-9]\d*$/.test(node));
        for (const nodeId of zones) {
          if (device.zones.find(zone => zone.id === nodeId)?.enabled === false) {
            continue;
          }
          if (this.hasProperties(device.id, nodeId, THERMOSTAT_PROPERTIES)) {
            this.ensure(device, nodeId, 'thermostat');
          }
          if (device.fans && this.hasProperties(device.id, nodeId, ['target-fan-mode'])) {
            this.ensure(device, nodeId, 'fan');
          }
        }
        if (device.humidity && nodes.includes('humidistat')
          && this.hasProperties(device.id, 'humidistat', ['relative-humidity'])) {
          this.ensure(device, 'humidistat', 'humidity');
        }
        const complete = nodes.filter(node => /^zone[1-9]\d*$/.test(node) || node === 'humidistat')
          .every(node => {
            const attributes = homie?.nodes.get(node)?.attributes;
            return attributes?.has('$properties') && attributes.has('$type') && attributes.has('$name');
          });
        if (complete) {
          for (const accessory of this.accessories.values()) {
            const id = identity(accessory);
            if (id?.deviceId === device.id && !nodes.includes(id.nodeId)) {
              this.remove(accessory);
            }
          }
        }
      }
      for (const controller of this.controllers.values()) {
        controller.update();
      }
    } catch (error) {
      this.log.error('Accessory update failed: %s', error instanceof Error ? error.message : 'Unexpected error');
    }
  }

  private removeExplicitlyDisabled(): void {
    for (const accessory of this.accessories.values()) {
      const id = identity(accessory);
      const device = this.config?.devices.find(device => device.id === id?.deviceId);
      if (id && (!device || (id.role === 'fan' && !device.fans)
        || (id.role === 'humidity' && !device.humidity)
        || device.zones.find(zone => zone.id === id.nodeId)?.enabled === false)) {
        this.remove(accessory);
      }
    }
  }

  private remove(accessory: PlatformAccessory): void {
    this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
    this.accessories.delete(accessory.UUID);
    this.controllers.delete(accessory.UUID);
    this.log.info('Removed %s.', accessory.displayName);
  }
}
