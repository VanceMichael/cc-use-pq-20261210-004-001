import { compare,digest,expect,IndexError } from '../index/fields.js';
import type { Reel } from '../index/reel.js';
import { compareSpools,scanSpool,type Spool } from '../index/spool.js';

export const SPOOL_LIMIT = 20;
export const RECEIPT_LIMIT = 8 * 1024 * 1024;
export const CANDIDATE_LIMIT = 960;

export interface Source {
  depot: string;
  lot: string;
  spool: string;
  entry: number;
  offset: number;
  fingerprint: string;
}

export interface Received {
  reel: Reel;
  source: Source;
}

export interface SourceIssue {
  code: 'discarded-spool' | 'retagged-spool' | 'reel-broken' | 'reel-partial' | 'copy-conflict';
  reason: string;
  spool: string;
  depot?: string;
  lot?: string;
  entry?: number;
  offset?: number;
  copy?: string;
  pages?: number;
}

export interface Intake {
  received: Received[];
  issues: SourceIssue[];
  spoolIds: string[];
  duplicates: number;
}

function sourceGroup<T>(items: T[], key: (item: T) => string): Map<string,T[]> {
  const output = new Map<string,T[]>();
  for (const item of items) {
    const id = key(item);
    let values = output.get(id);
    if (!values) {
      values = [];
      output.set(id, values);
    }
    values.push(item);
  }
  return output;
}

function admit(spools: Spool[], issues: SourceIssue[]): Received[] {
  const result: Received[] = [];
  for (const entry of sourceGroup(spools, spool => spool.depot + '/' + spool.lot).values()) {
    if (entry.length !== 1) {
      for (const current of entry) {
        issues.push({ code: 'retagged-spool', reason: 'same depot and lot offer different spools',
          spool: current.id, depot: current.depot, lot: current.lot });
      }
      continue;
    }
    const spool = entry[0]!;
    for (const entry of spool.entries) {
      if (entry.health === 'broken') {
        issues.push({ code: 'reel-broken', reason: entry.reason, spool: spool.id, depot: spool.depot, lot: spool.lot,
          entry: entry.position, offset: entry.offset });
      } else if (entry.health === 'partial') {
        // Surviving pages certify independent frame ranges, but a damaged
        // page can never be bridged, so the reel cannot back a full opening.
        issues.push({ code: 'reel-partial', reason: entry.reason, spool: spool.id, depot: spool.depot, lot: spool.lot,
          entry: entry.position, offset: entry.offset, copy: entry.header.copy, pages: entry.pages.length });
      } else {
        result.push({ reel: entry.reel, source: {
          depot: spool.depot, lot: spool.lot, spool: spool.id,
          entry: entry.position, offset: entry.start, fingerprint: entry.fingerprint,
        } });
      }
    }
  }
  return result;
}

function uniqueCopies(candidates: Received[], issues: SourceIssue[]): Received[] {
  const accepted: Received[] = [];
  for (const group of sourceGroup(candidates, hit => [hit.source.depot, hit.reel.edition, hit.reel.copy].join('/')).values()) {
    const first = group[0]!;
    if (group.every(value => value.source.fingerprint === first.source.fingerprint)) {
      accepted.push(first);
      continue;
    }
    for (const { reel, source } of group) {
      issues.push({ code: 'copy-conflict', reason: 'same copy name describes incompatible reels',
        spool: source.spool, depot: source.depot, lot: source.lot, entry: source.entry,
        copy: reel.copy, offset: source.offset });
    }
  }
  return accepted;
}

export function intakeSpools(raw: readonly Buffer[]): Intake {
  expect(raw.length > 0 && raw.length <= SPOOL_LIMIT, 'limit', 'spool count is outside the intake budget');
  expect(raw.reduce((size, spool) => size + spool.length, 0) <= RECEIPT_LIMIT, 'limit', 'received source bytes exceed the budget');
  const seen = new Set<string>();
  const entries: Spool[] = [];
  const issues: SourceIssue[] = [];
  for (const bytes of raw) {
    const fingerprint = digest(bytes);
    if (seen.has(fingerprint)) {
      continue;
    }
    seen.add(fingerprint);
    try {
      entries.push(scanSpool(bytes));
    } catch (error) {
      if (!(error instanceof IndexError)) {
        throw error;
      }
      issues.push({ code: 'discarded-spool', reason: error.message, spool: fingerprint, offset: error.offset });
    }
  }
  entries.sort(compareSpools);
  const received = uniqueCopies(admit(entries, issues), issues);
  expect(received.length <= CANDIDATE_LIMIT, 'limit', 'candidate budget exceeded');
  issues.sort((a,b) => compare(a.spool,b.spool) || (a.entry ?? 0) - (b.entry ?? 0) || compare(a.code,b.code));
  return { received, issues, spoolIds: [...seen].sort(compare), duplicates: raw.length - seen.size };
}
