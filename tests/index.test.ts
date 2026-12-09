import assert from 'node:assert/strict';
import test from 'node:test';
import { checksum, Cursor, IndexError, jsonBytes, MAX_FRAME, Sink } from '../src/index/fields.js';
import { openMarks, packMarks, MAX_MARKS } from '../src/index/marks.js';
import { MAX_ANCHORS, MAX_OFFSET, packReel, parseReel, unpackReel } from '../src/index/reel.js';
import { MAX_ENTRIES, MAX_SPOOL, packSpool, scanSpool } from '../src/index/spool.js';
import { first, marksFile, observations, preferred, second, withBadSecond } from '../examples/catalog.js';

const issue = (code: string) => (error: unknown) => error instanceof IndexError && error.code===code;
const startTable=4+1+'east'.length+1+'primary'.length+2+4;

function marked(raw: Buffer): Buffer {
  const copy=Buffer.from(raw);
  checksum(copy.subarray(0,-32)).copy(copy,copy.length-32);
  return copy;
}

function retable(raw: Buffer, end: number): void {
  checksum(raw.subarray(0,end)).copy(raw,end);
}

test('variable fields at each width boundary use their shortest representation', () => {
  const selected=[0,1,126,127,128,16383,16384,2097151,2097152,MAX_OFFSET];
  const expected=[1,1,1,1,2,2,3,3,4,4];
  for (const [index, value] of selected.entries()) {
    const raw=new Sink(8).varint(value, MAX_OFFSET).end();
    assert.equal(raw.length,expected[index]);
    const read=new Cursor(raw,40);
    assert.equal(read.varint(MAX_OFFSET),value);
    read.end();
    assert.equal(read.location,40+raw.length);
  }
  assert.throws(()=>new Cursor(Buffer.of(0x80,0)).varint(MAX_OFFSET),issue('format'));
  assert.throws(()=>new Cursor(Buffer.of(0x80)).varint(MAX_OFFSET),issue('truncated'));
  assert.throws(()=>new Cursor(Buffer.of(0x80,0x80,0x80,0x80,0)).varint(MAX_OFFSET),issue('limit'));
  assert.throws(()=>new Cursor(Buffer.of(0x81,1)).varint(128),issue('limit'));
});

test('fixed numeric fields and evidence text share exact byte offsets', () => {
  const encoded=new Sink(12).word(0xabcdef).short(0xab).name('west','depot').byte(0xdd).end();
  const cursor=new Cursor(encoded,99);
  assert.equal(cursor.word(),0xabcdef);
  assert.equal(cursor.short(),0xab);
  assert.equal(cursor.name('depot'),'west');
  assert.equal(cursor.byte(),0xdd);
  assert.equal(cursor.location,111);
  assert.throws(()=>cursor.word(),ex=>{
    assert.ok(ex instanceof IndexError);
    assert.equal(ex.code,'truncated');
    assert.equal(ex.offset,111);
    return true;
  });
});

test('reels are canonical at every frame and address checkpoint', () => {
  for (const reel of [first,second]) {
    const bytes=packReel(reel);
    const parsed=unpackReel(bytes);
    assert.deepEqual(parsed,reel);
    assert.deepEqual(packReel(parsed),bytes);
    assert.equal(parsed.first,reel.anchors[0]!.frame);
    assert.equal(parsed.anchors[0]!.offset,0);
    assert.throws(()=>unpackReel(Buffer.concat([bytes,Buffer.of(3)])),issue('format'));
    assert.throws(()=>unpackReel(bytes.subarray(0,-1)),issue('truncated'));
  }
});

test('a locator cannot start outside its reel, repeat position or run into the next reel', () => {
  const both=[...first.anchors];
  assert.throws(()=>parseReel({...first,anchors:[{...both[0],frame:1},...both.slice(1)]}),issue('field'));
  assert.throws(()=>parseReel({...first,anchors:[{...both[0],offset:1},...both.slice(1)]}),issue('field'));
  assert.throws(()=>parseReel({...first,anchors:[both[0],both[0]]}),issue('field'));
  assert.throws(()=>parseReel({...first,anchors:[both[0],{frame:600,offset:800,signal:1}]}),issue('field'));
  assert.throws(()=>parseReel({...first,anchors:[both[0],{frame:599,offset:4800,signal:1}]}),issue('field'));
  assert.throws(()=>parseReel({...first,count:MAX_FRAME+1}),issue('field'));
  assert.throws(()=>parseReel({...first,rate:48}),issue('field'));
  assert.throws(()=>parseReel({...first,anchors:Array(MAX_ANCHORS+1).fill(both[0])}),issue('limit'));
});

test('the spool directory describes disjoint extents with entry-specific fingerprints', () => {
  const bytes=preferred();
  const spool=scanSpool(bytes);
  assert.equal(spool.depot,'east');
  assert.equal(spool.lot,'primary');
  assert.deepEqual(spool.entries.map(row=>row.health),['good','good']);
  const [a,b]=spool.entries;
  assert.ok(a && b);
  assert.equal(a.start,startTable+38*2+32);
  assert.equal(a.start+a.size,b.start);
  assert.equal(b.start+b.size,bytes.length);
  assert.equal(a.fingerprint,checksum(packReel(first)).toString('hex'));
  assert.equal(b.fingerprint,checksum(packReel(second)).toString('hex'));
  assert.equal(spool.id,checksum(bytes).toString('hex'));
});

