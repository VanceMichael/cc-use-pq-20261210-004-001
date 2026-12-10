import { checksum, Cursor, digest, expect, Sink } from '../index/fields.js';
import type { Anchor } from '../index/reel.js';
import { scanSpool, type Entry, type Spool } from '../index/spool.js';
import type { PageEvidence, PageFault } from '../index/paged.js';

export const REVIEW_MARKER = 'TFR1';
export const MAX_REVIEW_CLAIMS = 1024;
const MAX_SHEET = 256 * 1024;

export interface ReliableRange {
  spool: string;
  depot: string;
  lot: string;
  ordinal: number;
  copy: string;
  pages: number[];
  first: number;
  last: number;
  frames: number;
  firstAddress: number;
  lastLocator: number;
  worstSkip: number;
  fingerprints: string[];
}

interface Gap {
  afterPage: number;
  first: number;
  last: number;
  frames: number;
}

export interface FragmentEntry {
  spool: string;
  depot: string;
  lot: string;
  ordinal: number;
  state: Entry['health'];
  reason: string | null;
  code: string | null;
  ranges: ReliableRange[];
  gaps: Gap[];
  faults: PageFault[];
}

export interface FragmentReport {
  spool: string;
  depot: string;
  lot: string;
  entryCount: number;
  entries: FragmentEntry[];
}

export interface PageClaim {
  ordinal: number;
  first: number;
  last: number;
  baseOffset: number;
  fingerprint: string;
}

export interface SheetEntry {
  ordinal: number;
  copy: string;
  state: Entry['health'];
  claims: PageClaim[];
}

export interface ReviewModel {
  spool: string;
  depot: string;
  lot: string;
  entries: SheetEntry[];
}

function worstSkipBetween(anchors: Anchor[], first: number, last: number): number {
  const inside = anchors.filter(anchor => anchor.frame >= first && anchor.frame < last);
  expect(inside.length > 0, 'policy', 'a reliable range must contain a surviving locator');
  let worst = inside[0]!.frame - first;
  for (let i = 1; i < inside.length; i++) {
    worst = Math.max(worst, inside[i]!.frame - inside[i - 1]!.frame - 1);
  }
  return Math.max(worst, last - 1 - inside[inside.length - 1]!.frame);
}

/** Merge only consecutive surviving pages; a fault always splits the ranges. */
function rangesFor(spool: Spool, entry: Entry, pages: PageEvidence[]): ReliableRange[] {
  const copy = entry.health === 'broken' ? '' : entry.health === 'good' ? entry.reel.copy : entry.header.copy;
  const ranges: ReliableRange[] = [];
  let run: PageEvidence[] = [];
  const flush = () => {
    if (!run.length) {
      return;
    }
    const anchors = run.flatMap(page => page.anchors);
    const first = run[0]!.first;
    const last = run[run.length - 1]!.last;
    ranges.push({
      spool: spool.id, depot: spool.depot, lot: spool.lot, ordinal: entry.position, copy,
      pages: run.map(page => page.ordinal), first, last, frames: last - first,
      firstAddress: run[0]!.baseOffset, lastLocator: anchors[anchors.length - 1]!.frame,
      worstSkip: worstSkipBetween(anchors, first, last),
      fingerprints: run.map(page => page.fingerprint),
    });
    run = [];
  };
  let expected = 1;
  for (const page of pages) {
    if (page.ordinal !== expected) {
      flush();
    }
    run.push(page);
    expected = page.ordinal + 1;
  }
  flush();
  return ranges;
}

function gapsFor(pages: PageEvidence[], faults: PageFault[]): Gap[] {
  const gaps: Gap[] = [];
  for (let index = 0; index < pages.length - 1; index++) {
    const left = pages[index]!;
    const right = pages[index + 1]!;
    const between = faults.some(fault => fault.ordinal > left.ordinal && fault.ordinal < right.ordinal);
    if (between && right.first > left.last) {
      gaps.push({ afterPage: left.ordinal, first: left.last, last: right.first, frames: right.first - left.last });
    }
  }
  return gaps;
}

