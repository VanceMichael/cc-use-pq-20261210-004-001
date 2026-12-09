import assert from 'node:assert/strict';
import test from 'node:test';
import { IndexError } from '../src/index/fields.js';
import { intakeSpools,SPOOL_LIMIT,RECEIPT_LIMIT } from '../src/screening/intake.js';
import { inspectTransitions,inspectionRange } from '../src/screening/coverage.js';
import { locateFrame,maximumSeek,prepareScreening } from '../src/screening/plan.js';
import { briefOpening, checkRehearsal, compareRooms } from '../src/screening/rehearsal.js';
import { roomOf,screeningOf } from '../src/venue/contract.js';
import { allInputs,first,mirror,order,preferred,room,second,spare,spool,withBadSecond } from '../examples/catalog.js';

const at=310;
const plan=()=>prepareScreening(allInputs(),order,room,at);

test('window and room descriptions reject missing, extra and duplicate fields',()=>{
  assert.deepEqual(screeningOf(order),order);
  assert.deepEqual(roomOf(room),room);
  assert.throws(()=>screeningOf({...order,latest:299}),IndexError);
  assert.throws(()=>screeningOf({...order,windows:[order.windows[1],order.windows[0]]}),IndexError);
  assert.throws(()=>screeningOf({...order,windows:[order.windows[0],{...order.windows[1],id:'opening'}]}),IndexError);
  assert.throws(()=>roomOf({...room,formats:['wide','wide']}),IndexError);
  assert.throws(()=>roomOf({...room,extra:true}),IndexError);
  assert.throws(()=>roomOf({...room,mirrorAllowed:2}),IndexError);
});

test('same-number intake and repeated content do not depend on arrival order',()=>{
  const base=preferred();
  const backup=spare();
  const good=intakeSpools([base,backup,Buffer.from(base)]);
  assert.equal(good.duplicates,1);
  assert.equal(good.received.length,3);
  assert.equal(good.spoolIds.length,2);
  assert.deepEqual(intakeSpools([backup,base,base]),good);
  const remote=spool('east','primary',{...first,bytes:first.bytes+20});
  const contested=intakeSpools([backup,remote,base]);
  assert.deepEqual(contested.received.map(x=>x.reel.copy),['spare-b']);
  assert.ok(contested.issues.every(x=>x.code==='retagged-spool'));
  assert.equal(contested.issues.length,2);
});

test('a changed copy name record is excluded without excluding other named copies',()=>{
  const a=preferred();
  const conflicting=spool('east','again',{...second,bytes:second.bytes+3});
  const intake=intakeSpools([a,conflicting,spare()]);
  assert.equal(intake.issues.length,2);
  assert.ok(intake.issues.every(x=>x.code==='copy-conflict' && x.copy==='main-b'));
  assert.deepEqual(intake.received.map(x=>x.reel.copy),['main-a','spare-b']);
  const duplicate=spool('east','again',second);
  const equivalent=intakeSpools([a,duplicate]);
  assert.equal(equivalent.received.length,2);
  assert.equal(equivalent.issues.length,0);
});

test('intake refuses oversized workloads and names unrelated malformed sources',()=>{
  assert.throws(()=>intakeSpools([]),IndexError);
  assert.throws(()=>intakeSpools(Array(SPOOL_LIMIT+1).fill(preferred())),IndexError);
  assert.throws(()=>intakeSpools([Buffer.alloc(RECEIPT_LIMIT+1)]),IndexError);
  const bad=preferred().subarray(0,21);
  const issue=intakeSpools([bad,spare()]);
  assert.equal(issue.received.length,1);
  assert.equal(issue.received[0]?.source.depot,'west');
  assert.equal(issue.issues[0]?.code,'discarded-spool');
});

test('the first compatible copy wins only if other compatible evidence agrees',()=>{
  const correct=plan();
  assert.equal(correct.approved,true);
  assert.deepEqual(correct.reels.map(r=>r.chosen?.copy),['main-a','main-b']);
  const divergent={...mirror,anchors:[mirror.anchors[0]!,{...mirror.anchors[1]!,signal:61}]};
  const out=prepareScreening([preferred(),spool('west','second',divergent)],order,room,at);
  assert.equal(out.approved,false);
  assert.equal(out.reels[0]?.status,'ready');
  assert.equal(out.reels[1]?.status,'conflict');
  assert.deepEqual(out.reels[1]?.declined.map(r=>r.reasons),[['conflicting-locators'],['conflicting-locators']]);
  assert.deepEqual(locateFrame(out,780),{located:false,reason:'plan-blocked'});
});

test('a corrupt required copy can use a validated mirror, subject to room policy',()=>{
  const intake=[withBadSecond(),spare()];
  const plan=prepareScreening(intake,order,room,at);
  assert.equal(plan.approved,true);
  assert.equal(plan.issues[0]?.code,'reel-broken');
  assert.equal(plan.reels[1]?.chosen?.copy,'spare-b');
  assert.equal(plan.reels[1]?.chosen?.source.depot,'west');
  const noMirror=prepareScreening(intake,order,{...room,mirrorAllowed:false},at);
  assert.equal(noMirror.approved,false);
  assert.equal(noMirror.reels[1]?.status,'missing');
  assert.deepEqual(noMirror.reels[1]?.declined.map(x=>x.reasons),[['mirror-disabled']]);
});

