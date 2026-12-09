import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileBytes, safeWrite } from '../src/archive/files.js';
import { freezeOpening, openBook } from '../src/archive/session.js';
import { checksum, IndexError } from '../src/index/fields.js';
import { packMarks } from '../src/index/marks.js';
import { auditRun } from '../src/screening/audit.js';
import { allInputs,marksFile,observations,order,preferred,room,spare,withBadSecond } from '../examples/catalog.js';

const config={order,room,minute:310};
const evidence=()=>freezeOpening(allInputs(),config);
const errors=(code:string)=>(error:unknown)=>error instanceof IndexError && error.code===code;

function afterRewrite(body:Buffer): Buffer {
  checksum(body.subarray(0,-32)).copy(body,body.length-32);
  return body;
}

function cli(...args: string[]) {
  return spawnSync(process.execPath,['dist/src/main.js',...args],{encoding:'utf-8'});
}

test('an opening book reproduces the same accepted reel choices and archive identity',()=>{
  const first=evidence();
  const duplicate=evidence();
  assert.deepEqual(duplicate,first);
  const opened=openBook(first);
  assert.equal(opened.verified,true);
  assert.deepEqual(opened.order,order);
  assert.deepEqual(opened.room,room);
  assert.equal(opened.opening.minute,config.minute);
  assert.equal(opened.opening.approved,true);
  assert.equal(opened.book,checksum(first).toString('hex'));
  assert.deepEqual(opened.opening.reels.map(r=>r.chosen?.copy),['main-a','main-b']);
  const replaced=openBook(freezeOpening([withBadSecond(),spare()],config));
  assert.notEqual(replaced.book,opened.book);
  assert.notEqual(replaced.opening.id,opened.opening.id);
  assert.equal(replaced.opening.reels[1]?.chosen?.copy,'spare-b');
  assert.equal(replaced.opening.issues[0]?.code,'reel-broken');
});

test('the book cannot publish a provisional plan or a room with a different mandate',()=>{
  assert.throws(()=>freezeOpening([withBadSecond()],config),errors('policy'));
  assert.throws(()=>freezeOpening(allInputs(),{...config,minute:341}),errors('policy'));
  assert.throws(()=>freezeOpening(allInputs(),{...config,room:{...room,id:'loft'}}),errors('policy'));
  assert.throws(()=>freezeOpening([],config),errors('limit'));
  const verified=openBook(freezeOpening([preferred()],config));
  assert.equal(verified.opening.reels[1]?.chosen?.copy,'main-b');
});

test('source hashes survive recomputed outer integrity and preserve clear errors',()=>{
  const raw=evidence();
  const original=preferred();
  const index=raw.indexOf(original);
  assert.ok(index>36);
  const changed=Buffer.from(raw);
  changed[index+original.length-1]!^=1;
  assert.throws(()=>openBook(changed),errors('integrity'));
  assert.throws(()=>openBook(afterRewrite(changed)),ex=>{
    assert.ok(ex instanceof IndexError);
    assert.equal(ex.code,'integrity');
    assert.equal(ex.offset,index);
    assert.match(ex.message,/archived source/);
    return true;
  });
  const oversized=Buffer.from(raw);
  oversized.writeUInt32BE(0xffffffff,index-36);
  assert.throws(()=>openBook(afterRewrite(oversized)),errors('limit'));
  assert.throws(()=>openBook(raw.subarray(0,32)),errors('truncated'));
});

test('changing a room limit cannot keep the old approval after fixing the file checksum',()=>{
  const raw=evidence();
  const key=Buffer.from('"maxReelBytes":5000');
  const location=raw.indexOf(key);
  assert.ok(location>0);
  const sameWidth=Buffer.from('"maxReelBytes":4900');
  assert.equal(key.length,sameWidth.length);
  sameWidth.copy(raw,location);
  assert.throws(()=>openBook(afterRewrite(raw)),ex=>{
    assert.ok(ex instanceof IndexError);
    assert.match(ex.message,/previous approval differs/);
    return true;
  });
});

test('an observed run includes openings, a controlled interruption, and its ending',()=>{
  const raw=evidence();
  const m=marksFile();
  const verified=auditRun(raw,m);
  assert.equal(verified.approved,true);
  assert.equal(verified.finished,true);
  assert.equal(verified.state,'closed');
  assert.equal(verified.lastAcceptedFrame,960);
  assert.equal(verified.lastAcceptedMinute,320);
  assert.deepEqual(verified.missing,[]);
  assert.deepEqual(verified.interruptions,[{frame:200,cause:'technical',from:312,to:313}]);
  assert.ok(verified.findings.every(row=>row.reason===null));
  assert.equal(verified.marks,checksum(m).toString('hex'));
  assert.deepEqual(auditRun(raw,m),verified);
});

