import assert from 'node:assert/strict';
import { freezeOpening,openBook } from '../src/archive/session.js';
import { scanSpool } from '../src/index/spool.js';
import { auditRun } from '../src/screening/audit.js';
import { inspectTransitions } from '../src/screening/coverage.js';
import { locateFrame,prepareScreening } from '../src/screening/plan.js';
import { marksFile,order,room,spare,withBadSecond } from './catalog.js';

const sources=[withBadSecond(),spare()];
const inspection=scanSpool(sources[0]!);
assert.deepEqual(inspection.entries.map(x=>x.health),['good','broken']);
const plan=prepareScreening(sources,order,room,310);
assert.deepEqual(plan.reels.map(x=>x.chosen?.copy),['main-a','spare-b']);
const at=locateFrame(plan,800);
assert.ok(at.located && at.address===1300 && at.skip===20);
const book=freezeOpening(sources,{order,room,minute:310});
const opened=openBook(book);
assert.equal(opened.opening.id,plan.id);
const transitions=inspectTransitions(opened.opening,25);
assert.equal(transitions.changes[0]?.sourceChanged,true);
const observed=auditRun(book,marksFile());
assert.equal(observed.approved,true);
assert.equal(observed.interruptions[0]?.frame,200);
console.log(JSON.stringify({decoded:inspection.entries.map(entry=>entry.health),opening:opened.verified,
  candidates:plan.reels.map(x=>x.chosen?.copy),address:at.address,skip:at.skip,audited:observed.approved}));
