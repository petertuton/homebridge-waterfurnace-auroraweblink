import assert from 'node:assert/strict';
import test from 'node:test';
import { ZoneThermostat } from '../src/thermostat.ts';
import { ZoneFan } from '../src/fan.ts';
import { SystemHumidity } from '../src/humidity.ts';
import { numericValue, setpointPayload, temperature } from '../src/temperature.ts';
import { InputError, CommunicationError } from '../src/mqtt.ts';
import type { Property } from '../src/mqtt.ts';
import { DEVICE, system } from './helpers.ts';

test('Thermostat contains all required characteristics and truthful optional characteristics', async t => {
  const s = await system(t);
  const thermostat = new ZoneThermostat(s.context('thermostat'), 'C');
  thermostat.update();
  const C = s.api.hap.Characteristic;
  for (const characteristic of [
    C.CurrentHeatingCoolingState, C.TargetHeatingCoolingState, C.CurrentTemperature,
    C.TargetTemperature, C.TemperatureDisplayUnits, C.Name,
    C.HeatingThresholdTemperature, C.CoolingThresholdTemperature,
  ]) {
    assert.ok(thermostat.service.testCharacteristic(characteristic));
  }
  assert.equal(thermostat.service.testCharacteristic(C.CurrentRelativeHumidity), false);
  assert.equal(thermostat.service.testCharacteristic(C.TargetRelativeHumidity), false);
  assert.equal(await thermostat.service.getCharacteristic(C.CurrentHeatingCoolingState).handleGetRequest(), 1);
  assert.ok(Math.abs(Number(await thermostat.service.getCharacteristic(C.CurrentTemperature).handleGetRequest()) - 19.72) < 0.02);
  assert.ok(Math.abs(Number(await thermostat.service.getCharacteristic(C.TargetTemperature).handleGetRequest()) - 22.22) < 0.02);
  assert.equal(await thermostat.service.getCharacteristic(C.TemperatureDisplayUnits).handleGetRequest(), 0);
  await thermostat.service.getCharacteristic(C.TemperatureDisplayUnits).handleSetRequest(1);
  assert.equal(await thermostat.service.getCharacteristic(C.TemperatureDisplayUnits).handleGetRequest(), 1);
  assert.equal(s.commands.length, 0);
  assert.ok(thermostat.service.getCharacteristic(C.TargetTemperature).props.perms.some(permission => permission === 'pw'));
  assert.equal(thermostat.service.getCharacteristic(C.CurrentTemperature).props.perms.some(permission => permission === 'pw'), false);
});

test('Heat/Cool target writes use the correct integer Fahrenheit setpoint; Auto/Off reject without commands', async t => {
  const s = await system(t);
  const thermostat = new ZoneThermostat(s.context('thermostat'), 'F');
  const C = s.api.hap.Characteristic;
  const target = thermostat.service.getCharacteristic(C.TargetTemperature);
  thermostat.update();
  await assert.rejects(target.handleSetRequest(22), error => error === -70410);
  assert.equal(s.commands.length, 0);
  await s.publish('zone1', 'target-mode', 'heat');
  thermostat.update();
  await target.handleSetRequest(22);
  assert.equal(s.commands.at(-1)?.topic, `homie/${DEVICE}/zone1/heating-target-temperature/set`);
  assert.equal(s.commands.at(-1)?.payload, '72');
  await s.publish('zone1', 'target-mode', 'cool');
  thermostat.update();
  await target.handleSetRequest(25);
  assert.equal(s.commands.at(-1)?.payload, '77');
  assert.ok(s.commands.at(-1)?.topic.endsWith('/cooling-target-temperature/set'));
  await s.publish('zone1', 'target-mode', 'off');
  thermostat.update();
  const count = s.commands.length;
  await assert.rejects(target.handleSetRequest(23), error => error === -70410);
  assert.equal(s.commands.length, count);
  assert.ok(s.commands.every(command => !command.retain && command.qos === 1));
});

