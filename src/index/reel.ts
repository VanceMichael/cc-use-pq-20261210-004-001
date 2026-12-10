import { asInteger,asList,asName,asObject,Cursor,expect,MAX_FRAME,Sink } from './fields.js';

export const MAX_ANCHORS = 1024;
export const MAX_REEL_BYTES = 16000;
export const MAX_OFFSET = 200_000_000;
export const FORMATS = ['plain', 'wide', 'scope'] as const;
export const RATES = [24, 25, 30] as const;
export const REEL_KINDS = ['projection', 'mirror'] as const;
export type Format = typeof FORMATS[number];
export type Rate = typeof RATES[number];
export type ReelKind = typeof REEL_KINDS[number];

export interface Anchor {
  frame: number;
  offset: number;
  signal: number;
}

export interface Reel {
  edition: string;
  copy: string;
  ordinal: number;
  kind: ReelKind;
  format: Format;
  rate: Rate;
  first: number;
  count: number;
  bytes: number;
  anchors: Anchor[];
}

export function formatOf(value: unknown): Format {
  expect(FORMATS.includes(value as Format), 'field', 'unknown picture format');
  return value as Format;
}

export function rateOf(value: unknown): Rate {
  expect(RATES.includes(value as Rate), 'field', 'unsupported frame rate');
  return value as Rate;
}

export function anchorOf(value: unknown): Anchor {
  const a = asObject(value, ['frame','offset','signal'], 'frame locator');
  return {
    frame: asInteger(a.frame, 0, MAX_FRAME - 1, 'frame'),
    offset: asInteger(a.offset, 0, MAX_OFFSET, 'sample address'),
    signal: asInteger(a.signal, 0, 255, 'sample tag'),
  };
}

export function kindOf(value: unknown): ReelKind {
  expect(REEL_KINDS.includes(value as ReelKind), 'field', 'unknown reel source');
  return value as ReelKind;
}

export function validateAnchors(reel: Reel): void {
  const first = reel.anchors[0]!;
  expect(first.frame === reel.first, 'field', 'reel must carry a locator on its opening frame');
  expect(first.offset === 0, 'field', 'opening locator must point to the beginning of this reel');
  let earlier: Anchor | undefined;
  for (const locator of reel.anchors) {
    expect(locator.frame < reel.first + reel.count && locator.offset < reel.bytes,
      'field', 'locator points outside the reel');
    if (earlier) {
      expect(locator.frame > earlier.frame && locator.offset > earlier.offset,
        'field', 'locators must increase in both frame and address');
    }
    earlier = locator;
  }
}

export function parseReel(value: unknown): Reel {
  const raw = asObject(value, ['edition','copy','ordinal','kind','format','rate','first','count','bytes','anchors'], 'reel');
  const first = asInteger(raw.first, 0, MAX_FRAME - 1, 'reel first frame');
  const reel = {
    edition: asName(raw.edition, 'edition'),
    copy: asName(raw.copy, 'copy'),
    ordinal: asInteger(raw.ordinal, 1, 256, 'reel number'),
    kind: kindOf(raw.kind),
    format: formatOf(raw.format),
    rate: rateOf(raw.rate),
    first,
    count: asInteger(raw.count, 1, MAX_FRAME - first, 'frame count'),
    bytes: asInteger(raw.bytes, 1, MAX_OFFSET, 'reel byte count'),
    anchors: asList(raw.anchors, MAX_ANCHORS, anchorOf, 'locators'),
  };
  validateAnchors(reel);
  return reel;
}

export function packReel(input: unknown): Buffer {
  const reel = parseReel(input);
  const out = new Sink(MAX_REEL_BYTES);
  out.name(reel.edition, 'edition').name(reel.copy, 'copy').short(reel.ordinal)
    .byte(REEL_KINDS.indexOf(reel.kind)).byte(FORMATS.indexOf(reel.format)).byte(reel.rate)
    .word(reel.first).word(reel.count).word(reel.bytes).short(reel.anchors.length);
  let preceding = reel.first;
  let address = 0;
  for (const point of reel.anchors) {
    out.varint(point.frame - preceding, MAX_FRAME).varint(point.offset - address, MAX_OFFSET).byte(point.signal);
    preceding = point.frame;
    address = point.offset;
  }
  return out.end();
}

export function unpackReel(body: Buffer, offset = 0): Reel {
  expect(body.byteLength <= MAX_REEL_BYTES, 'limit', 'reel byte budget exceeded', offset);
  const read = new Cursor(body, offset);
  const edition = read.name('edition');
  const copy = read.name('copy');
  const ordinal = read.short();
  const kind = REEL_KINDS[read.byte()];
  const format = FORMATS[read.byte()];
  const rate = read.byte();
  const first = read.word();
  const count = read.word();
  const bytes = read.word();
  const number = read.short();
  expect(number > 0 && number <= MAX_ANCHORS, 'limit', 'locator count is out of range', read.location - 2);
  let frame = first;
  let address = 0;
  const anchors: Anchor[] = [];
  for (let index = 0; index < number; index++) {
    frame += read.varint(MAX_FRAME);
    address += read.varint(MAX_OFFSET);
    anchors.push({ frame, offset: address, signal: read.byte() });
  }
  read.end();
  return parseReel({ edition, copy, ordinal, kind, format, rate, first, count, bytes, anchors });
}

export function hasSameReelContent(left: Reel, right: Reel): boolean {
  return left.edition === right.edition && left.ordinal === right.ordinal && left.first === right.first &&
    left.count === right.count && left.format === right.format && left.rate === right.rate &&
    left.anchors.length === right.anchors.length &&
    left.anchors.every((anchor, index) => {
      const peer = right.anchors[index]!;
      return anchor.frame === peer.frame && anchor.signal === peer.signal;
    });
}
