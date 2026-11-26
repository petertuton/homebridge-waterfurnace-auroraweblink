export interface ZoneConfig {
  id: string;
  name?: string;
  enabled: boolean;
}

export interface DeviceConfig {
  id: string;
  name?: string;
  zones: ZoneConfig[];
  fans: boolean;
  humidity: boolean;
  humidityName?: string;
}

export interface PluginConfig {
  brokerUrl: string;
  username?: string;
  password?: string;
  caFile?: string;
  topicRoot: string;
  displayUnits: 'C' | 'F';
  devices: DeviceConfig[];
}

function object(value: unknown, field: string): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${field} must be an object`);
  }
  return value as Record<string, unknown>;
}

function text(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw new Error(`${field} must be a nonempty string`);
  }
  return value;
}

function optionalText(source: Record<string, unknown>, field: string): string | undefined {
  return source[field] === undefined ? undefined : text(source[field], field);
}

function flag(value: unknown, field: string, fallback: boolean): boolean {
  if (value === undefined) {
    return fallback;
  }
  if (typeof value !== 'boolean') {
    throw new Error(`${field} must be a boolean`);
  }
  return value;
}

function unique(ids: string[], field: string): void {
  if (new Set(ids).size !== ids.length) {
    throw new Error(`${field} must have unique IDs`);
  }
}

export function parseConfig(value: unknown): PluginConfig {
  const source = object(value, 'Configuration');
  const brokerUrl = text(source.brokerUrl, 'brokerUrl');
  let url: URL;
  try {
    url = new URL(brokerUrl);
  } catch {
    throw new Error('brokerUrl must be a valid MQTT URL');
  }
  if (!['mqtt:', 'mqtts:'].includes(url.protocol) || !url.hostname
    || url.username || url.password || url.search || url.hash || (url.pathname && url.pathname !== '/')) {
    throw new Error('brokerUrl must use mqtt:// or mqtts:// without embedded credentials or a path');
  }
  const topicRoot = source.topicRoot === undefined ? 'homie' : text(source.topicRoot, 'topicRoot');
  if (!/^[a-z0-9]+(?:[a-z0-9/-]*[a-z0-9])?$/.test(topicRoot) || topicRoot.includes('//')) {
    throw new Error('topicRoot must contain literal nonempty lowercase topic levels');
  }
  const displayUnits = source.displayUnits ?? 'C';
  if (displayUnits !== 'C' && displayUnits !== 'F') {
    throw new Error('displayUnits must be C or F');
  }
  if (!Array.isArray(source.devices) || !source.devices.length) {
    throw new Error('devices must contain at least one Aurora device ID');
  }
  const devices = source.devices.map((entry): DeviceConfig => {
    const device = object(entry, 'Device');
    const id = text(device.id, 'Device ID');
    if (!/^aurora-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) {
      throw new Error('Device IDs must be literal aurora- identifiers');
    }
    const entries = device.zones ?? [];
    if (!Array.isArray(entries)) {
      throw new Error('zones must be an array');
    }
    const zones = entries.map((entry): ZoneConfig => {
      const zone = object(entry, 'Zone');
      const id = text(zone.id, 'Zone ID');
      if (!/^zone[1-9]\d*$/.test(id)) {
        throw new Error('Zone IDs must use zone followed by a positive number');
      }
      const name = optionalText(zone, 'name');
      return { id, enabled: flag(zone.enabled, 'Zone enabled', true), ...(name ? { name } : {}) };
    });
    unique(zones.map(zone => zone.id), 'zones');
    const name = optionalText(device, 'name');
    const humidityName = optionalText(device, 'humidityName');
    return {
      id, zones,
      fans: flag(device.fans, 'fans', true),
      humidity: flag(device.humidity, 'humidity', true),
      ...(name ? { name } : {}),
      ...(humidityName ? { humidityName } : {}),
    };
  });
  unique(devices.map(device => device.id), 'devices');
  const username = optionalText(source, 'username');
  const password = optionalText(source, 'password');
  const caFile = optionalText(source, 'caFile');
  if (caFile && url.protocol !== 'mqtts:') {
    throw new Error('caFile requires mqtts://');
  }
  return {
    brokerUrl, topicRoot, displayUnits, devices,
    ...(username ? { username } : {}),
    ...(password ? { password } : {}),
    ...(caFile ? { caFile } : {}),
  };
}
