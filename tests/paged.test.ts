import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checksum, IndexError } from '../src/index/fields.js';
import { packPagedReel, pageEvidence, salvagePagedReel, unpackPagedReel } from '../src/index/paged.js';
import { packSpool, scanSpool } from '../src/index/spool.js';
import { intakeSpools } from '../src/screening/intake.js';
import { prepareScreening } from '../src/screening/plan.js';
import {
  buildReviewModel, fragmentReport, packReviewSheet, reliableRanges, sealReviewSheet, verifyReviewSheet,
} from '../src/screening/fragments.js';
import {
  order, pagedFirst, pagedSpool, preferred, room, withDamagedMiddlePage,
} from '../examples/catalog.js';

const at = 310;

function cli(...args: string[]) {
  return spawnSync(process.execPath, ['dist/src/main.js', ...args], { encoding: 'utf-8' });
}

test('paged reels round-trip through packing and recover the same locators', () => {
  const bytes = packPagedReel(pagedFirst);
  assert.ok(bytes.subarray(0, 4).equals(Buffer.from('TSP1')));
  const reel = unpackPagedReel(bytes);
  assert.deepEqual(reel.anchors, pagedFirst.pages.flatMap(page => page.anchors));
  assert.equal(reel.first, 0);
  assert.equal(reel.count, 600);
  assert.deepEqual(packPagedReel(pagedFirst), bytes);
  const evidence = pageEvidence(bytes, 0);
  assert.deepEqual(evidence.map(page => [page.ordinal, page.first, page.last]),
    [[1, 0, 200], [2, 200, 400], [3, 400, 600]]);
  assert.equal(evidence[0]!.fingerprint, checksum(bytes.subarray(evidence[0]!.start, evidence[0]!.start + evidence[0]!.size)).toString('hex'));
});

test('paged reel specifications reject overlapping, gapped or unanchored pages', () => {
  const badOrder = { ...pagedFirst, pages: [pagedFirst.pages[2], pagedFirst.pages[1], pagedFirst.pages[0]] };
  assert.throws(() => packPagedReel(badOrder), /numbered from one/);
  const gap = { ...pagedFirst, pages: [pagedFirst.pages[0], { ...pagedFirst.pages[1]!, ordinal: 3 }] };
  assert.throws(() => packPagedReel(gap), /numbered from one/);
  const outside = { ...pagedFirst, pages: [{ ...pagedFirst.pages[0]!, last: 700 }, pagedFirst.pages[1]!, pagedFirst.pages[2]!] };
  assert.throws(() => packPagedReel(outside), /outside its reel/);
  const noOpening = { ...pagedFirst, pages: [{ ...pagedFirst.pages[0]!, baseOffset: 5, anchors:
    [{ frame: 0, offset: 5, signal: 38 }, { frame: 100, offset: 800, signal: 39 }] }, pagedFirst.pages[1]!, pagedFirst.pages[2]!] };
  assert.throws(() => packPagedReel(noOpening), /open the reel at address zero/);
});

test('a damaged middle page leaves the two outer pages independently readable', () => {
  const damaged = withDamagedMiddlePage();
  const scanned = scanSpool(damaged);
  assert.equal(scanned.entries[0]!.health, 'partial');
  if (scanned.entries[0]!.health !== 'partial') {
    throw new assert.AssertionError({ message: 'expected partial reel' });
  }
  const partial = scanned.entries[0]!;
  assert.equal(partial.code, 'integrity');
  assert.deepEqual(partial.pages.map(page => page.ordinal), [1, 3]);
  assert.deepEqual(partial.faults.map(fault => fault.ordinal), [2]);
  assert.equal(partial.faults[0]!.code, 'integrity');
  // The neighbouring reel stays fully readable.
  assert.equal(scanned.entries[1]!.health, 'good');
  const healthy = scanSpool(pagedSpool());
  const good = healthy.entries[0]!;
  assert.equal(good.health, 'good');
  assert.deepEqual(good.pages!.map(page => page.ordinal), [1, 2, 3]);
});

