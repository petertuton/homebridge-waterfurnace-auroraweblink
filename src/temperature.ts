import { CommunicationError, InputError, numericRange } from './mqtt.ts';
import type { Property } from './mqtt.ts';

export function numericValue(property: Property): number {
  const type = property.attributes.get('$datatype');
  if (type !== 'integer' && type !== 'float') {
    throw new CommunicationError('Expected a numeric property');
  }
  const raw = property.value;
  const value = Number(raw);
  if (raw === undefined || !/^-?\d+(?:\.\d+)?$/.test(raw) || !Number.isFinite(value)
    || (type === 'integer' && !Number.isInteger(value))) {
    throw new CommunicationError('Missing or invalid numeric state');
  }
  return value;
}

function unit(property: Property): 'C' | 'F' {
  const unit = property.attributes.get('$unit');
  if (unit === '\u00b0F') {
    return 'F';
  }
  if (unit === '\u00b0C') {
    return 'C';
  }
  throw new CommunicationError('Missing or unsupported temperature unit');
}

export function toCelsius(value: number, property: Property): number {
  return unit(property) === 'F' ? (value - 32) * 5 / 9 : value;
}

export function temperature(property: Property): number {
  return toCelsius(numericValue(property), property);
}

export function bounds(property: Property): [number, number] {
  const [minimum, maximum] = numericRange(property);
  return [toCelsius(minimum, property), toCelsius(maximum, property)];
}

export function setpointPayload(celsius: number, property: Property): string {
  if (!Number.isFinite(celsius)) {
    throw new InputError('Expected a finite temperature');
  }
  const [minimum, maximum] = numericRange(property);
  const source = unit(property) === 'F' ? celsius * 9 / 5 + 32 : celsius;
  if (source < minimum - 1e-7 || source > maximum + 1e-7) {
    throw new InputError('Temperature is outside the advertised equipment bounds');
  }
  const type = property.attributes.get('$datatype');
  if (type !== 'integer' && type !== 'float') {
    throw new CommunicationError('Unsupported setpoint datatype');
  }
  const quantized = type === 'integer' ? Math.round(source) : Math.round(source * 10) / 10;
  if (quantized < minimum || quantized > maximum) {
    throw new InputError('Quantized temperature is outside the equipment bounds');
  }
  return String(quantized);
}
