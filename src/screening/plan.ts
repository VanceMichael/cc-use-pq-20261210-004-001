import { asInteger,compare,digest, jsonBytes } from '../index/fields.js';
import { hasSameReelContent, type Anchor, type Reel } from '../index/reel.js';
import { roomOf,screeningOf,type ProjectionRoom,type ScreeningOrder,type Window } from '../venue/contract.js';
import { intakeSpools,type Received,type Source } from './intake.js';

export interface LocatedReel {
  window: string;
  ordinal: number;
  copy: string;
  kind: Reel['kind'];
  source: Source;
  first: number;
  last: number;
  maximumSeek: number;
  openSignal: number;
  anchors: Anchor[];
}

interface CandidateNote {
  copy: string;
  source: Source;
  reasons: string[];
}

export interface ReelDecision {
  window: string;
  ordinal: number;
  status: 'ready' | 'missing' | 'conflict';
  chosen: LocatedReel | null;
  declined: CandidateNote[];
}

export function maximumSeek(reel: Reel): number {
  let worst = 0;
  let previous = reel.first;
  for (const anchor of reel.anchors) {
    worst = Math.max(worst, anchor.frame - previous - 1);
    previous = anchor.frame;
  }
  return Math.max(worst, reel.first + reel.count - previous - 1);
}

function conditions(hit: Received, order: ScreeningOrder, room: ProjectionRoom, window: Window): string[] {
  const { reel, source } = hit;
  const reasons: string[] = [];
  if (!room.depot.includes(source.depot)) {
    reasons.push('unsupported-depot');
  }
  if (reel.edition !== order.edition) {
    reasons.push('wrong-edition');
  }
  if (reel.format !== order.format || reel.rate !== order.rate) {
    reasons.push('incompatible-picture');
  }
  if (reel.kind === 'mirror' && !room.mirrorAllowed) {
    reasons.push('mirror-disabled');
  }
  if (reel.first !== window.first || reel.first + reel.count !== window.last) {
    reasons.push('coverage');
  }
  if (reel.anchors[0]!.signal !== window.openSignal) {
    reasons.push('opening-locator');
  }
  if (reel.bytes > room.maxReelBytes) {
    reasons.push('capacity');
  }
  if (maximumSeek(reel) > room.maxSeekFrames) {
    reasons.push('seek-range');
  }
  return reasons;
}

function choice(hit: Received, window: Window): LocatedReel {
  const { reel,source } = hit;
  return {
    window: window.id,
    ordinal: reel.ordinal,
    copy: reel.copy,
    kind: reel.kind,
    source,
    first: window.first,
    last: window.last,
    maximumSeek: maximumSeek(reel),
    openSignal: window.openSignal,
    anchors: reel.anchors,
  };
}

function orderCopies(left: Received, right: Received): number {
  return Number(left.reel.kind === 'mirror') - Number(right.reel.kind === 'mirror') ||
     compare(left.source.depot, right.source.depot) ||
     compare(left.reel.copy, right.reel.copy) ||
     compare(left.source.fingerprint, right.source.fingerprint);
}

function decision(
  options: Received[],
  window: Window,
  ordinal: number,
  order: ScreeningOrder,
  room: ProjectionRoom,
): ReelDecision {
  const ready: Received[] = [];
  const declined: CandidateNote[] = [];
  for (const hit of options) {
    const reasons = conditions(hit, order, room, window);
    if (reasons.length) {
      declined.push({ copy: hit.reel.copy, source: hit.source, reasons });
    } else {
      ready.push(hit);
    }
  }
  const candidates = ready.sort(orderCopies);
  const preferred = candidates[0];
  if (!preferred) {
    return { window: window.id, ordinal, status: 'missing', chosen: null, declined };
  }
  if (candidates.some(hit => !hasSameReelContent(preferred.reel,hit.reel))) {
    for (const hit of candidates) {
      declined.push({ copy: hit.reel.copy, source: hit.source, reasons: ['conflicting-locators'] });
    }
    return { window: window.id, ordinal, status: 'conflict', chosen: null, declined };
  }
  return { window: window.id, ordinal, status: 'ready', chosen: choice(preferred, window), declined };
}

function venueConstraints(order: ScreeningOrder, room: ProjectionRoom, minute: number): string[] {
  const result: string[] = [];
  if (order.venue !== room.id) {
    result.push('wrong-venue');
  }
  if (!room.formats.includes(order.format) || !room.rates.includes(order.rate)) {
    result.push('room-incompatible');
  }
  if (minute < order.earliest || minute > order.latest) {
    result.push('outside-opening-window');
  }
  return result;
}

export function prepareScreening(
  inputs: readonly Buffer[],
  requirement: ScreeningOrder,
  profile: ProjectionRoom,
  minute: number,
) {
  const order = screeningOf(requirement);
  const room = roomOf(profile);
  asInteger(minute, 1, 0xffffffff, 'planning minute');
  const { received, issues, spoolIds, duplicates } = intakeSpools(inputs);
  const constraints = venueConstraints(order,room,minute);
  const candidates = new Map<number,Received[]>();
  for (const hit of received) {
    const ordinal = hit.reel.ordinal;
    const group = candidates.get(ordinal);
    if (group) {
      group.push(hit);
    } else {
      candidates.set(ordinal, [hit]);
    }
  }
  const reels = order.windows.map((window,index) => decision(candidates.get(index+1) ?? [],window,index+1,order,room));
  const possible = constraints.length === 0 && reels.every(reel => reel.status === 'ready');
  const flags = { approved: possible, order: order.id, venue: room.id, minute,
    edition: order.edition, constraints, issues, spoolIds, duplicates, reels };
  return { ...flags, id: digest(jsonBytes({ order,room,report:flags })) };
}

export type ScreeningPlan = ReturnType<typeof prepareScreening>;

export function locateFrame(plan: ScreeningPlan, frame: number) {
  asInteger(frame, 0, 16_000_000 - 1, 'frame');
  if (!plan.approved) {
    return { located: false, reason: 'plan-blocked' } as const;
  }
  const reel = plan.reels.find(row => row.chosen && frame >= row.chosen.first && frame < row.chosen.last)?.chosen;
  if (!reel) {
    return { located: false, reason: 'frame-outside-screening' } as const;
  }
  let low = 0;
  let high = reel.anchors.length;
  while (high - low > 1) {
    const middle = (low + high) >>> 1;
    if (reel.anchors[middle]!.frame <= frame) {
      low = middle;
    } else {
      high = middle;
    }
  }
  const anchor = reel.anchors[low]!;
  return {
    located: true, window: reel.window, copy: reel.copy, source: reel.source,
    anchor: anchor.frame, skip: frame - anchor.frame, address: anchor.offset, signal: anchor.signal,
  } as const;
}
