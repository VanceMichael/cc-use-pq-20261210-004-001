import type { Reel } from '../src/index/reel.js';
import { packSpool, scanSpool } from '../src/index/spool.js';
import { packMarks, type Mark } from '../src/index/marks.js';
import type { ProjectionRoom,ScreeningOrder } from '../src/venue/contract.js';

export const order: ScreeningOrder = {
  id:'evening',venue:'river-hall',edition:'tour-cut',format:'wide',rate:24,earliest:300,latest:329,
  windows:[
    {id:'opening',first:0,last:600,openSignal:38},
    {id:'closing',first:600,last:960,openSignal:50},
  ],
};
export const room: ProjectionRoom = {
  id:'river-hall',depot:['east','west'],formats:['wide'],rates:[24],maxReelBytes:5000,maxSeekFrames:199,mirrorAllowed:true,
};
export const first: Reel = {
  edition:order.edition,copy:'main-a',ordinal:1,kind:'projection',format:order.format,rate:order.rate,
  first:0,count:600,bytes:4800,
  anchors:[{frame:0,offset:0,signal:38},{frame:200,offset:1600,signal:42},{frame:400,offset:3200,signal:47}],
};
export const second: Reel = {
  edition:order.edition,copy:'main-b',ordinal:2,kind:'projection',format:order.format,rate:order.rate,
  first:600,count:360,bytes:2900,
  anchors:[{frame:600,offset:0,signal:50},{frame:780,offset:1450,signal:60}],
};
export const mirror: Reel = {
  ...second,copy:'spare-b',kind:'mirror',bytes:2600,
  anchors:[{frame:600,offset:0,signal:50},{frame:780,offset:1300,signal:60}],
};
export const spool = (depot:string,lot:string,...reels:Reel[]) => packSpool({depot,lot,reels});
export const preferred = () => spool('east','primary',first,second);
export const spare = () => spool('west','reserve',mirror);
export const allInputs = () => [preferred(),spare()];

export function withBadSecond(): Buffer {
  const bytes=preferred();
  const slot=scanSpool(bytes).entries[1]!;
  bytes[slot.start+slot.size-1]! ^= 1;
  return bytes;
}

/** A paged reel: three independently checksummed locator pages. */
export const pagedFirst = {
  edition:order.edition,copy:'paged-a',ordinal:1,kind:'projection' as const,format:order.format,rate:order.rate,
  first:0,count:600,bytes:4800,
  pages:[
    {ordinal:1,first:0,last:200,baseOffset:0,
      anchors:[{frame:0,offset:0,signal:38},{frame:100,offset:800,signal:39}]},
    {ordinal:2,first:200,last:400,baseOffset:1600,
      anchors:[{frame:200,offset:1600,signal:42},{frame:300,offset:2400,signal:45}]},
    {ordinal:3,first:400,last:600,baseOffset:3200,
      anchors:[{frame:400,offset:3200,signal:47},{frame:500,offset:4000,signal:48}]},
  ],
};

export const pagedSpool = () => packSpool({depot:'east',lot:'paged',reels:[pagedFirst,second]});

export function withDamagedMiddlePage(): Buffer {
  const bytes=pagedSpool();
  const entry=scanSpool(bytes).entries[0]!;
  // Flip one byte inside the second locator page payload, leaving its neighbours intact.
  if (entry.health!=='good' || !entry.pages) {
    throw new Error('fixture needs a healthy paged reel');
  }
  bytes[entry.pages[1]!.start+2]! ^= 1;
  return bytes;
}

export function observations(): Mark[] {
  return [
    {kind:'cue',frame:0,minute:310,signal:38},
    {kind:'pause',frame:200,minute:312,cause:'technical'},
    {kind:'resume',frame:200,minute:313,signal:42},
    {kind:'cue',frame:600,minute:316,signal:50},
    {kind:'cue',frame:780,minute:317,signal:60},
    {kind:'finish',frame:960,minute:320},
  ];
}

export const marksFile = (marks = observations()): Buffer => packMarks({venue:room.id,order:order.id,run:'test-run',marks});