test('salvage never merges ranges across the missing page', () => {
  const report = fragmentReport(withDamagedMiddlePage());
  const entry = report.entries[0]!;
  assert.equal(entry.state, 'partial');
  assert.deepEqual(entry.ranges.map(range => [range.first, range.last, range.pages]),
    [[0, 200, [1]], [400, 600, [3]]]);
  assert.deepEqual(entry.gaps, [{ afterPage: 1, first: 200, last: 400, frames: 200 }]);
  // Even with both outer pages readable, the broken middle is not a continuous range.
  assert.equal(entry.ranges.length, 2);
  assert.ok(entry.ranges.every(range => range.fingerprints.length === range.pages.length));
  const all = reliableRanges(withDamagedMiddlePage());
  assert.deepEqual(all.map(range => [range.first, range.last]), [[0, 200], [400, 600], [600, 960]]);
});

test('healthy paged and legacy reels each report a single continuous reliable range', () => {
  const paged = fragmentReport(pagedSpool());
  assert.deepEqual(paged.entries[0]!.ranges.map(range => [range.first, range.last, range.pages]),
    [[0, 600, [1, 2, 3]]]);
  const legacy = fragmentReport(preferred());
  assert.deepEqual(legacy.entries.map(entry => entry.state), ['good', 'good']);
  assert.deepEqual(legacy.entries[0]!.ranges.map(range => [range.first, range.last]), [[0, 600]]);
  assert.equal(legacy.entries[0]!.ranges[0]!.fingerprints[0], scanSpool(preferred()).entries[0]!.fingerprint);
});

test('partial reels cannot back an opening, while a complete replacement still approves', () => {
  // The damaged paged reel covers window one only partially, so the whole opening stays blocked.
  const blocked = prepareScreening([withDamagedMiddlePage()], order, room, at);
  assert.equal(blocked.approved, false);
  assert.equal(blocked.reels[0]!.status, 'missing');
  assert.equal(blocked.issues[0]!.code, 'reel-partial');
  assert.equal(blocked.issues[0]!.pages, 2);
  const intake = intakeSpools([withDamagedMiddlePage()]);
  assert.deepEqual(intake.received.map(hit => hit.reel.copy), ['main-b']);
  // A fully intact copy of the same program still satisfies the full-coverage opening rule.
  const whole = prepareScreening([preferred(), withDamagedMiddlePage()], order, room, at);
  assert.equal(whole.approved, true);
  assert.deepEqual(whole.reels.map(row => row.chosen?.copy), ['main-a', 'main-b']);
});

test('legacy whole-reel spools keep their original broken semantics', () => {
  const bytes = preferred();
  const slot = scanSpool(bytes).entries[0]!;
  bytes[slot.start + 1]! ^= 4;
  const scanned = scanSpool(bytes);
  assert.deepEqual(scanned.entries.map(entry => entry.health), ['broken', 'good']);
});

test('a review sheet certifies independent fragments without the damaged block', () => {
  const damaged = withDamagedMiddlePage();
  const sheet = packReviewSheet(damaged);
  assert.ok(sheet.subarray(0, 4).equals(Buffer.from('TFR1')));
  const verification = verifyReviewSheet(sheet, [damaged]);
  assert.equal(verification.verified, true);
  assert.equal(verification.spoolPresent, true);
  assert.ok(verification.results.every(row => row.verified));
  const certified = verification.results.map(row => [row.first, row.last]);
  assert.deepEqual(certified.filter(([first]) => first < 600), [[0, 200], [400, 600]]);
  assert.ok(certified.some(([first, last]) => first === 600 && last === 960));
  // A sheet whose page summary disagrees with the receiver's surviving page cannot certify it.
  // The sheet itself stays internally sealed; only the embedded page fingerprint is wrong.
  const model = buildReviewModel(damaged);
  const target = model.entries[0]!.claims.find(claim => claim.ordinal === 3)!;
  const last = target.fingerprint.at(-1)!;
  target.fingerprint = target.fingerprint.slice(0, -1) + (last === '0' ? '1' : '0');
  const alteredSheet = sealReviewSheet(model);
  const failed = verifyReviewSheet(alteredSheet, [damaged]);
  assert.equal(failed.verified, false);
  assert.ok(failed.results.some(row => !row.verified && row.reason === 'page-evidence-mismatch'));
});