test('an incorrect resume does not advance playback or certify a report',()=>{
  const steps=observations();
  steps[2]={kind:'resume',frame:400,signal:47,minute:313};
  const inspected=auditRun(evidence(),marksFile(steps));
  assert.equal(inspected.approved,false);
  assert.equal(inspected.state,'paused');
  assert.equal(inspected.lastAcceptedFrame,200);
  assert.equal(inspected.lastAcceptedMinute,312);
  assert.equal(inspected.findings[2]?.reason,'resume-at-other-frame');
  assert.deepEqual(inspected.missing,[600]);
  const fixed=observations();
  fixed[2]={kind:'resume',frame:200,signal:0,minute:313};
  assert.equal(auditRun(evidence(),marksFile(fixed)).findings[2]?.reason,'signal-mismatch');
});

test('a skipped opening cannot be turned into an ending even with a later valid cue',()=>{
  const steps=observations().filter(row=>row.frame!==600);
  const seen=auditRun(evidence(),marksFile(steps));
  assert.equal(seen.finished,false);
  assert.equal(seen.findings[3]?.reason,'missed-reel-opening');
  assert.equal(seen.findings[4]?.reason,'missed-reel-opening');
  assert.equal(seen.lastAcceptedFrame,200);
  const bad=packMarks({venue:'wrong',order:order.id,run:'other',marks:observations()});
  assert.throws(()=>auditRun(evidence(),bad),errors('policy'));
});

test('timestamp and position regressions remain separate diagnosable events',()=>{
  const list=observations();
  list.splice(2,0,{kind:'resume',frame:200,signal:42,minute:311});
  list.splice(4,0,{kind:'cue',frame:0,signal:38,minute:315});
  list.push({kind:'cue',frame:960,signal:38,minute:325});
  const seen=auditRun(evidence(),marksFile(list));
  assert.equal(seen.approved,false);
  assert.equal(seen.finished,true);
  assert.deepEqual(seen.findings.filter(row=>!row.accepted).map(row=>row.reason),['minute-reversed','frame-reversed','after-finish']);
  assert.equal(seen.interruptions.length,1);
});

test('local bounded reads reject links, directories and oversized documents',async()=>{
  const parent=await mkdtemp(join(tmpdir(),'reel-source-'));
  try {
    const regular=join(parent,'regular');
    const link=join(parent,'link');
    await writeFile(regular,Buffer.of(1,2,3));
    await symlink(regular,link);
    assert.deepEqual(await fileBytes(regular,3),Buffer.of(1,2,3));
    await assert.rejects(fileBytes(regular,2),errors('limit'));
    await assert.rejects(fileBytes(link,3),errors('input'));
    await assert.rejects(fileBytes(parent,3),errors('input'));
    await assert.rejects(fileBytes(join(parent,'missing'),3),{code:'ENOENT'});
  } finally {
    await rm(parent,{recursive:true,force:true});
  }
});

test('CLI can re-open a published book independently after the source files are removed',async()=>{
  const parent=await mkdtemp(join(tmpdir(),'reel-opening-'));
  try {
    const a=join(parent,'required.json');
    const profile=join(parent,'profile.json');
    const source=join(parent,'source.bin');
    const summary=join(parent,'opening.bin');
    await writeFile(a,JSON.stringify(order));
    await writeFile(profile,JSON.stringify(room));
    await writeFile(source,preferred());
    const staged=cli('freeze',a,profile,'310',summary,source);
    assert.equal(staged.status,0,staged.stderr);
    const prior=await readFile(summary);
    const refused=cli('freeze',a,profile,'299',summary,source);
    assert.equal(refused.status,1);
    assert.equal(JSON.parse(refused.stderr).code,'policy');
    assert.deepEqual(await readFile(summary),prior);
    await rm(a);
    await rm(profile);
    await rm(source);
    const open=cli('verify',summary);
    assert.equal(open.status,0,open.stderr);
    assert.equal(JSON.parse(open.stdout).opened,undefined);
    assert.equal(JSON.parse(open.stdout).opening.id,JSON.parse(staged.stdout).opening);
    const seek=cli('seek',summary,'600');
    assert.equal(seek.status,0,seek.stderr);
    assert.equal(JSON.parse(seek.stdout).copy,'main-b');
    assert.equal(JSON.parse(seek.stdout).address,0);
    const range=cli('range',summary,'596','604','200');
    assert.equal(range.status,0,range.stderr);
    assert.equal(JSON.parse(range.stdout).admissible,true);
    assert.deepEqual(await readdir(parent),['opening.bin']);
  } finally {
    await rm(parent,{recursive:true,force:true});
  }
});

test('atomic publication leaves no partial books when destination fails',async()=>{
  const parent=await mkdtemp(join(tmpdir(),'reel-output-'));
  try {
    const book=join(parent,'opening');
    await safeWrite(book,evidence());
    const first=await readFile(book);
    await assert.rejects(safeWrite(parent,Buffer.of(1)));
    assert.deepEqual(await readdir(parent),['opening']);
    assert.deepEqual(await readFile(book),first);
    await safeWrite(book,Buffer.of(2));
    assert.deepEqual(await readFile(book),Buffer.of(2));
  } finally {
    await rm(parent,{recursive:true,force:true});
  }
});