test('an independently damaged record leaves the next reel readable', () => {
  const bytes=preferred();
  const data=scanSpool(bytes);
  bytes[data.entries[0]!.start+1]!^=4;
  const result=scanSpool(bytes);
  assert.deepEqual(result.entries.map(row=>row.health),['broken','good']);
  const broken=result.entries[0]!;
  assert.equal(broken.health,'broken');
  assert.equal(broken.offset,data.entries[0]!.start);
  assert.equal(broken.code,'integrity');
  assert.deepEqual(result.entries[1],data.entries[1]);
  assert.deepEqual(scanSpool(withBadSecond()).entries.map(row=>row.health),['good','broken']);
});

test('directory integrity and contiguous ranges are checked before scanning reels', () => {
  const original=preferred();
  const tableEnd=startTable+76;
  const wrongHash=Buffer.from(original);
  wrongHash[tableEnd]!^=1;
  assert.throws(()=>scanSpool(wrongHash),issue('integrity'));
  const overlap=Buffer.from(original);
  overlap.writeUInt32BE(0,startTable+38);
  retable(overlap,tableEnd);
  assert.throws(()=>scanSpool(overlap),issue('format'));
  const neverPresent=Buffer.from(original);
  neverPresent.writeUInt16BE(0,startTable+4);
  retable(neverPresent,tableEnd);
  assert.throws(()=>scanSpool(neverPresent),issue('limit'));
  assert.throws(()=>scanSpool(original.subarray(0,-2)),issue('truncated'));
  assert.throws(()=>scanSpool(Buffer.concat([original,Buffer.of(4)])),issue('format'));
  assert.throws(()=>scanSpool(Buffer.alloc(MAX_SPOOL+1)),issue('limit'));
  assert.throws(()=>packSpool({depot:'east',lot:'excess',reels:Array(MAX_ENTRIES+1).fill(first)}),issue('limit'));
});

test('an unknown local variant is isolated even when both summaries are valid', () => {
  const raw=preferred();
  const original=scanSpool(raw);
  const a=original.entries[0]!;
  const kind=a.start+1+first.edition.length+1+first.copy.length+2;
  raw[kind]=255;
  checksum(raw.subarray(a.start,a.start+a.size)).copy(raw,startTable+6);
  retable(raw,startTable+76);
  const detected=scanSpool(raw);
  assert.equal(detected.entries[0]!.health,'broken');
  assert.equal(detected.entries[0]!.fingerprint,checksum(raw.subarray(a.start,a.start+a.size)).toString('hex'));
  assert.deepEqual(detected.entries[1],original.entries[1]);
});

test('deterministic synthetic truncations and single-byte mutations stay bounded', () => {
  const original=preferred();
  for (let at=0; at<original.length; at+=5) {
    assert.throws(()=>scanSpool(original.subarray(0,at)),IndexError);
  }
  const contentStart=scanSpool(original).entries[0]!.start;
  for (let at=0; at<original.length; at+=3) {
    const changed=Buffer.from(original);
    changed[at]!^=0x20;
    if (at<contentStart) {
      assert.throws(()=>scanSpool(changed),IndexError);
    } else {
      const scanned=scanSpool(changed);
      assert.equal(scanned.entries.length,2);
      assert.equal(scanned.entries.filter(row=>row.health==='broken').length,1);
    }
  }
});

test('observation records verify their framing without requiring playback', () => {
  const source=marksFile();
  const data=openMarks(source);
  assert.equal(data.order,'evening');
  assert.equal(data.run,'test-run');
  assert.deepEqual(data.marks,observations());
  assert.equal(data.digest,checksum(source).toString('hex'));
  const damaged=Buffer.from(source);
  damaged[damaged.length-1]!^=1;
  assert.throws(()=>openMarks(damaged),issue('integrity'));
  assert.throws(()=>openMarks(source.subarray(0,21)),issue('truncated'));
  assert.throws(()=>packMarks({venue:data.venue,order:data.order,run:'long',marks:Array(MAX_MARKS+1).fill(data.marks[0])}),issue('limit'));
});

test('a freshly hashed log still rejects unknown actions and oversized entries', () => {
  const raw=marksFile();
  const header=4+1+'river-hall'.length+1+'evening'.length+1+'test-run'.length+2;
  const wrong=Buffer.from(raw);
  wrong[header+2]=42;
  assert.throws(()=>openMarks(marked(wrong)),issue('format'));
  const large=Buffer.from(raw);
  large.writeUInt16BE(400,header);
  assert.throws(()=>openMarks(marked(large)),issue('limit'));
  const trailing=Buffer.concat([raw.subarray(0,-32),Buffer.of(2),Buffer.alloc(32)]);
  assert.throws(()=>openMarks(marked(trailing)),issue('format'));
  assert.deepEqual(jsonBytes({b:2,a:{d:'two',c:'one'}}),Buffer.from('{"a":{"c":"one","d":"two"},"b":2}'));
});