test('review sheets remain verifiable when the damaged source spool is absent', () => {
  const damaged = withDamagedMiddlePage();
  const sheet = packReviewSheet(damaged);
  const absent = verifyReviewSheet(sheet, [preferred()]);
  assert.equal(absent.spoolPresent, false);
  assert.equal(absent.verified, false);
});

test('salvage refuses a paged blob whose shared header is destroyed', () => {
  const bytes = packPagedReel(pagedFirst);
  bytes[4]! ^= 0x80;
  assert.throws(() => salvagePagedReel(bytes, 0, 0), IndexError);
});

test('damage to the first or last page leaves one surviving fragment, total loss stays broken', () => {
  const build = () => packSpool({ depot: 'east', lot: 'edge', reels: [pagedFirst] });
  const mutate = (ordinal: number): Buffer => {
    const bytes = build();
    const entry = scanSpool(bytes).entries[0]!;
    if (entry.health !== 'good' || !entry.pages) {
      throw new assert.AssertionError({ message: 'fixture needs a healthy paged reel' });
    }
    bytes[entry.pages.find(page => page.ordinal === ordinal)!.start + 2]! ^= 1;
    return bytes;
  };
  const head = fragmentReport(mutate(1));
  assert.deepEqual(head.entries[0]!.ranges.map(range => [range.first, range.last]), [[200, 600]]);
  const tail = fragmentReport(mutate(3));
  assert.deepEqual(tail.entries[0]!.ranges.map(range => [range.first, range.last]), [[0, 400]]);
  const totalLoss = build();
  const healthy = scanSpool(totalLoss).entries[0]!;
  if (healthy.health !== 'good' || !healthy.pages) {
    throw new assert.AssertionError({ message: 'fixture needs a healthy paged reel' });
  }
  for (const page of healthy.pages) {
    totalLoss[page.start + 2]! ^= 1;
  }
  assert.equal(scanSpool(totalLoss).entries[0]!.health, 'broken');
});

test('pack still accepts the legacy whole-reel specification unchanged', () => {
  const legacy = packSpool({ depot: 'east', lot: 'primary', reels: [
    { edition: order.edition, copy: 'legacy-a', ordinal: 1, kind: 'projection', format: order.format,
      rate: order.rate, first: 0, count: 600, bytes: 4800,
      anchors: [{ frame: 0, offset: 0, signal: 38 }] },
  ] });
  const scanned = scanSpool(legacy);
  assert.equal(scanned.entries[0]!.health, 'good');
  if (scanned.entries[0]!.health !== 'good') {
    throw new assert.AssertionError({ message: 'expected good legacy reel' });
  }
  assert.equal(scanned.entries[0]!.reel.copy, 'legacy-a');
});

test('CLI exposes fragments and an independently verifiable review sheet', async () => {
  const parent = await mkdtemp(join(tmpdir(), 'reel-fragments-'));
  try {
    const spoolPath = join(parent, 'damaged.bin');
    const sheetPath = join(parent, 'review.bin');
    await writeFile(spoolPath, withDamagedMiddlePage());
    const fragments = cli('fragments', spoolPath);
    assert.equal(fragments.status, 0, fragments.stderr);
    const report = JSON.parse(fragments.stdout);
    assert.deepEqual(report.entries[0].ranges.map((range: { first: number; last: number }) => [range.first, range.last]),
      [[0, 200], [400, 600]]);
    const review = cli('review', spoolPath, sheetPath);
    assert.equal(review.status, 0, review.stderr);
    const sheet = await readFile(sheetPath);
    const checked = cli('review-verify', sheetPath, spoolPath);
    assert.equal(checked.status, 0, checked.stderr);
    assert.equal(JSON.parse(checked.stdout).verified, true);
    assert.ok(sheet.length > 32);
  } finally {
    await rm(parent, { recursive: true, force: true });
  }
});
