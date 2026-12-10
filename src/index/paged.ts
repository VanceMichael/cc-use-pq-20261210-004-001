import { asInteger, asList, asName, asObject, checksum, Cursor, expect, IndexError, MAX_FRAME, Sink } from './fields.js';
import {
  anchorOf, formatOf, FORMATS, kindOf, MAX_ANCHORS, MAX_OFFSET, parseReel, rateOf, RATES,
  type Anchor, type Reel, type ReelKind,
} from './reel.js';

export const PAGED_MARKER = 'TSP1';
export const MAX_PAGES = 96;
const MAX_PAGE_BYTES = 8000;

export interface LocatorPage {
  ordinal: number;
  first: number;
  last: number;
  baseOffset: number;
  anchors: Anchor[];
}

export interface PageEvidence {
  ordinal: number;
  first: number;
  last: number;
  baseOffset: number;
  start: number;
  size: number;
  fingerprint: string;
  anchors: Anchor[];
}

export interface PageFault {
  ordinal: number;
  reason: string;
  code: string;
  offset: number;
}

export interface SalvagedPagedReel {
  header: Omit<Reel, 'anchors'>;
  pages: PageEvidence[];
  faults: PageFault[];
}

export function isPagedReelSpec(value: unknown): boolean {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Object.hasOwn(value as object, 'pages');
}

function pageOf(value: unknown): LocatorPage {
  const raw = asObject(value, ['ordinal', 'first', 'last', 'baseOffset', 'anchors'], 'locator page');
  const pageFirst = asInteger(raw.first, 0, MAX_FRAME - 1, 'page first frame');
  return {
    ordinal: asInteger(raw.ordinal, 1, MAX_PAGES, 'page ordinal'),
    first: pageFirst,
    last: asInteger(raw.last, pageFirst + 1, MAX_FRAME, 'page end frame'),
    baseOffset: asInteger(raw.baseOffset, 0, MAX_OFFSET, 'page base address'),
    anchors: asList(raw.anchors, MAX_ANCHORS, anchorOf, 'page locators'),
  };
}

function validatePaged(reel: Reel, pages: LocatorPage[]): void {
  const ordinals = pages.map(page => page.ordinal);
  expect(new Set(ordinals).size === ordinals.length && ordinals.every((n, i) => n === i + 1),
    'field', 'locator pages must be numbered from one without gaps');
  let previous: LocatorPage | undefined;
  for (const page of pages) {
    expect(page.first >= reel.first && page.last <= reel.first + reel.count,
      'field', 'locator page covers frames outside its reel');
    expect(page.anchors[0]!.frame === page.first, 'field', 'locator page must start on its first frame');
    expect(page.anchors[0]!.offset === page.baseOffset, 'field', 'page opening locator must sit on the page base address');
    let earlier: Anchor | undefined;
    for (const anchor of page.anchors) {
      expect(anchor.frame >= page.first && anchor.frame < page.last && anchor.offset >= page.baseOffset && anchor.offset < reel.bytes,
        'field', 'page locator points outside its page');
      if (earlier) {
        expect(anchor.frame > earlier.frame && anchor.offset > earlier.offset,
          'field', 'page locators must increase in both frame and address');
      }
      earlier = anchor;
    }
    if (previous) {
      expect(page.first > previous.first && page.last > previous.last &&
        page.first >= previous.last && page.baseOffset > previous.baseOffset,
        'field', 'locator pages must be ordered and disjoint in both frame and address');
    }
    previous = page;
  }
  const flat = pages.flatMap(page => page.anchors);
  expect(flat.length <= MAX_ANCHORS, 'limit', 'reel locator budget exceeded across pages');
  expect(flat[0]!.frame === reel.first && flat[0]!.offset === 0,
    'field', 'the first locator page must open the reel at address zero');
  for (let i = 1; i < flat.length; i++) {
    expect(flat[i]!.frame > flat[i - 1]!.frame && flat[i]!.offset > flat[i - 1]!.offset,
      'field', 'locators must increase in both frame and address');
  }
}

