import { createHash } from 'node:crypto';

export class IndexError extends Error {
  constructor(readonly code: string, message: string, readonly offset = 0) {
    super(message);
    this.name = 'IndexError';
  }
}

export function expect(check: unknown, code: string, message: string, offset = 0): asserts check {
  if (!check) {
    throw new IndexError(code, message, offset);
  }
}

export function asInteger(value: unknown, low: number, high: number, field: string): number {
  expect(typeof value === 'number' && Number.isSafeInteger(value) && value >= low && value <= high,
    'field', field + ' is outside its integer range');
  return value;
}

export function asName(value: unknown, field: string): string {
  expect(typeof value === 'string' && /^[a-z][a-z0-9-]{0,31}$/.test(value), 'field', 'invalid ' + field);
  return value;
}

export function asObject(input: unknown, names: string[], field: string): Record<string, unknown> {
  expect(input && typeof input === 'object' && !Array.isArray(input), 'field', field + ' must be an object');
  const raw = input as Record<string, unknown>;
  expect(Object.keys(raw).length === names.length && names.every(key => Object.hasOwn(raw, key)),
    'field', 'unexpected fields in ' + field);
  return raw;
}

export function asList<T>(
  input: unknown,
  maximum: number,
  convert: (item: unknown) => T,
  field: string,
  minimum = 1,
): T[] {
  expect(Array.isArray(input) && input.length >= minimum && input.length <= maximum,
    'limit', field + ' count out of range');
  return input.map(convert);
}

export function checksum(raw: Uint8Array): Buffer {
  return createHash('sha256').update(raw).digest();
}

export function digest(raw: Uint8Array): string {
  return checksum(raw).toString('hex');
}

export function jsonBytes(input: unknown): Buffer {
  function canonical(x: unknown): unknown {
    if (Array.isArray(x)) {
      return x.map(canonical);
    }
    if (x && typeof x === 'object') {
      return Object.fromEntries(Object.entries(x).sort(([a], [b]) => compare(a, b)).map(([key, value]) => [key, canonical(value)]));
    }
    return x;
  }
  return Buffer.from(JSON.stringify(canonical(input)), 'utf8');
}

export function compare(a: string, b: string): number {
  return a < b ? -1 : a === b ? 0 : 1;
}

export const MAX_FRAME = 16_000_000;

export class Cursor {
  private position = 0;
  constructor(private readonly raw: Buffer, private readonly base = 0) {}

  get offset(): number {
    return this.position;
  }

  get location(): number {
    return this.base + this.offset;
  }

  get remaining(): number {
    return this.raw.length - this.offset;
  }

  take(size: number): Buffer {
    expect(size >= 0 && size <= this.remaining, 'truncated', 'record ends before its advertised length', this.location);
    const start = this.position;
    this.position += size;
    return this.raw.subarray(start, start + size);
  }

  byte(): number {
    return this.take(1).readUInt8();
  }

  short(): number {
    return this.take(2).readUInt16BE();
  }

  word(): number {
    return this.take(4).readUInt32BE();
  }

  name(label: string): string {
    const length = this.byte();
    const at = this.location;
    expect(length <= 32, 'limit', label + ' is too long', at);
    const raw = this.take(length);
    expect(raw.every(value => value < 128), 'field', label + ' has non-ASCII bytes', at);
    return asName(raw.toString('ascii'), label);
  }

  marker(header: string): void {
    const start = this.location;
    expect(this.take(header.length).equals(Buffer.from(header)), 'format', 'unexpected index format', start);
  }

  varint(max: number): number {
    const start = this.location;
    let value = 0;
    let multiplier = 1;
    for (let group = 0; group < 4; group++) {
      const byte = this.byte();
      value += (byte & 127) * multiplier;
      expect(value <= max, 'limit', 'variable integer exceeds its bound', start);
      if ((byte & 128) === 0) {
        expect(group === 0 || byte !== 0, 'format', 'overlong variable integer', start);
        return value;
      }
      multiplier *= 128;
    }
    throw new IndexError('limit', 'variable integer does not terminate within four bytes', start);
  }

  end(): void {
    expect(this.remaining === 0, 'format', 'unexpected bytes after the final field', this.location);
  }
}

export class Sink {
  private readonly chunks: Buffer[] = [];
  private size = 0;
  constructor(private readonly max: number) {}

  write(bytes: Buffer): this {
    expect(bytes.length <= this.max - this.size, 'limit', 'output exceeds its byte budget', this.size);
    this.size += bytes.length;
    this.chunks.push(bytes);
    return this;
  }

  byte(n: number): this {
    return this.write(Buffer.of(asInteger(n, 0, 255, 'byte')));
  }

  short(n: number): this {
    const bytes = Buffer.alloc(2);
    bytes.writeUInt16BE(asInteger(n, 0, 65535, 'short'));
    return this.write(bytes);
  }

  word(n: number): this {
    const bytes = Buffer.alloc(4);
    bytes.writeUInt32BE(asInteger(n, 0, 0xffffffff, 'word'));
    return this.write(bytes);
  }

  name(name: string, field: string): this {
    const raw = Buffer.from(asName(name, field), 'ascii');
    return this.byte(raw.length).write(raw);
  }

  varint(n: number, max: number): this {
    let remainder = asInteger(n, 0, max, 'variable integer');
    const bytes: number[] = [];
    do {
      const digit = remainder % 128;
      remainder = Math.floor(remainder / 128);
      bytes.push(remainder > 0 ? digit | 128 : digit);
    } while (remainder > 0);
    return this.write(Buffer.from(bytes));
  }

  end(): Buffer {
    return Buffer.concat(this.chunks, this.size);
  }
}
