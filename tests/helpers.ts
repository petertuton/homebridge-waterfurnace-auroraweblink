import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { format } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { Aedes } from 'aedes';
import type { Client } from 'aedes';
import { connectAsync } from 'mqtt';
import type { TestContext } from 'node:test';
import type { Logging, PlatformAccessory } from 'homebridge';
import { HomebridgeAPI } from '../node_modules/homebridge/dist/api.js';
import { parseConfig } from '../src/config.ts';
import { AuroraMqtt } from '../src/mqtt.ts';
import type { AccessoryContext } from '../src/accessory.ts';

export const DEVICE = 'aurora-test';
export const ROOT = `homie/${DEVICE}`;
export const baseConfig = {
  brokerUrl: 'mqtt://127.0.0.1:1883',
  devices: [{ id: DEVICE, zones: [{ id: 'zone1', name: 'Master Bedroom' }] }],
};

export function logger() {
  const messages: string[] = [];
  const output = (message: string, ...parameters: unknown[]) => {
    messages.push(format(message, ...parameters));
  };
  const log: Logging = Object.assign(output, {
    prefix: 'Test', info: output, success: output, warn: output, error: output, debug: output,
    log: (_level: unknown, message: string, ...parameters: unknown[]) => output(message, ...parameters),
  });
  return { log, messages };
}

export class TestAPI extends HomebridgeAPI {
  readonly registered: PlatformAccessory[] = [];
  readonly removed: PlatformAccessory[] = [];
  readonly updated: PlatformAccessory[] = [];

  override registerPlatformAccessories(_plugin: string, _platform: string, accessories: PlatformAccessory[]): void {
    this.registered.push(...accessories);
  }

  override unregisterPlatformAccessories(_plugin: string, _platform: string, accessories: PlatformAccessory[]): void {
    this.removed.push(...accessories);
  }

  override updatePlatformAccessories(accessories: PlatformAccessory[]): void {
    this.updated.push(...accessories);
  }
}

export async function waitFor(predicate: () => boolean, timeout = 5000): Promise<void> {
  const deadline = Date.now() + timeout;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, 'Timed out waiting for test state');
    await delay(10);
  }
}

export function fixture(zones = 4, unit = '\u00b0F'): [string, string][] {
  const messages: [string, string][] = [
    [`${ROOT}/$homie`, '4.0.0'],
    [`${ROOT}/$name`, 'WaterFurnace Test'],
    [`${ROOT}/$nodes`, [...Array.from({ length: zones }, (_, i) => `zone${i + 1}`), 'humidistat'].join(',')],
  ];
  const property = (node: string, id: string, value: string, attributes: Record<string, string>) => {
    messages.push([`${ROOT}/${node}/${id}`, value]);
    for (const [attribute, content] of Object.entries(attributes)) {
      messages.push([`${ROOT}/${node}/${id}/${attribute}`, content]);
    }
  };
  for (let i = 1; i <= zones; i++) {
    const node = `zone${i}`;
    messages.push(
      [`${ROOT}/${node}/$name`, `Zone ${i}`],
      [`${ROOT}/${node}/$type`, 'IntelliZone 2 Zone'],
      [`${ROOT}/${node}/$properties`,
        'current-mode,target-mode,target-fan-mode,current-fan-mode,ambient-temperature,heating-target-temperature,cooling-target-temperature'],
    );
    property(node, 'current-mode', 'h3', { $datatype: 'enum', $format: 'standby,h1,h2,h3,c1,c2' });
    property(node, 'target-mode', 'auto', { $datatype: 'enum', $format: 'off,auto,cool,heat,eheat', $settable: 'true' });
    property(node, 'target-fan-mode', 'auto', { $datatype: 'enum', $format: 'auto,continuous,intermittent', $settable: 'true' });
    property(node, 'current-fan-mode', 'true', { $datatype: 'boolean' });
    property(node, 'ambient-temperature', unit === '\u00b0F' ? '67.5' : '19.7', { $datatype: 'float', $unit: unit });
    property(node, 'heating-target-temperature', unit === '\u00b0F' ? '70' : '21', {
      $datatype: unit === '\u00b0F' ? 'integer' : 'float', $unit: unit,
      $format: unit === '\u00b0F' ? '40:90' : '5:32', $settable: 'true',
    });
    property(node, 'cooling-target-temperature', unit === '\u00b0F' ? '74' : '24', {
      $datatype: unit === '\u00b0F' ? 'integer' : 'float', $unit: unit,
      $format: unit === '\u00b0F' ? '54:99' : '12:37', $settable: 'true',
    });
  }
  messages.push(
    [`${ROOT}/humidistat/$name`, 'Humidistat'],
    [`${ROOT}/humidistat/$type`, 'Humidistat'],
    [`${ROOT}/humidistat/$properties`, 'relative-humidity'],
  );
  property('humidistat', 'relative-humidity', '45', { $datatype: 'integer', $unit: '%', $format: '0:100' });
  messages.push([`${ROOT}/$state`, 'ready']);
  return messages;
}

export async function system(t: TestContext, timeout = 1000) {
  const broker = await Aedes.createBroker();
  const clients = new Set<Client>();
  broker.on('client', client => clients.add(client));
  broker.on('clientDisconnect', client => clients.delete(client));
  const server = createServer(broker.handle);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const config = parseConfig({ ...baseConfig, brokerUrl: `mqtt://127.0.0.1:${address.port}` });
  const { log, messages } = logger();
  const mqtt = new AuroraMqtt(config, log, timeout);
  const publisher = await connectAsync(config.brokerUrl, { reconnectPeriod: 0 });
  t.after(async () => {
    mqtt.stop();
    await publisher.endAsync(true);
    await new Promise<void>(resolve => broker.close(resolve));
    await new Promise<void>(resolve => server.close(() => resolve()));
  });
  const commands: { topic: string; payload: string; retain: boolean; qos: number }[] = [];
  let echo = true;
  broker.on('publish', packet => {
    if (packet.topic.endsWith('/set')) {
      commands.push({ topic: packet.topic, payload: packet.payload.toString(), retain: packet.retain, qos: packet.qos });
      if (echo) {
        broker.publish({
          cmd: 'publish', topic: packet.topic.slice(0, -4), payload: packet.payload,
          qos: 1, retain: true, dup: false,
        }, error => {
          assert.ifError(error);
        });
      }
    }
  });
  mqtt.start();
  await waitFor(() => mqtt.connected);
  for (const [topic, value] of fixture()) {
    await publisher.publishAsync(topic, value, { retain: true, qos: 1 });
  }
  await waitFor(() => mqtt.ready(DEVICE)
    && mqtt.devices.get(DEVICE)?.nodes.get('zone4')?.properties.get('cooling-target-temperature')?.attributes.has('$format') === true);
  const api = new TestAPI();
  function context(role: string, nodeId = 'zone1'): AccessoryContext {
    return {
      hap: api.hap, mqtt, log, deviceId: DEVICE, nodeId, name: 'Master Bedroom',
      accessory: new api.platformAccessory('Master Bedroom', api.hap.uuid.generate(`${role}:${nodeId}`)),
    };
  }
  return {
    broker, server, config, mqtt, publisher, commands, log, messages, api, context, clients,
    setEcho: (value: boolean) => { echo = value; },
    publish: async (node: string, id: string, value: string) => {
      await publisher.publishAsync(`${ROOT}/${node}/${id}`, value, { qos: 1, retain: true });
      await waitFor(() => mqtt.devices.get(DEVICE)?.nodes.get(node)?.properties.get(id)?.value === value);
    },
  };
}
