import { readFileSync } from 'node:fs';
import { connect } from 'mqtt';
import type { MqttClient } from 'mqtt';
import type { Logging } from 'homebridge';
import type { PluginConfig } from './config.ts';
import { COMMAND_TIMEOUT_MS } from './settings.ts';

export interface Property {
  value: string | undefined;
  attributes: Map<string, string>;
}

export interface HomieNode {
  attributes: Map<string, string>;
  properties: Map<string, Property>;
}

export interface HomieDevice {
  attributes: Map<string, string>;
  nodes: Map<string, HomieNode>;
}

export class InputError extends Error {}
export class CommunicationError extends Error {}

interface Pending {
  expected: string;
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

export class AuroraMqtt {
  readonly devices = new Map<string, HomieDevice>();
  connected = false;
  private readonly config: PluginConfig;
  private readonly log: Pick<Logging, 'info' | 'warn' | 'error'>;
  private readonly timeout: number;
  private readonly listeners = new Set<() => void>();
  private readonly pending = new Map<string, Pending>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly deadlines = new Map<string, number>();
  private client: MqttClient | undefined;
  private retry: ReturnType<typeof setTimeout> | undefined;
  private stopped = true;
  private generation = 0;

  constructor(config: PluginConfig, log: Pick<Logging, 'info' | 'warn' | 'error'>,
    timeout = COMMAND_TIMEOUT_MS) {
    this.config = config;
    this.log = log;
    this.timeout = timeout;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private changed(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.open();
  }

  private open(): void {
    if (this.stopped) {
      return;
    }
    const ca = this.config.caFile ? readFileSync(this.config.caFile) : undefined;
    const client = connect(this.config.brokerUrl, {
      ...(this.config.username ? { username: this.config.username } : {}),
      ...(this.config.password ? { password: this.config.password } : {}),
      ...(ca ? { ca } : {}),
      rejectUnauthorized: true,
      reconnectPeriod: 0,
      connectTimeout: 10000,
      clean: true,
      resubscribe: false,
      queueQoSZero: false,
    });
    this.client = client;
    client.on('error', () => {
      this.log.error('MQTT connection error; check broker reachability, credentials and TLS configuration.');
    });
    client.on('connect', () => {
      if (this.stopped || this.client !== client) {
        client.end(true);
        return;
      }
      this.devices.clear();
      this.connected = true;
      this.generation++;
      client.subscribe(this.config.devices.map(device => `${this.config.topicRoot}/${device.id}/#`),
        { qos: 1 }, (error, granted) => {
          if (error || !granted || granted.some(subscription => subscription.qos === 128)) {
            this.log.error('MQTT subscription rejected; check topic permissions.');
            client.end(true);
          } else {
            this.log.info('Connected to Aurora MQTT topics.');
          }
        });
      this.changed();
    });
    client.on('message', (topic, payload, packet) => {
      if (this.client === client && this.connected) {
        this.ingest(topic, payload.toString(), packet.retain);
      }
    });
    client.on('close', () => {
      if (this.client !== client) {
        return;
      }
      this.client = undefined;
      this.disconnected();
      // A new clean client discards unacknowledged QoS 1 commands instead of replaying them.
      client.end(true);
      if (!this.stopped) {
        this.log.warn('MQTT disconnected; reconnecting without replaying commands.');
        this.retry = setTimeout(() => {
          try {
            this.open();
          } catch {
            this.log.error('MQTT reconnect initialization failed; check TLS CA file. Restart after correcting it.');
            this.stop();
          }
        }, 2000);
      }
    });
  }

  stop(): void {
    this.stopped = true;
    clearTimeout(this.retry);
    this.retry = undefined;
    const client = this.client;
    this.client = undefined;
    this.disconnected();
    client?.end(true);
    this.listeners.clear();
  }

  private disconnected(): void {
    this.connected = false;
    this.generation++;
    for (const key of this.pending.keys()) {
      this.finish(key, new CommunicationError('MQTT disconnected before confirmation'));
    }
    this.changed();
  }

  ingest(topic: string, payload: string, retained = false): void {
    const prefix = `${this.config.topicRoot}/`;
    if (!topic.startsWith(prefix) || payload.length > 4096) {
      return;
    }
    const [deviceId, nodeId, propertyId, attribute, ...rest] = topic.slice(prefix.length).split('/');
    if (!deviceId || !nodeId || rest.length || attribute === 'set'
      || !this.config.devices.some(device => device.id === deviceId)) {
      return;
    }
    let device = this.devices.get(deviceId);
    if (!device) {
      device = { attributes: new Map(), nodes: new Map() };
      this.devices.set(deviceId, device);
    }
    if (nodeId.startsWith('$') && !propertyId) {
      if (payload || nodeId === '$nodes') {
        device.attributes.set(nodeId, payload);
      } else {
        device.attributes.delete(nodeId);
      }
      if (nodeId === '$state' && payload !== 'ready') {
        for (const key of this.pending.keys()) {
          if (key.startsWith(`${deviceId}/`)) {
            this.finish(key, new CommunicationError('Aurora bridge is not ready'));
          }
        }
      }
    } else if (propertyId && !nodeId.startsWith('$')
      && (/^zone[1-9]\d*$/.test(nodeId) || nodeId === 'humidistat')) {
      let node = device.nodes.get(nodeId);
      if (!node) {
        node = { attributes: new Map(), properties: new Map() };
        device.nodes.set(nodeId, node);
      }
      if (propertyId.startsWith('$') && !attribute) {
        if (payload || propertyId === '$properties') {
          node.attributes.set(propertyId, payload);
        } else {
          node.attributes.delete(propertyId);
        }
      } else if (!propertyId.startsWith('$') && (!attribute || attribute.startsWith('$'))) {
        let property = node.properties.get(propertyId);
        if (!property) {
          property = { value: undefined, attributes: new Map() };
          node.properties.set(propertyId, property);
        }
        if (attribute) {
          if (payload) {
            property.attributes.set(attribute, payload);
          } else {
            property.attributes.delete(attribute);
          }
        } else {
          property.value = payload || undefined;
          const key = `${deviceId}/${nodeId}/${propertyId}`;
          const pending = this.pending.get(key);
          if (pending && !retained && pending.expected === payload) {
            this.finish(key);
          }
        }
      }
    }
    this.changed();
  }

  ready(deviceId: string): boolean {
    return this.connected && this.devices.get(deviceId)?.attributes.get('$homie') === '4.0.0'
      && this.devices.get(deviceId)?.attributes.get('$state') === 'ready';
  }

  assertReady(deviceId: string): void {
    if (!this.ready(deviceId)) {
      throw new CommunicationError('Aurora MQTT device is unavailable or not Homie 4');
    }
  }

  property(deviceId: string, nodeId: string, propertyId: string): Property {
    this.assertReady(deviceId);
    const node = this.devices.get(deviceId)?.nodes.get(nodeId);
    if (!node?.attributes.get('$properties')?.split(',').includes(propertyId)) {
      throw new CommunicationError(`Missing advertised property ${nodeId}/${propertyId}`);
    }
    const property = node.properties.get(propertyId);
    if (!property || !property.attributes.has('$datatype')) {
      throw new CommunicationError(`Missing property metadata ${nodeId}/${propertyId}`);
    }
    return property;
  }

  value(deviceId: string, nodeId: string, propertyId: string): string {
    const property = this.property(deviceId, nodeId, propertyId);
    if (property.value === undefined) {
      throw new CommunicationError(`Missing value ${nodeId}/${propertyId}`);
    }
    const value = property.value;
    const type = property.attributes.get('$datatype');
    if (propertyId.endsWith('mode') && type !== 'enum') {
      throw new CommunicationError(`Invalid enum metadata ${nodeId}/${propertyId}`);
    }
    if (type === 'enum' && !property.attributes.get('$format')?.split(',').includes(value)) {
      throw new CommunicationError(`Invalid enum state ${nodeId}/${propertyId}`);
    }
    return value;
  }

  execute(deviceId: string, nodeId: string, operation: () => Promise<void>): Promise<void> {
    const key = `${deviceId}/${nodeId}`;
    const generation = this.generation;
    const deadline = Date.now() + this.timeout;
    const run = async (): Promise<void> => {
      if (this.generation !== generation) {
        throw new CommunicationError('Connection changed while command was queued');
      }
      if (Date.now() >= deadline) {
        throw new CommunicationError('Command expired while queued');
      }
      this.assertReady(deviceId);
      this.deadlines.set(key, deadline);
      try {
        await operation();
      } finally {
        this.deadlines.delete(key);
      }
    };
    const previous = this.queues.get(key) ?? Promise.resolve();
    const result = previous.then(run, run);
    this.queues.set(key, result);
    void result.then(() => {
      if (this.queues.get(key) === result) {
        this.queues.delete(key);
      }
    }, () => {
      if (this.queues.get(key) === result) {
        this.queues.delete(key);
      }
    });
    return result;
  }

  async write(deviceId: string, nodeId: string, propertyId: string, payload: string): Promise<void> {
    const property = this.property(deviceId, nodeId, propertyId);
    if (property.attributes.get('$settable') !== 'true') {
      throw new InputError(`Property ${nodeId}/${propertyId} is read-only`);
    }
    const type = property.attributes.get('$datatype');
    if (type === 'enum') {
      if (!property.attributes.get('$format')?.split(',').includes(payload)) {
        throw new InputError(`Unsupported command for ${nodeId}/${propertyId}`);
      }
    } else if (type === 'integer' || type === 'float') {
      const [minimum, maximum] = numericRange(property);
      const number = Number(payload);
      if (!/^-?\d+(?:\.\d+)?$/.test(payload) || !Number.isFinite(number)
        || (type === 'integer' && !Number.isInteger(number)) || number < minimum || number > maximum) {
        throw new InputError(`Invalid command for ${nodeId}/${propertyId}`);
      }
    } else {
      throw new InputError(`Unsupported writable datatype for ${nodeId}/${propertyId}`);
    }
    if (this.value(deviceId, nodeId, propertyId) === payload) {
      return;
    }
    const client = this.client;
    if (!client?.connected) {
      throw new CommunicationError('MQTT is disconnected');
    }
    const key = `${deviceId}/${nodeId}/${propertyId}`;
    if (this.pending.has(key)) {
      throw new CommunicationError('A command is already pending');
    }
    const remaining = (this.deadlines.get(`${deviceId}/${nodeId}`) ?? (Date.now() + this.timeout)) - Date.now();
    if (remaining <= 0) {
      throw new CommunicationError('Command expired before publishing');
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.finish(key, new CommunicationError(`No Aurora confirmation for ${nodeId}/${propertyId}`));
      }, remaining);
      this.pending.set(key, { expected: payload, resolve, reject, timer });
      client.publish(`${this.config.topicRoot}/${key}/set`, payload,
        { qos: 1, retain: false }, error => {
          if (error && this.client === client) {
            this.finish(key, new CommunicationError(`MQTT publish failed for ${nodeId}/${propertyId}`));
          }
        });
    });
  }

  private finish(key: string, error?: Error): void {
    const pending = this.pending.get(key);
    if (!pending) {
      return;
    }
    clearTimeout(pending.timer);
    this.pending.delete(key);
    if (error) {
      pending.reject(error);
    } else {
      pending.resolve();
    }
  }
}

export function numericRange(property: Property): [number, number] {
  const parts = property.attributes.get('$format')?.split(':');
  if (!parts || parts.length !== 2 || parts.some(part => !part.trim())) {
    throw new CommunicationError('Missing numeric property bounds');
  }
  const [minimum, maximum] = parts.map(Number);
  if (minimum === undefined || maximum === undefined
    || !Number.isFinite(minimum) || !Number.isFinite(maximum) || minimum > maximum) {
    throw new CommunicationError('Invalid numeric property bounds');
  }
  return [minimum, maximum];
}
