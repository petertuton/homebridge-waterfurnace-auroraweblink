---
title: Homebridge WaterFurnace Aurora Web Link
description: HomeKit zone thermostats, fan requests, and system humidity through the WaterFurnace Aurora Homie MQTT bridge.
---

## Overview

Expose WaterFurnace Aurora thermostat zones in HomeKit using the existing
[WaterFurnace Aurora Gem](https://github.com/ccutrer/waterfurnace_aurora)
MQTT bridge. This plugin does not connect to Symphony cloud, poll the AWL
web interface, or access Modbus registers.

Each supported zone gets a separately named Thermostat accessory. Optional
fan request accessories provide continuous/automatic and intermittent modes.
The system humidity reading gets one separate HumiditySensor accessory.

Use Homie output, not Home Assistant discovery. Aurora's Home Assistant
discovery describes the same Homie state and command topics. Homie directly
supplies per-property units, bounds, writable flags, and device availability.
Both discovery outputs can stay enabled for other clients.

## Requirements

* Homebridge 2.x; developed and tested with Homebridge 2.5.0
* Node.js 22.18+, 24.x, or 26.x
* Reachable MQTT broker, such as Mosquitto on your Raspberry Pi
* Running Aurora MQTT bridge with Homie 4 metadata enabled
* Communicating thermostat/AWL capabilities exposing ambient temperature,
  target mode, and heating/cooling setpoints

Upstream source was researched at Aurora commit
[`3b34fac`](https://github.com/ccutrer/waterfurnace_aurora/tree/3b34facfb7e8dbd9670e7359b066fc43b0d4de48).
Your installed gem can differ. Inspect its MQTT metadata before testing writes.
Aurora's protocol implementation is unofficial; this plugin is not affiliated
with WaterFurnace.

## Install from source

The first release is not automatically published to npm.
In your development checkout:

```sh
npm ci
npm run lint
npm run typecheck
npm test
npm run build
npm pack
```

Copy the generated package to the Homebridge host and install it using the
terminal account/package environment that runs Homebridge:

```sh
npm install -g ./homebridge-waterfurnace-auroraweblink-0.1.0.tgz
```

For a Homebridge UI installation, use its terminal or package-install workflow
as appropriate to that host. Add the platform configuration, then restart
Homebridge. A dedicated child bridge is recommended for commissioning.
Do not run an additional Homebridge process against an existing storage folder.

## Configure

Use the plugin settings GUI or add this entry to `platforms` in your
Homebridge configuration:

```json
{
  "platform": "WaterFurnaceAuroraWebLink",
  "name": "WaterFurnace Aurora",
  "brokerUrl": "mqtt://raspberrypi.local:1883",
  "topicRoot": "homie",
  "displayUnits": "C",
  "devices": [
    {
      "id": "aurora-example",
      "name": "WaterFurnace",
      "fans": true,
      "humidity": true,
      "humidityName": "House Humidity",
      "zones": [
        { "id": "zone1", "name": "Master Bedroom" },
        { "id": "zone2", "name": "Living Room" },
        { "id": "zone3", "name": "Upstairs" },
        { "id": "zone4", "enabled": false }
      ]
    }
  ]
}
```

Replace `aurora-example` with the actual `aurora-...` identifier below
`homie` in MQTT Explorer. All advertised zones are discovered; the `zones`
array only overrides names or disables individual zones. Names default to the
Homie node name, then its ID. Accessory identity uses device/node IDs and role,
so renaming does not recreate accessories or change their HomeKit rooms.
Changing a device ID does create different accessories.

Set `displayUnits` to `C` or `F`; Celsius is the default. HomeKit characteristic
temperatures always use Celsius, independent of displayed units and MQTT units.
The writable HomeKit display-units characteristic changes the local display
preference for the current run. On restart, the configured default applies.
It does not change the physical thermostat's units.

Optional `username` and `password` fields configure broker authentication.
The GUI masks the password. Do not embed credentials in `brokerUrl` or commit
your real Homebridge configuration. For TLS, use `mqtts://broker:8883`.
An optional `caFile` is a certificate path on the Homebridge host for a private
CA. Certificate verification is never disabled.

The broker needs to allow reading the configured device trees and writing
only the relevant zone property `/set` topics. No Home Assistant installation
or subscription is required.

## Thermostat behavior

| HomeKit characteristic      | Source or behavior                                                 |
|-----------------------------|--------------------------------------------------------------------|
| CurrentTemperature          | Zone ambient temperature, converted to Celsius                     |
| CurrentHeatingCoolingState  | Zone demand: standby, heating stages, or cooling stages             |
| TargetHeatingCoolingState   | Off, Heat, Cool, Auto                                               |
| TargetTemperature           | Heating target in Heat; cooling target in Cool; midpoint in Auto/Off |
| TemperatureDisplayUnits     | Local Celsius/Fahrenheit display preference                         |
| HeatingThresholdTemperature | Heating setpoint, read/write                                        |
| CoolingThresholdTemperature | Cooling setpoint, read/write                                        |
| Name                        | Configured zone name or Homie name                                  |

Aurora provides separate heating and cooling setpoints, not a single target.
HomeKit requires TargetTemperature, so it is derived as described above.

In Auto, adjust the two threshold characteristics to control the temperature
range. A single TargetTemperature write in Auto or Off returns an explicit
invalid-value error and does not publish a command. Stored threshold
setpoints can be read or edited in any mode without changing that mode.

Setpoints respect the installed bridge's `$format`, `$datatype`, and `$unit`.
The researched bridge uses integer Fahrenheit commands, heating 40-90 F and
cooling 54-99 F. Celsius inputs are converted and rounded to whole Fahrenheit
degrees for that bridge. Decimal Fahrenheit commands would be rejected
upstream. Heating must stay below cooling; invalid writes do not silently
move the other setpoint. A required deadband beyond that ordering is not
advertised by the bridge and is not invented here.

The zone current mode is requested heating/cooling demand, not a measurement
of whether the compressor is delivering it. Externally selected emergency
heat (`eheat`) displays as Heat. Temperature changes preserve emergency heat;
an explicit HomeKit mode selection can change it to normal Heat. HomeKit
Thermostat has no emergency-heat selector, and this plugin does not add one.

CurrentRelativeHumidity and TargetRelativeHumidity are not added to each
thermostat. Available humidity is system-wide, and humidity target control is
outside this release's scope.

## Fan and humidity behavior

For each zone with fan-mode capability:

* Fan On requests `continuous`; Fan Off requests `auto`.
* The additional Intermittent Switch requests `intermittent` when enabled.
* Disabling the Intermittent Switch requests `auto` only if currently
  intermittent; it leaves an independently selected continuous mode alone.
* Intermittent durations are preserved. Configure those durations through
  the existing thermostat/Aurora tools.

These are fan requests, not physical motor power controls. Fan Off does not
stop airflow needed for heating/cooling. IntelliZone 2 `current-fan-mode`
actually reports damper-open state, so it is not represented as fan running.
No RotationSpeed characteristic or fictitious per-zone blower is exposed.

One humidity sensor represents `humidistat/relative-humidity` for the system.
It is not a humidity reading for each zone. Humidifier and dehumidifier control
are not exposed: the upstream bridge's running properties are read-only and
manual/auto modes are not reliable enable/disable commands, even though some
Home Assistant discovery configurations refer to running-property `/set`
topics.

## Availability and failures

Accessories are retained across broker/bridge outages. They report HomeKit
communication errors until required state is available and the Homie device
is `ready`. Startup, reconnection, discovery, and reads never issue commands.
Explicitly disabling a zone/device/optional accessory removes its cached
accessory. An authoritative complete node list can remove absent zones.

MQTT PUBACK confirms broker delivery, not equipment acceptance. Changed
commands wait up to seven seconds, including queue time, for a matching
subsequent state message. Expired queued commands are not published.
The bridge refreshes approximately every five seconds. Commands use QoS 1
and are never retained. No-op requests to a known current value do not wait
for an echo. On disconnect, pending commands fail and a new clean MQTT client
is used so unacknowledged commands are not replayed after reconnection.

> [!IMPORTANT]
> A timeout means confirmation was not received. It does not guarantee that
> the equipment will never apply a delayed command. Verify physical settings
> before retrying a failed write.

The upstream Homie library suppresses unchanged property publications.
Stable temperatures therefore do not become unavailable merely because no
new reading arrives. Homie state and broker connection determine availability.
A stalled bridge that remains MQTT-connected and leaves `ready` retained
cannot be reliably detected without an upstream heartbeat.

The plugin logs errors without broker credentials. Unsupported modes, missing
metadata, malformed state, read-only properties, and out-of-range writes do
not become fabricated temperatures or optimistic success.

## Commission safely

1. Check the installed gem version on the Pi using
   `gem list --local waterfurnace_aurora`.
2. Inspect the configured device's `$homie`, `$state`, `$nodes`, zone
   `$properties`, and setpoint `$unit`, `$datatype`, `$format`, `$settable`
   in MQTT Explorer without publishing commands.
3. Install in a dedicated child bridge and confirm all intended zone names,
   current temperatures, modes, ranges, and the system humidity reading.
4. Record the physical mode, both setpoints, and fan request before testing.
5. With authorization from the equipment owner, change one setting, verify
   the physical thermostat and returned MQTT state, then restore that setting.
6. Test Auto range controls separately from Heat/Cool TargetTemperature.
7. Test broker/bridge loss and recovery without changing equipment settings.

Automated tests use synthetic Aurora data and a loopback-only MQTT broker.
They validate plugin behavior, not your physical equipment. Live equipment
commissioning remains necessary before relying on HomeKit control.

## Development and publishing

Source lives in `src`, tests in `tests`, and compiled distribution in `dist`.
The test suite uses real Homebridge 2.5 HAP characteristic objects and an
isolated Aedes broker. CI validates supported Node.js lines.

```sh
npm run lint
npm run typecheck
npm test
npm run build
npm pack --dry-run
```

Dependencies are locked. TypeScript 6 is used because the current
typescript-eslint peer range does not support TypeScript 7.

Repository creation does not publish an npm package. Review the code and
commission the equipment before creating releases or publishing to npm.
The `prepublishOnly` script validates lint, types, tests, and build.

## Attribution

Protocol behavior is based on
[ccutrer/waterfurnace_aurora](https://github.com/ccutrer/waterfurnace_aurora),
[Homie 4](https://homieiot.github.io/specification/spec-core-v4_0_0/),
and [Homebridge's Thermostat API](https://developers.homebridge.io/#/service/Thermostat).
The Ruby implementation is not copied into this plugin. This project uses
the MIT license.
