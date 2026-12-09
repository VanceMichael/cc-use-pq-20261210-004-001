import { asInteger,asList,asName,asObject,expect,MAX_FRAME } from '../index/fields.js';
import { formatOf,rateOf,type Format,type Rate } from '../index/reel.js';

export interface Window {
  id: string;
  first: number;
  last: number;
  openSignal: number;
}

export interface ScreeningOrder {
  id: string;
  venue: string;
  edition: string;
  format: Format;
  rate: Rate;
  earliest: number;
  latest: number;
  windows: Window[];
}

export interface ProjectionRoom {
  id: string;
  depot: string[];
  formats: Format[];
  rates: Rate[];
  maxReelBytes: number;
  maxSeekFrames: number;
  mirrorAllowed: boolean;
}

function flag(value: unknown, field: string): boolean {
  expect(typeof value === 'boolean', 'field', field + ' must be true or false');
  return value;
}

function unique<T>(items: T[], label: string): T[] {
  expect(new Set(items).size === items.length, 'field', label + ' has duplicate entries');
  return items;
}

function windowOf(value: unknown): Window {
  const raw = asObject(value, ['id','first','last','openSignal'], 'reel window');
  const first = asInteger(raw.first, 0, MAX_FRAME - 1, 'window beginning');
  return {
    id: asName(raw.id, 'window'),
    first,
    last: asInteger(raw.last, first + 1, MAX_FRAME, 'window end'),
    openSignal: asInteger(raw.openSignal, 0, 255, 'opening signal'),
  };
}

function verifyCoverage(windows: Window[]): void {
  unique(windows.map(window => window.id), 'delivery windows');
  let next = 0;
  for (const window of windows) {
    expect(window.first === next, 'field', 'screening order windows must cover contiguous frames');
    next = window.last;
  }
}

export function screeningOf(value: unknown): ScreeningOrder {
  const raw = asObject(value, ['id','venue','edition','format','rate','earliest','latest','windows'], 'screening order');
  const windows = asList(raw.windows, 96, windowOf, 'screening windows');
  const earliest = asInteger(raw.earliest, 1, 0xffffffff, 'earliest activation');
  verifyCoverage(windows);
  return {
    id: asName(raw.id, 'screening'),
    venue: asName(raw.venue, 'venue'),
    edition: asName(raw.edition, 'edition'),
    format: formatOf(raw.format),
    rate: rateOf(raw.rate),
    earliest,
    latest: asInteger(raw.latest, earliest, 0xffffffff, 'latest activation'),
    windows,
  };
}

export function roomOf(value: unknown): ProjectionRoom {
  const raw = asObject(value, ['id','depot','formats','rates','maxReelBytes','maxSeekFrames','mirrorAllowed'], 'projection room');
  return {
    id: asName(raw.id, 'venue'),
    depot: unique(asList(raw.depot, 16, name => asName(name, 'depot'), 'eligible depots'), 'eligible depots'),
    formats: unique(asList(raw.formats, 3, formatOf, 'formats'), 'formats'),
    rates: unique(asList(raw.rates, 3, rateOf, 'rates'), 'rates'),
    maxReelBytes: asInteger(raw.maxReelBytes, 1, 200_000_000, 'room delivery capacity'),
    maxSeekFrames: asInteger(raw.maxSeekFrames, 1, MAX_FRAME, 'seek distance'),
    mirrorAllowed: flag(raw.mirrorAllowed, 'mirrorAllowed'),
  };
}