function describeEntry(spool: Spool, entry: Entry): FragmentEntry {
  if (entry.health === 'good') {
    const pages = entry.pages ?? [{
      ordinal: 1, first: entry.reel.first, last: entry.reel.first + entry.reel.count,
      baseOffset: 0, start: entry.start, size: entry.size, fingerprint: entry.fingerprint,
      anchors: entry.reel.anchors,
    }];
    return {
      spool: spool.id, depot: spool.depot, lot: spool.lot, ordinal: entry.position,
      state: 'good', reason: null, code: null, ranges: rangesFor(spool, entry, pages), gaps: [], faults: [],
    };
  }
  if (entry.health === 'partial') {
    return {
      spool: spool.id, depot: spool.depot, lot: spool.lot, ordinal: entry.position,
      state: 'partial', reason: entry.reason, code: entry.code,
      ranges: rangesFor(spool, entry, entry.pages), gaps: gapsFor(entry.pages, entry.faults),
      faults: entry.faults.map(fault => ({ ...fault })),
    };
  }
  return {
    spool: spool.id, depot: spool.depot, lot: spool.lot, ordinal: entry.position,
    state: 'broken', reason: entry.reason, code: entry.code, ranges: [], gaps: [], faults: [],
  };
}

export function fragmentReport(raw: Buffer): FragmentReport {
  const spool = scanSpool(raw);
  return {
    spool: spool.id, depot: spool.depot, lot: spool.lot, entryCount: spool.entries.length,
    entries: spool.entries.map(entry => describeEntry(spool, entry)),
  };
}

export function reliableRanges(raw: Buffer): ReliableRange[] {
  return fragmentReport(raw).entries.flatMap(entry => entry.ranges);
}

export function buildReviewModel(raw: Buffer): ReviewModel {
  const spool = scanSpool(raw);
  return {
    spool: spool.id, depot: spool.depot, lot: spool.lot,
    entries: spool.entries.map((entry): SheetEntry => {
      if (entry.health === 'good') {
        const claims: PageClaim[] = entry.pages
          ? entry.pages.map(page => ({
            ordinal: page.ordinal, first: page.first, last: page.last,
            baseOffset: page.baseOffset, fingerprint: page.fingerprint,
          }))
          : [{ ordinal: 1, first: entry.reel.first, last: entry.reel.first + entry.reel.count,
            baseOffset: 0, fingerprint: entry.fingerprint }];
        return { ordinal: entry.position, copy: entry.reel.copy, state: 'good', claims };
      }
      if (entry.health === 'partial') {
        return {
          ordinal: entry.position, copy: entry.header.copy, state: 'partial',
          claims: entry.pages.map(page => ({
            ordinal: page.ordinal, first: page.first, last: page.last,
            baseOffset: page.baseOffset, fingerprint: page.fingerprint,
          })),
        };
      }
      return { ordinal: entry.position, copy: '', state: 'broken', claims: [] };
    }),
  };
}

export function packReviewSheet(raw: Buffer): Buffer {
  const model = buildReviewModel(raw);
  return sealReviewSheet(model);
}

/** Serialize a review model and append its closing summary. */
export function sealReviewSheet(model: ReviewModel): Buffer {
  const claims = model.entries.reduce((sum, entry) => sum + entry.claims.length, 0);
  expect(claims <= MAX_REVIEW_CLAIMS, 'limit', 'review sheet claim budget exceeded');
  const writer = new Sink(MAX_SHEET - 32).write(Buffer.from(REVIEW_MARKER))
    .name(model.depot, 'depot').name(model.lot, 'lot').write(Buffer.from(model.spool, 'hex'))
    .short(model.entries.length);
  for (const entry of model.entries) {
    writer.short(entry.ordinal).name(entry.copy || 'none', 'copy').byte(
      entry.state === 'good' ? 1 : entry.state === 'partial' ? 2 : 0,
    ).short(entry.claims.length);
    for (const claim of entry.claims) {
      writer.short(claim.ordinal).word(claim.first).word(claim.last).word(claim.baseOffset)
        .write(Buffer.from(claim.fingerprint, 'hex'));
    }
  }
  const body = writer.end();
  return Buffer.concat([body, checksum(body)]);
}