export function parsePagedReel(value: unknown): { reel: Reel; pages: LocatorPage[] } {
  const raw = asObject(value,
    ['edition', 'copy', 'ordinal', 'kind', 'format', 'rate', 'first', 'count', 'bytes', 'pages'],
    'paged reel') as Record<string, unknown>;
  const first = asInteger(raw.first, 0, MAX_FRAME - 1, 'reel first frame');
  const header = {
    edition: asName(raw.edition, 'edition'),
    copy: asName(raw.copy, 'copy'),
    ordinal: asInteger(raw.ordinal, 1, 256, 'reel number'),
    kind: kindOf(raw.kind),
    format: formatOf(raw.format),
    rate: rateOf(raw.rate),
    first,
    count: asInteger(raw.count, 1, MAX_FRAME - first, 'frame count'),
    bytes: asInteger(raw.bytes, 1, MAX_OFFSET, 'reel byte count'),
  };
  const pages = asList(raw.pages, MAX_PAGES, pageOf, 'locator pages');
  const reel: Reel = { ...header, anchors: pages.flatMap(page => page.anchors) };
  validatePaged(reel, pages);
  return { reel, pages };
}

export function packPagedReel(input: unknown): Buffer {
  const { reel, pages } = parsePagedReel(input);
  const out = new Sink(MAX_PAGE_BYTES * MAX_PAGES).write(Buffer.from(PAGED_MARKER))
    .name(reel.edition, 'edition').name(reel.copy, 'copy').short(reel.ordinal)
    .byte(0).byte(FORMATS.indexOf(reel.format)).byte(RATES.indexOf(reel.rate))
    .word(reel.first).word(reel.count).word(reel.bytes).short(pages.length);
  for (const page of pages) {
    const payload = new Sink(MAX_PAGE_BYTES).short(page.ordinal)
      .word(page.first).word(page.last).word(page.baseOffset).short(page.anchors.length);
    let preceding = page.first;
    let address = page.baseOffset;
    for (const point of page.anchors) {
      payload.varint(point.frame - preceding, MAX_FRAME).varint(point.offset - address, MAX_OFFSET).byte(point.signal);
      preceding = point.frame;
      address = point.offset;
    }
    const body = payload.end();
    out.short(body.length).write(body).write(checksum(body));
  }
  return out.end();
}

function readPagedHeader(cursor: Cursor) {
  cursor.marker(PAGED_MARKER);
  const edition = cursor.name('edition');
  const copy = cursor.name('copy');
  const ordinal = cursor.short();
  const kindIndex = cursor.byte();
  const format = FORMATS[cursor.byte()];
  const rate = RATES[cursor.byte()];
  const first = cursor.word();
  const count = cursor.word();
  const bytes = cursor.word();
  const pageCount = cursor.short();
  expect(kindIndex === 0, 'field', 'paged reels only carry projection copies');
  expect(pageCount > 0 && pageCount <= MAX_PAGES, 'limit', 'locator page count is out of range', cursor.location - 2);
  return { edition, copy, ordinal, kind: 'projection' as ReelKind, format, rate, first, count, bytes, pageCount };
}

export function unpackPagedReel(body: Buffer, base = 0): Reel {
  const read = new Cursor(body, base);
  const header = readPagedHeader(read);
  const pages: LocatorPage[] = [];
  for (let index = 0; index < header.pageCount; index++) {
    const size = read.short();
    expect(size > 0 && size <= MAX_PAGE_BYTES, 'limit', 'locator page length is out of range', read.location - 2);
    const payload = read.take(size);
    expect(checksum(payload).equals(read.take(32)), 'integrity', 'locator page summary is invalid', read.location - 32);
    pages.push(readPage(new Cursor(payload, read.location - 32 - size)));
  }
  read.end();
  const reel: Reel = { ...header, anchors: pages.flatMap(page => page.anchors) };
  return parseReel({
    edition: reel.edition, copy: reel.copy, ordinal: reel.ordinal, kind: reel.kind,
    format: reel.format, rate: reel.rate, first: reel.first, count: reel.count,
    bytes: reel.bytes, anchors: reel.anchors,
  });
}

function readPage(cursor: Cursor): LocatorPage {
  const ordinal = cursor.short();
  const first = cursor.word();
  const last = cursor.word();
  const baseOffset = cursor.word();
  const number = cursor.short();
  expect(number > 0 && number <= MAX_ANCHORS, 'limit', 'page locator count is out of range', cursor.location - 2);
  let frame = first;
  let address = baseOffset;
  const anchors: Anchor[] = [];
  for (let index = 0; index < number; index++) {
    frame += cursor.varint(MAX_FRAME);
    address += cursor.varint(MAX_OFFSET);
    anchors.push({ frame, offset: address, signal: cursor.byte() });
  }
  cursor.end();
  return { ordinal, first, last, baseOffset, anchors };
}