test('Threshold writes reject crossing after quantization, and serialized writes revalidate confirmed state', async t => {
  const s = await system(t);
  const thermostat = new ZoneThermostat(s.context('thermostat'), 'C');
  thermostat.update();
  const C = s.api.hap.Characteristic;
  const heating = thermostat.service.getCharacteristic(C.HeatingThresholdTemperature);
  const cooling = thermostat.service.getCharacteristic(C.CoolingThresholdTemperature);
  await assert.rejects(heating.handleSetRequest(23.2), error => error === -70410);
  assert.equal(s.commands.length, 0);
  const results = await Promise.allSettled([
    heating.handleSetRequest(22),
    cooling.handleSetRequest(22),
  ]);
  assert.equal(results[0]?.status, 'fulfilled');
  assert.equal(results[1]?.status, 'rejected');
  assert.equal(s.commands.length, 1);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'auto');
});

test('Zone demand modes and external emergency heat map correctly; invalid modes are errors', async t => {
  const s = await system(t);
  const thermostat = new ZoneThermostat(s.context('thermostat'), 'C');
  const C = s.api.hap.Characteristic;
  for (const [mode, expected] of [['standby', 0], ['h1', 1], ['h2', 1], ['h3', 1], ['c1', 2], ['c2', 2]] as const) {
    await s.publish('zone1', 'current-mode', mode);
    assert.equal(await thermostat.service.getCharacteristic(C.CurrentHeatingCoolingState).handleGetRequest(), expected);
  }
  await s.publish('zone1', 'target-mode', 'eheat');
  thermostat.update();
  assert.equal(await thermostat.service.getCharacteristic(C.TargetHeatingCoolingState).handleGetRequest(), 1);
  await thermostat.service.getCharacteristic(C.TargetTemperature).handleSetRequest(22);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'eheat');
  await s.publish('zone1', 'target-mode', 'unknown');
  await assert.rejects(thermostat.service.getCharacteristic(C.TargetHeatingCoolingState).handleGetRequest(), error => error === -70402);
});

test('Fan requests, intermittent switch, and humidity do not pretend to expose blower/damper or zone humidity', async t => {
  const s = await system(t);
  const fan = new ZoneFan(s.context('fan'));
  const C = s.api.hap.Characteristic;
  const on = fan.service.getCharacteristic(C.On);
  const intermittent = fan.intermittent.getCharacteristic(C.On);
  await on.handleSetRequest(true);
  assert.equal(s.commands.at(-1)?.payload, 'continuous');
  await intermittent.handleSetRequest(false);
  assert.equal(s.commands.length, 1);
  await intermittent.handleSetRequest(true);
  assert.equal(s.commands.at(-1)?.payload, 'intermittent');
  assert.equal(await on.handleGetRequest(), false);
  await intermittent.handleSetRequest(false);
  assert.equal(s.commands.at(-1)?.payload, 'auto');
  assert.equal(fan.service.testCharacteristic(C.RotationSpeed), false);
  const ctx = s.context('humidity', 'humidistat');
  new SystemHumidity(ctx).update();
  const sensor = ctx.accessory.getService(s.api.hap.Service.HumiditySensor);
  assert.equal(await sensor?.getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest(), 45);
  await s.publish('humidistat', 'relative-humidity', '101');
  await assert.rejects(sensor!.getCharacteristic(C.CurrentRelativeHumidity).handleGetRequest(), error => error === -70402);
});

test('Temperature conversion validates units, datatype, exact endpoints and invalid numbers', () => {
  const property: Property = {
    value: '70', attributes: new Map([['$datatype', 'integer'], ['$unit', '\u00b0F'], ['$format', '40:90']]),
  };
  assert.equal(setpointPayload((40 - 32) * 5 / 9, property), '40');
  assert.equal(setpointPayload((90 - 32) * 5 / 9, property), '90');
  assert.equal(setpointPayload(22, property), '72');
  assert.throws(() => setpointPayload(3, property), InputError);
  assert.throws(() => setpointPayload(NaN, property), InputError);
  property.value = '70.1';
  assert.throws(() => numericValue(property), CommunicationError);
  property.attributes.set('$datatype', 'float');
  property.attributes.set('$unit', '\u00b0C');
  property.attributes.set('$format', '5:32');
  property.value = '21.3';
  assert.equal(temperature(property), 21.3);
  assert.equal(setpointPayload(21.26, property), '21.3');
  property.attributes.delete('$unit');
  assert.throws(() => temperature(property), CommunicationError);
});