function readSheet(raw: Buffer): ReviewModel {
  expect(raw.length <= MAX_SHEET, 'limit', 'review sheet exceeds its byte budget');
  expect(raw.length > 32, 'truncated', 'review sheet has no closing summary');
  const body = raw.subarray(0, -32);
  expect(checksum(body).equals(raw.subarray(-32)), 'integrity', 'review sheet summary differs');
  const cursor = new Cursor(body);
  cursor.marker(REVIEW_MARKER);
  const depot = cursor.name('depot');
  const lot = cursor.name('lot');
  const spool = cursor.take(32).toString('hex');
  const entryCount = cursor.short();
  expect(entryCount > 0 && entryCount <= 96, 'limit', 'review sheet entry count is out of range', cursor.location - 2);
  const entries: SheetEntry[] = [];
  for (let index = 0; index < entryCount; index++) {
    const ordinal = cursor.short();
    const copy = cursor.name('copy');
    const stateTag = cursor.byte();
    const state: Entry['health'] = stateTag === 1 ? 'good' : stateTag === 2 ? 'partial' : 'broken';
    const claimCount = cursor.short();
    expect(claimCount >= 0 && claimCount <= MAX_REVIEW_CLAIMS, 'limit', 'review claim count is out of range', cursor.location - 2);
    const claims: PageClaim[] = [];
    for (let n = 0; n < claimCount; n++) {
      claims.push({
        ordinal: cursor.short(), first: cursor.word(), last: cursor.word(),
        baseOffset: cursor.word(), fingerprint: cursor.take(32).toString('hex'),
      });
    }
    entries.push({ ordinal, copy: copy === 'none' ? '' : copy, state, claims });
  }
  cursor.end();
  return { spool, depot, lot, entries };
}

export interface ClaimResult {
  ordinal: number;
  page: number;
  first: number;
  last: number;
  verified: boolean;
  reason: string | null;
}

export interface SheetVerification {
  sheet: string;
  spool: string;
  depot: string;
  lot: string;
  spoolPresent: boolean;
  verified: boolean;
  results: ClaimResult[];
}

export function verifyReviewSheet(sheet: Buffer, spools: readonly Buffer[]): SheetVerification {
  const model = readSheet(sheet);
  const scanned = new Map<string, Spool>();
  for (const raw of spools) {
    const spool = scanSpool(raw);
    if (!scanned.has(spool.id)) {
      scanned.set(spool.id, spool);
    }
  }
  const live = scanned.get(model.spool);
  const results: ClaimResult[] = [];
  let verified = !!live && live.depot === model.depot && live.lot === model.lot;
  if (live) {
    const byOrdinal = new Map(live.entries.map(entry => [entry.position, entry]));
    for (const claimed of model.entries) {
      const entry = byOrdinal.get(claimed.ordinal);
      const evidence = new Map<number, PageEvidence>();
      if (entry && entry.health !== 'broken') {
        const pages: PageEvidence[] = entry.pages ?? (entry.health === 'good' ? [{
          ordinal: 1, first: entry.reel.first, last: entry.reel.first + entry.reel.count,
          baseOffset: 0, start: entry.start, size: entry.size, fingerprint: entry.fingerprint,
          anchors: entry.reel.anchors,
        }] : []);
        for (const page of pages) {
          evidence.set(page.ordinal, page);
        }
      }
      for (const claim of claimed.claims) {
        const page = evidence.get(claim.ordinal);
        const ok = !!page && page.fingerprint === claim.fingerprint && page.first === claim.first &&
          page.last === claim.last && page.baseOffset === claim.baseOffset;
        if (!ok) {
          verified = false;
        }
        results.push({
          ordinal: claimed.ordinal, page: claim.ordinal, first: claim.first, last: claim.last,
          verified: ok,
          reason: ok ? null : !entry ? 'entry-unavailable' : 'page-evidence-mismatch',
        });
      }
    }
  }
  return {
    sheet: digest(sheet), spool: model.spool, depot: model.depot, lot: model.lot,
    spoolPresent: !!live, verified, results,
  };
}
