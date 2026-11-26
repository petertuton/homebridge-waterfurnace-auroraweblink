import assert from 'node:assert/strict';
import test from 'node:test';
import { AuroraPlatform } from '../src/platform.ts';
import { parseConfig } from '../src/config.ts';
import { baseConfig, DEVICE, ROOT, TestAPI, system, waitFor } from './helpers.ts';

test('Platform discovers four named thermostats, four fan accessories and one system humidity sensor', async t => {
  const s = await system(t);
  const platform = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...s.config }, s.api);
  t.after(() => platform.mqtt?.stop());
  s.api.emit('didFinishLaunching');
  await waitFor(() => s.api.registered.length === 9);
  assert.deepEqual(s.api.registered.filter(accessory => accessory.context.role === 'thermostat')
    .map(accessory => accessory.displayName), ['Master Bedroom', 'Zone 2', 'Zone 3', 'Zone 4']);
  assert.equal(s.commands.length, 0);
  platform.mqtt?.stop();
  const renamedConfig = { ...s.config, devices: [{
    ...s.config.devices[0]!, zones: [{ id: 'zone1', enabled: true, name: 'Bedroom Renamed' }],
  }] };
  const api = new TestAPI();
  const restored = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...renamedConfig }, api);
  t.after(() => restored.mqtt?.stop());
  const uuids = s.api.registered.map(accessory => accessory.UUID);
  for (const accessory of s.api.registered) {
    restored.configureAccessory(accessory);
  }
  const thermostat = s.api.registered.find(accessory => accessory.context.role === 'thermostat' && accessory.context.nodeId === 'zone1')!;
  assert.equal(thermostat.displayName, 'Bedroom Renamed');
  await assert.rejects(thermostat.getService(api.hap.Service.Thermostat)!
    .getCharacteristic(api.hap.Characteristic.CurrentTemperature).handleGetRequest(), error => error === -70402);
  api.emit('didFinishLaunching');
  await waitFor(() => restored.mqtt?.ready(DEVICE) === true);
  await waitFor(() => api.updated.length >= 1);
  assert.equal(api.registered.length, 0);
  assert.deepEqual(s.api.registered.map(accessory => accessory.UUID), uuids);
});

test('Missing unit metadata delays thermostat registration; disabled fans and absent humidity are not fabricated', async t => {
  const s = await system(t);
  await s.publisher.publishAsync(`${ROOT}/zone1/ambient-temperature/$unit`, '', { retain: true, qos: 1 });
  await s.publisher.publishAsync(`${ROOT}/$nodes`, 'zone1', { retain: true, qos: 1 });
  const config = { ...s.config, devices: [{ id: DEVICE, fans: false, humidity: true, zones: [] }] };
  const platform = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...config }, s.api);
  t.after(() => platform.mqtt?.stop());
  s.api.emit('didFinishLaunching');
  await waitFor(() => platform.mqtt?.ready(DEVICE) === true);
  assert.equal(s.api.registered.length, 0);
  await s.publisher.publishAsync(`${ROOT}/zone1/ambient-temperature/$unit`, '\u00b0F', { retain: true, qos: 1 });
  await waitFor(() => s.api.registered.length === 1);
  assert.equal(s.api.registered[0]?.context.role, 'thermostat');
  assert.equal(s.commands.length, 0);
});

test('Offline or incomplete discovery does not remove caches; complete authoritative node lists do', async t => {
  const s = await system(t);
  const platform = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...s.config }, s.api);
  t.after(() => platform.mqtt?.stop());
  s.api.emit('didFinishLaunching');
  await waitFor(() => s.api.registered.length === 9);
  await s.publisher.publishAsync(`${ROOT}/$state`, 'lost', { retain: true, qos: 1 });
  await waitFor(() => platform.mqtt?.ready(DEVICE) === false);
  await s.publisher.publishAsync(`${ROOT}/$nodes`, 'zone1,zone5,humidistat', { retain: true, qos: 1 });
  assert.equal(s.api.removed.length, 0);
  await s.publisher.publishAsync(`${ROOT}/$state`, 'ready', { retain: true, qos: 1 });
  await waitFor(() => platform.mqtt?.ready(DEVICE) === true);
  assert.equal(s.api.removed.length, 0);
  await s.publisher.publishAsync(`${ROOT}/$nodes`, 'zone1,humidistat', { retain: true, qos: 1 });
  await waitFor(() => s.api.removed.length === 6);
  assert.ok(s.api.removed.every(accessory => ['zone2', 'zone3', 'zone4'].includes(accessory.context.nodeId)));
});

test('Explicit configuration removals reconcile cached accessories without waiting for the broker', async t => {
  const s = await system(t);
  const original = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...s.config }, s.api);
  t.after(() => original.mqtt?.stop());
  s.api.emit('didFinishLaunching');
  await waitFor(() => s.api.registered.length === 9);
  original.mqtt?.stop();
  const api = new TestAPI();
  const config = { ...s.config, devices: [{
    id: DEVICE, fans: false, humidity: false, zones: [{ id: 'zone1', enabled: false }],
  }] };
  const modified = new AuroraPlatform(s.log, { platform: 'WaterFurnaceAuroraWebLink', ...config }, api);
  t.after(() => modified.mqtt?.stop());
  s.api.registered.forEach(accessory => modified.configureAccessory(accessory));
  api.emit('didFinishLaunching');
  assert.equal(api.removed.length, 6);
  await waitFor(() => modified.mqtt?.ready(DEVICE) === true);
});

test('Configuration accepts naming and units but rejects wildcard scope, duplicates, credentials in URL and wrong types', () => {
  assert.equal(parseConfig(baseConfig).displayUnits, 'C');
  assert.equal(parseConfig({ ...baseConfig, displayUnits: 'F' }).displayUnits, 'F');
  for (const config of [
    { ...baseConfig, devices: [] },
    { ...baseConfig, topicRoot: 'homie/#' },
    { ...baseConfig, topicRoot: 'homie//nested' },
    { ...baseConfig, devices: [{ id: 'aurora-+' }] },
    { ...baseConfig, devices: [{ id: DEVICE }, { id: DEVICE }] },
    { ...baseConfig, devices: [{ id: DEVICE, zones: [{ id: 'zone1' }, { id: 'zone1' }] }] },
    { ...baseConfig, brokerUrl: 'mqtt://user:example-password@localhost' },
    { ...baseConfig, devices: [{ id: DEVICE, fans: 'false' }] },
    { ...baseConfig, displayUnits: 'Kelvin' },
    { ...baseConfig, caFile: 'ca.pem' },
  ]) {
    assert.throws(() => parseConfig(config));
  }
});