test('declined reels show edition, coverage, compatibility and room limits independently',()=>{
  const diverted={...second,edition:'old-cut',first:620,count:340,bytes:5100,rate:25 as const,
    anchors:[{frame:620,offset:0,signal:3}]};
  const checked=prepareScreening([spool('east','deviating',first,diverted)],order,room,at);
  const reasons=checked.reels[1]?.declined[0]?.reasons;
  assert.deepEqual(reasons,['wrong-edition','incompatible-picture','coverage','opening-locator','capacity','seek-range']);
  assert.equal(checked.reels[0]?.chosen?.maximumSeek,199);
  const profile=prepareScreening(allInputs(),order,{...room,id:'loft',formats:['scope']},330);
  assert.deepEqual(profile.constraints,['wrong-venue','room-incompatible','outside-opening-window']);
  assert.equal(profile.approved,false);
  assert.equal(prepareScreening(allInputs(),order,room,300).approved,true);
  assert.equal(prepareScreening(allInputs(),order,room,329).approved,true);
});

test('the lookup and range boundaries do not reuse the previous reel at a cut',()=>{
  const opening=plan();
  const before=locateFrame(opening,599);
  const edge=locateFrame(opening,600);
  const after=locateFrame(opening,959);
  assert.ok(before.located && edge.located && after.located);
  assert.equal(before.anchor,400);
  assert.equal(before.skip,199);
  assert.equal(edge.anchor,600);
  assert.equal(edge.address,0);
  assert.equal(edge.signal,50);
  assert.equal(after.anchor,780);
  assert.equal(after.skip,179);
  assert.deepEqual(locateFrame(opening,960),{located:false,reason:'frame-outside-screening'});
  const patch=inspectionRange(opening,590,610,199);
  assert.equal(patch.coveredFrames,20);
  assert.equal(patch.admissible,true);
  assert.equal(patch.ranges.length,2);
  assert.equal(patch.ranges[0]?.startAddress,3200);
  assert.equal(patch.ranges[1]?.startAddress,0);
  assert.equal(inspectionRange(opening,590,610,198).admissible,false);
  assert.equal(inspectionRange(opening,950,981,199).complete,false);
});

test('transition records bind their independent sources and local scan distances',()=>{
  const combined=inspectTransitions(plan(),10);
  assert.equal(combined.available,true);
  assert.equal(combined.changes[0]?.at,600);
  assert.equal(combined.changes[0]?.sourceChanged,false);
  const replacement=prepareScreening([withBadSecond(),spare()],order,room,at);
  const changes=inspectTransitions(replacement,15);
  assert.equal(changes.changes[0]?.sourceChanged,true);
  assert.equal(changes.changes[0]?.lastLocator,400);
  assert.equal(changes.changes[0]?.lastSeek,199);
  assert.equal(changes.changes[0]?.nextSignal,50);
  assert.deepEqual(changes.changes[0]?.samples.map(row=>[row.first,row.last]),[[585,600],[600,615]]);
  assert.equal(maximumSeek({...first,anchors:[first.anchors[0]!]}),599);
});

test('room comparison preserves local decisions for the same program',()=>{
  const venue2={...room,id:'hill',depot:['east'],maxReelBytes:4700};
  const other={...order,venue:venue2.id};
  const checked=compareRooms(allInputs(),order,room,other,venue2,at);
  assert.equal(checked.left.approved,true);
  assert.equal(checked.right.approved,false);
  assert.equal(checked.differences.length,1);
  assert.equal(checked.differences[0]?.window,'opening');
  assert.equal(checked.differences[0]?.right?.state,'missing');
  assert.equal(checked.differences[0]?.left?.copy,'main-a');
  assert.throws(()=>compareRooms(allInputs(),order,room,{...other,id:'wrong'},venue2,at),IndexError);
});

test('rehearsal checks require exact opening evidence, even for a seekable frame',()=>{
  const marks=[{frame:0,signal:38},{frame:600,signal:50},{frame:780,signal:60}];
  const success=checkRehearsal(allInputs(),order,room,at,marks);
  assert.equal(success.passed,true);
  assert.deepEqual(success.checks.map(row=>row.outcome),['matches','matches','matches']);
  assert.deepEqual(success.openingsMissed,[]);
  const approximate=checkRehearsal(allInputs(),order,room,at,[{frame:0,signal:38},{frame:601,signal:50}]);
  assert.equal(approximate.passed,false);
  assert.deepEqual(approximate.openingsMissed,['600/50']);
  assert.equal(approximate.checks[1]?.outcome,'no-exact-locator');
  const wrong=checkRehearsal(allInputs(),order,room,at,[{frame:0,signal:39},{frame:600,signal:50}]);
  assert.equal(wrong.checks[0]?.outcome,'different-signal');
  assert.throws(()=>checkRehearsal(allInputs(),order,room,at,[marks[0],marks[0]]),IndexError);
});


test('the loading brief groups selected windows under the actual physical source',()=>{
  const baseline=briefOpening(plan());
  assert.equal(baseline.loadList.length,1);
  assert.deepEqual(baseline.loadList[0]?.reels,[1,2]);
  const revised=briefOpening(prepareScreening([withBadSecond(),spare()],order,room,at));
  assert.deepEqual(revised.loadList.map(x=>[x.depot,x.reels]),[['east',[1]],['west',[2]]]);
  assert.equal(revised.discarded[0]?.reason,'reel-broken');
  const rejected=briefOpening(prepareScreening([withBadSecond()],order,room,at));
  assert.deepEqual(rejected.blockers,[{reel:2,state:'missing'}]);
});
