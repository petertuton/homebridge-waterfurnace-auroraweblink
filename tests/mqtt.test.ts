import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { CommunicationError, InputError } from '../src/mqtt.ts';
import { DEVICE, ROOT, system, waitFor } from './helpers.ts';

test('Commands require changed state confirmation, not PUBACK; unchanged writes are no-ops', async t => {
  const s = await system(t, 100);
  s.setEcho(false);
  await s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'auto'));
  assert.equal(s.commands.length, 0);
  await assert.rejects(
    s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'heat')),
    /No Aurora confirmation/,
  );
  assert.equal(s.commands.length, 1);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'auto');
  s.setEcho(true);
  await s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'cool'));
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'cool');
});

test('Read-only flags, unsupported values and malformed numeric payloads are rejected before publish', async t => {
  const s = await system(t);
  s.mqtt.ingest(`${ROOT}/zone1/target-mode/$settable`, '');
  await assert.rejects(s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'heat'), InputError);
  s.mqtt.ingest(`${ROOT}/zone1/target-mode/$settable`, 'true');
  await assert.rejects(s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'invalid'), InputError);
  await assert.rejects(s.mqtt.write(DEVICE, 'zone1', 'heating-target-temperature', '72.5'), InputError);
  await assert.rejects(s.mqtt.write(DEVICE, 'zone1', 'heating-target-temperature', 'NaN'), InputError);
  assert.equal(s.commands.length, 0);
});

test('Bridge loss aborts pending commands and queues; offline writes never publish', async t => {
  const s = await system(t);
  s.setEcho(false);
  const pending = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'heat'));
  const failed = assert.rejects(pending, CommunicationError);
  await waitFor(() => s.commands.length === 1);
  await s.publisher.publishAsync(`${ROOT}/$state`, 'lost', { qos: 1, retain: true });
  await failed;
  await assert.rejects(s.mqtt.execute(DEVICE, 'zone1',
    () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'cool')), CommunicationError);
  assert.equal(s.commands.length, 1);
  s.mqtt.stop();
  await assert.rejects(s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'cool'), CommunicationError);
});

test('Reconnect recreates a clean client, reloads retained discovery and does not replay commands', async t => {
  const s = await system(t);
  s.setEcho(false);
  const pending = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'heat'));
  const queued = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'cool'));
  const rejected = Promise.all([assert.rejects(pending, CommunicationError), assert.rejects(queued, CommunicationError)]);
  await waitFor(() => s.commands.length === 1);
  for (const client of s.clients) {
    if (client.id !== s.publisher.options.clientId) {
      client.conn.destroy();
    }
  }
  await rejected;
  await waitFor(() => s.mqtt.ready(DEVICE), 6000);
  await delay(50);
  assert.equal(s.commands.length, 1);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'auto');
});

test('Unchanged retained readings remain valid, missing values fail, and unrelated messages are ignored', async t => {
  const s = await system(t);
  await delay(150);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'ambient-temperature'), '67.5');
  s.mqtt.ingest('homie/aurora-other/zone1/target-mode', 'heat');
  s.mqtt.ingest(`${ROOT}/zone1/target-mode/set`, 'heat');
  assert.equal(s.mqtt.devices.has('aurora-other'), false);
  assert.equal(s.mqtt.value(DEVICE, 'zone1', 'target-mode'), 'auto');
  s.mqtt.ingest(`${ROOT}/zone1/ambient-temperature`, '');
  assert.throws(() => s.mqtt.value(DEVICE, 'zone1', 'ambient-temperature'), CommunicationError);
});

test('Queued commands share an end-to-end deadline and do not publish after expiry', async t => {
  const s = await system(t, 100);
  s.setEcho(false);
  const started = Date.now();
  const first = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'heat'));
  const second = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'cool'));
  const third = s.mqtt.execute(DEVICE, 'zone1', () => s.mqtt.write(DEVICE, 'zone1', 'target-mode', 'off'));
  await Promise.all([
    assert.rejects(first, CommunicationError),
    assert.rejects(second, CommunicationError),
    assert.rejects(third, CommunicationError),
  ]);
  assert.ok(Date.now() - started < 250);
  assert.equal(s.commands.length, 1);
});
