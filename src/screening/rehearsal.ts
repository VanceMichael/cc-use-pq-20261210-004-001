import { asInteger, asList, asObject, compare, digest, expect, jsonBytes, MAX_FRAME } from '../index/fields.js';
import { locateFrame,prepareScreening,type ScreeningPlan } from './plan.js';
import type { ProjectionRoom,ScreeningOrder } from '../venue/contract.js';

interface Mark {
  frame: number;
  signal: number;
}

function markOf(input: unknown): Mark {
  const row = asObject(input,['frame','signal'],'rehearsal mark');
  return {
    frame: asInteger(row.frame,0,MAX_FRAME-1,'sample frame'),
    signal: asInteger(row.signal,0,255,'expected signal'),
  };
}

function sampleIdentity(row: Mark): string {
  return row.frame + '/' + row.signal;
}

export function checkRehearsal(
  inputs: readonly Buffer[],
  order: ScreeningOrder,
  room: ProjectionRoom,
  minute: number,
  notes: unknown,
) {
  const plan = prepareScreening(inputs,order,room,minute);
  const marks = asList(notes,2048,markOf,'rehearsal marks').sort((a,b) => a.frame - b.frame);
  expect(new Set(marks.map(row => row.frame)).size === marks.length,'field','only one observation per rehearsal frame is permitted');
  const checks = marks.map(mark => {
    const located = locateFrame(plan,mark.frame);
    if (!located.located) {
      return { mark, outcome: located.reason, source: null };
    }
    const outcome = located.skip > 0 ? 'no-exact-locator' : located.signal === mark.signal ? 'matches' : 'different-signal';
    return { mark,outcome,source:{ copy:located.copy,frame:located.anchor,spool:located.source.spool,entry:located.source.entry } };
  });
  const required = new Set(order.windows.map(window => sampleIdentity({frame:window.first,signal:window.openSignal})));
  for (const row of checks) {
    if (row.outcome === 'matches') {
      required.delete(sampleIdentity(row.mark));
    }
  }
  const openingsMissed = [...required].sort(compare);
  const report = { plan:plan.id, room:room.id, minute, passed:plan.approved && checks.every(row => row.outcome === 'matches') && !openingsMissed.length,
    checks, openingsMissed };
  return {...report,evidence:digest(jsonBytes(report))};
}

function sourceAt(plan: ScreeningPlan, index: number) {
  const slot = plan.reels[index];
  if (!slot) {
    return null;
  }
  return {
    state:slot.status,
    copy:slot.chosen?.copy ?? null,
    maximumSeek:slot.chosen?.maximumSeek ?? null,
    spool:slot.chosen?.source.spool ?? null,
  };
}

export function compareRooms(
  inputs: readonly Buffer[], orderA: ScreeningOrder, roomA: ProjectionRoom, orderB: ScreeningOrder, roomB: ProjectionRoom, minute: number,
) {
  expect(orderA.id === orderB.id && orderA.edition === orderB.edition && orderA.rate === orderB.rate &&
    orderA.format === orderB.format && jsonBytes(orderA.windows).equals(jsonBytes(orderB.windows)),
    'field','room comparison needs the same screening and reel windows');
  const a = prepareScreening(inputs,orderA,roomA,minute);
  const b = prepareScreening(inputs,orderB,roomB,minute);
  const differences = orderA.windows.flatMap((window,index) => {
    const left = sourceAt(a,index);
    const right = sourceAt(b,index);
    return jsonBytes(left).equals(jsonBytes(right)) ? [] : [{window:window.id,left,right}];
  });
  return { left:{room:a.venue,approved:a.approved,constraints:a.constraints},right:{room:b.venue,approved:b.approved,constraints:b.constraints},differences };
}

export function briefOpening(plan: ScreeningPlan) {
  const ready = plan.reels.filter(slot => slot.status === 'ready');
  const blocked = plan.reels.filter(slot => slot.status !== 'ready');
  const files = new Map<string, { depot: string; lot: string; reels: number[] }>();
  for (const { chosen } of ready) {
    if (!chosen) {
      continue;
    }
    const { depot, lot, spool } = chosen.source;
    const attached = files.get(spool);
    if (attached) {
      attached.reels.push(chosen.ordinal);
    } else {
      files.set(spool, { depot, lot, reels: [chosen.ordinal] });
    }
  }
  return {
    plan: plan.id,
    approved: plan.approved,
    ready: ready.length,
    blockers: blocked.map(slot => ({ reel: slot.ordinal, state: slot.status })),
    constraints: plan.constraints,
    loadList: [...files].map(([spool, data]) => ({ spool, ...data })),
    discarded: plan.issues.map(issue => ({ spool: issue.spool, reason: issue.code })),
  };
}
