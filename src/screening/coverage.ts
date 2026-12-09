import { asInteger, expect, MAX_FRAME } from '../index/fields.js';
import { locateFrame, type ScreeningPlan } from './plan.js';

interface CoverageSlice {
  window: string;
  copy: string;
  first: number;
  last: number;
  worstSkip: number;
  startAddress: number;
  lastLocator: number;
}

function covered(plan: ScreeningPlan, first: number, last: number): CoverageSlice[] {
  const ranges: CoverageSlice[]=[];
  for (const {chosen} of plan.reels) {
    if (!chosen || chosen.last<=first || chosen.first>=last) {
      continue;
    }
    const a=Math.max(first,chosen.first);
    const b=Math.min(last,chosen.last);
    const start=locateFrame(plan,a);
    const end=locateFrame(plan,b-1);
    expect(start.located && end.located,'policy','opening does not cover the requested frame extent');
    let latest=start.anchor;
    let worst=start.skip;
    for (const anchor of chosen.anchors) {
      if (anchor.frame<=a || anchor.frame>=b) {
        continue;
      }
      worst=Math.max(worst,anchor.frame-latest-1);
      latest=anchor.frame;
    }
    worst=Math.max(worst,b-latest-1);
    ranges.push({window:chosen.window,copy:chosen.copy,first:a,last:b,worstSkip:worst,
      startAddress:start.address,lastLocator:end.anchor});
  }
  return ranges;
}

export function inspectionRange(plan: ScreeningPlan, first:number, last:number, seekLimit:number) {
  asInteger(first,0,MAX_FRAME-1,'range first frame');
  asInteger(last,first+1,MAX_FRAME,'range end frame');
  asInteger(seekLimit,0,MAX_FRAME,'inspection seek budget');
  const ranges=covered(plan,first,last);
  const coveredFrames=ranges.reduce((sum,r)=>sum+r.last-r.first,0);
  const demand=ranges.reduce((worst,r)=>Math.max(worst,r.worstSkip),0);
  return {
    first,last,coveredFrames,ranges,
    complete:plan.approved && coveredFrames===last-first,
    admissible:plan.approved && coveredFrames===last-first && demand<=seekLimit,
    worstSkip:demand,
  };
}

export function inspectTransitions(plan: ScreeningPlan, context: number) {
  asInteger(context,1,10000,'frames around the changeover');
  if (!plan.approved) {
    return {available:false,changes:[]} as const;
  }
  const changes = [];
  for (let index=1; index<plan.reels.length; index++) {
    const previous=plan.reels[index-1]!.chosen!;
    const following=plan.reels[index]!.chosen!;
    const cut=following.first;
    const left=locateFrame(plan,cut-1);
    const right=locateFrame(plan,cut);
    expect(left.located && right.located,'policy','opening has no verified transition');
    const samples=covered(plan,Math.max(previous.first,cut-context),Math.min(following.last,cut+context));
    changes.push({
      at:cut,
      outgoing:previous.window,
      incoming:following.window,
      lastLocator:left.anchor,
      lastSeek:left.skip,
      nextSignal:right.signal,
      firstAddress:right.address,
      sourceChanged:left.source.spool!==right.source.spool,
      samples,
    });
  }
  return {available:true,changes} as const;
}
