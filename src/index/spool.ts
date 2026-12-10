import { asList,asName,checksum,compare,Cursor,digest,expect,IndexError,Sink } from './fields.js';
import {
  isPagedReelSpec, looksPaged, packPagedReel, pageEvidence, salvagePagedReel, unpackPagedReel,
  type PageEvidence,
} from './paged.js';
import { MAX_REEL_BYTES, packReel, type Reel, unpackReel } from './reel.js';

export const MAX_ENTRIES = 96;
export const MAX_SPOOL = 1536 * 1024;
const directoryLength = 38;

interface Position {
  ordinal: number;
  start: number;
  length: number;
  checksum: Buffer;
}

interface Location {
  position: number;
  start: number;
  size: number;
  fingerprint: string;
}

export type Entry = Location & (
  { health: 'good'; reel: Reel; pages?: PageEvidence[] } |
  {
    health: 'partial';
    reason: string;
    code: string;
    offset: number;
    header: ReturnType<typeof salvagePagedReel>['header'];
    pages: PageEvidence[];
    faults: ReturnType<typeof salvagePagedReel>['faults'];
  } |
  { health: 'broken'; reason: string; code: string; offset: number }
);

export interface Spool {
  depot: string;
  lot: string;
  id: string;
  entries: Entry[];
}

export function packSpool(input: unknown): Buffer {
  expect(input && typeof input === 'object' && !Array.isArray(input), 'field', 'index specification must be an object');
  const spec = input as Record<string, unknown>;
  expect(Object.keys(spec).length === 3 && Object.keys(spec).every(key => ['depot','lot','reels'].includes(key)),
    'field', 'unexpected spool specification field');
  const depot = asName(spec.depot, 'depot');
  const lot = asName(spec.lot, 'lot');
  const reels = asList(spec.reels, MAX_ENTRIES, (item) =>
    isPagedReelSpec(item) ? packPagedReel(item) : packReel(item), 'index reels');
  const table = new Sink(MAX_ENTRIES * directoryLength);
  let at = 0;
  for (const reel of reels) {
    table.word(at).short(reel.length).write(checksum(reel));
    at += reel.length;
  }
  const header = new Sink(MAX_SPOOL).write(Buffer.from('TSR1')).name(depot, 'depot').name(lot, 'lot')
    .short(reels.length).word(at).write(table.end()).end();
  const body = new Sink(MAX_SPOOL).write(header).write(checksum(header));
  for (const raw of reels) {
    body.write(raw);
  }
  return body.end();
}

function positions(cursor: Cursor, count: number, bytes: number): Position[] {
  const entries: Position[] = [];
  let next = 0;
  for (let ordinal = 1; ordinal <= count; ordinal++) {
    const location = cursor.location;
    const start = cursor.word();
    const length = cursor.short();
    const hash = cursor.take(32);
    expect(length > 0 && length <= MAX_REEL_BYTES, 'limit', 'invalid indexed reel size', location + 4);
    expect(start === next && start + length <= bytes, 'format', 'noncontiguous reel directory', location);
    next += length;
    entries.push({ ordinal, start, length, checksum: hash });
  }
  expect(next === bytes, 'format', 'unclaimed range at end of directory', cursor.location);
  return entries;
}

export function scanSpool(raw: Buffer): Spool {
  expect(raw.length <= MAX_SPOOL, 'limit', 'received spool exceeds its byte budget');
  const cursor = new Cursor(raw);
  cursor.marker('TSR1');
  const depot = cursor.name('depot');
  const lot = cursor.name('lot');
  const number = cursor.short();
  expect(number > 0 && number <= MAX_ENTRIES, 'limit', 'too many reels', cursor.location - 2);
  const length = cursor.word();
  expect(length <= number * MAX_REEL_BYTES, 'limit', 'declared reel area is too large', cursor.location - 4);
  const directory = positions(cursor, number, length);
  const headerEnd = cursor.offset;
  expect(checksum(raw.subarray(0, headerEnd)).equals(cursor.take(32)), 'integrity', 'directory summary is invalid', headerEnd);
  const beginning = cursor.offset;
  const area = cursor.take(length);
  cursor.end();
  const entries = directory.map((item): Entry => {
    const bytes = area.subarray(item.start, item.start + item.length);
    const start = beginning + item.start;
    const sum = checksum(bytes);
    const header = { position: item.ordinal, start, size: item.length, fingerprint: sum.toString('hex') };
    if (!item.checksum.equals(sum)) {
      if (looksPaged(bytes)) {
        try {
          const salvage = salvagePagedReel(bytes, start, start);
          return { ...header, health: 'partial', reason: 'reel checksum is invalid', code: 'integrity', offset: start,
            header: salvage.header, pages: salvage.pages, faults: salvage.faults };
        } catch (error) {
          if (!(error instanceof IndexError)) {
            throw error;
          }
          return { ...header, health: 'broken', reason: error.message, code: error.code, offset: Math.max(start, error.offset) };
        }
      }
      return { ...header, health: 'broken', reason: 'reel checksum is invalid', code: 'integrity', offset: start };
    }
    try {
      if (looksPaged(bytes)) {
        const reel = unpackPagedReel(bytes, start);
        return { ...header, health: 'good', reel, pages: pageEvidence(bytes, start) };
      }
      return { ...header, health: 'good', reel: unpackReel(bytes, start) };
    } catch (error) {
      if (!(error instanceof IndexError)) {
        throw error;
      }
      return { ...header, health: 'broken', reason: error.message, code: error.code, offset: Math.max(start, error.offset) };
    }
  });
  return { depot, lot, id: digest(raw), entries };
}

export function compareSpools(a: Spool, b: Spool): number {
  return compare(a.depot, b.depot) || compare(a.lot, b.lot) || compare(a.id, b.id);
}