export function looksPaged(body: Buffer): boolean {
  return body.subarray(0, 4).equals(Buffer.from(PAGED_MARKER));
}

/** Per-page evidence for a paged reel whose outer summary still matches. */
export function pageEvidence(body: Buffer, base: number): PageEvidence[] {
  const read = new Cursor(body, base);
  const header = readPagedHeader(read);
  const evidence: PageEvidence[] = [];
  for (let ordinal = 1; ordinal <= header.pageCount; ordinal++) {
    const size = read.short();
    expect(size > 0 && size <= MAX_PAGE_BYTES, 'limit', 'locator page length is out of range', read.location - 2);
    const frameStart = read.location;
    const payload = read.take(size);
    expect(checksum(payload).equals(read.take(32)), 'integrity', 'locator page summary is invalid', read.location - 32);
    const parsed = readPage(new Cursor(payload, frameStart));
    expect(parsed.ordinal === ordinal, 'format', 'locator page ordinal does not match its record position');
    evidence.push({
      ordinal, first: parsed.first, last: parsed.last, baseOffset: parsed.baseOffset,
      start: frameStart, size, fingerprint: checksum(payload).toString('hex'), anchors: parsed.anchors,
    });
  }
  read.end();
  return evidence;
}

/**
 * Salvage a paged reel whose outer record summary no longer matches.
 * Pages carrying their own valid summary are returned as evidence; a
 * damaged page is reported as a fault and never bridges its neighbours.
 */
export function salvagePagedReel(body: Buffer, base: number, offset: number): SalvagedPagedReel {
  const read = new Cursor(body, base);
  let header: SalvagedPagedReel['header'];
  let pageCount: number;
  try {
    const headed = readPagedHeader(read);
    pageCount = headed.pageCount;
    header = {
      edition: headed.edition, copy: headed.copy, ordinal: headed.ordinal, kind: headed.kind,
      format: headed.format, rate: headed.rate, first: headed.first, count: headed.count, bytes: headed.bytes,
    };
  } catch (error) {
    if (!(error instanceof IndexError)) {
      throw error;
    }
    throw new IndexError('format', 'paged reel header cannot be recovered: ' + error.message, error.offset || offset);
  }
  const pages: PageEvidence[] = [];
  const faults: PageFault[] = [];
  for (let ordinal = 1; ordinal <= pageCount; ordinal++) {
    if (read.remaining === 0) {
      faults.push({ ordinal, reason: 'locator page framing is truncated', code: 'truncated', offset: read.location });
      break;
    }
    if (read.remaining < 2) {
      faults.push({ ordinal, reason: 'locator page framing is truncated', code: 'truncated', offset: read.location });
      break;
    }
    const size = read.short();
    const frameStart = read.location;
    if (!(size > 0 && size <= MAX_PAGE_BYTES)) {
      faults.push({ ordinal, reason: 'locator page length is out of range', code: 'limit', offset: frameStart - 2 });
      break;
    }
    if (read.remaining < size + 32) {
      faults.push({ ordinal, reason: 'locator page record is truncated', code: 'truncated', offset: frameStart });
      break;
    }
    const payload = read.take(size);
    const digestAt = read.location;
    const summary = read.take(32);
    const fingerprint = checksum(payload).toString('hex');
    if (!summary.equals(Buffer.from(fingerprint, 'hex'))) {
      faults.push({ ordinal, reason: 'locator page summary is invalid', code: 'integrity', offset: digestAt - 32 });
      continue;
    }
    try {
      const parsed = readPage(new Cursor(payload, frameStart));
      expect(parsed.ordinal === ordinal, 'format', 'locator page ordinal does not match its record position');
      pages.push({
        ordinal, first: parsed.first, last: parsed.last, baseOffset: parsed.baseOffset,
        start: frameStart, size, fingerprint, anchors: parsed.anchors,
      });
    } catch (error) {
      if (!(error instanceof IndexError)) {
        throw error;
      }
      faults.push({ ordinal, reason: error.message, code: error.code, offset: error.offset || frameStart });
    }
  }
  expect(pages.length > 0, 'format', 'no locator page survived the damaged record', offset);
  return { header, pages, faults };
}
