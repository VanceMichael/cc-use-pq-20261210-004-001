import assert from 'node:assert/strict';
import { scanSpool } from '../src/index/spool.js';
import { fragmentReport, packReviewSheet, verifyReviewSheet } from '../src/screening/fragments.js';
import { prepareScreening } from '../src/screening/plan.js';
import { order, pagedSpool, room, withDamagedMiddlePage } from './catalog.js';

const damaged = withDamagedMiddlePage();
const scanned = scanSpool(damaged);
assert.equal(scanned.entries[0]!.health, 'partial');
assert.deepEqual(scanned.entries[0]!.health === 'partial'
  ? scanned.entries[0]!.pages.map(page => page.ordinal) : [], [1, 3]);

const report = fragmentReport(damaged);
const partial = report.entries[0]!;
assert.deepEqual(partial.ranges.map(range => [range.first, range.last]), [[0, 200], [400, 600]]);
assert.deepEqual(partial.gaps, [{ afterPage: 1, first: 200, last: 400, frames: 200 }]);

// The broken middle page cannot be bridged, so the full-coverage opening stays blocked.
const blocked = prepareScreening([damaged], order, room, 310);
assert.equal(blocked.approved, false);
assert.equal(blocked.issues[0]!.code, 'reel-partial');

// A complete re-delivery still satisfies the original full-coverage opening rule.
assert.equal(prepareScreening([pagedSpool()], order, room, 310).approved, true);

// Independent review material certifies the surviving fragments without the damaged block.
const sheet = packReviewSheet(damaged);
const verification = verifyReviewSheet(sheet, [damaged]);
assert.equal(verification.verified, true);
assert.deepEqual(verification.results.filter(row => row.first < 600).map(row => [row.first, row.last]),
  [[0, 200], [400, 600]]);

console.log(JSON.stringify({
  partialEntry: scanned.entries[0]!.health,
  reliableRanges: partial.ranges.map(range => [range.first, range.last]),
  gap: partial.gaps[0]!,
  openingApproved: blocked.approved,
  reviewVerified: verification.verified,
}));
