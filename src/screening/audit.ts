import { openBook } from '../archive/session.js';
import { digest, expect, jsonBytes } from '../index/fields.js';
import { openMarks, type Mark, type Pause } from '../index/marks.js';
import { locateFrame, type ScreeningPlan } from './plan.js';

type Issue =
  'before-opening' | 'minute-reversed' | 'frame-reversed' | 'after-end' | 'not-started' |
  'after-finish' | 'already-paused' | 'not-paused' | 'resume-at-other-frame' |
  'locator-missing' | 'signal-mismatch' | 'incorrect-finish' | 'first-cue-missing' | 'missed-reel-opening';

interface Finding {
  number: number;
  frame: number;
  minute: number;
  kind: Mark['kind'];
  accepted: boolean;
  reason: Issue | null;
}

interface SessionState {
  cursor: number;
  minute: number;
  phase: 'ready' | 'running' | 'paused' | 'closed';
  openings: Set<number>;
  consumed: Set<number>;
  pausedAt: Pause | null;
  interruptions: { frame: number; cause: Pause['cause']; from: number; to: number }[];
}

function initial(plan: ScreeningPlan): SessionState {
  return {
    cursor:0,
    minute:plan.minute,
    phase:'ready',
    openings:new Set(plan.reels.map(row=>row.chosen!.first)),
    consumed:new Set(),
    pausedAt:null,
    interruptions:[],
  };
}

function cueReason(plan: ScreeningPlan, frame:number, signal:number): Issue | null {
  const location=locateFrame(plan,frame);
  if (!location.located || location.skip!==0) {
    return 'locator-missing';
  }
  return location.signal===signal?null:'signal-mismatch';
}

function missedBefore(state: SessionState, frame: number): boolean {
  for (const required of state.openings) {
    if (required < frame && !state.consumed.has(required)) {
      return true;
    }
  }
  return false;
}

function launch(state: SessionState, plan: ScreeningPlan, cue: Extract<Mark,{kind:'cue'}>): Issue | null {
  if (state.phase==='paused') {
    return 'already-paused';
  }
  if (state.phase==='ready' && cue.frame!==0) {
    return 'first-cue-missing';
  }
  if (missedBefore(state,cue.frame)) {
    return 'missed-reel-opening';
  }
  const issue=cueReason(plan,cue.frame,cue.signal);
  if (!issue) {
    state.phase='running';
    if (state.openings.has(cue.frame)) {
      state.consumed.add(cue.frame);
    }
  }
  return issue;
}

function pause(state: SessionState, mark: Pause): Issue | null {
  if (state.phase==='paused') {
    return 'already-paused';
  }
  if (state.phase!=='running') {
    return 'not-started';
  }
  if (missedBefore(state,mark.frame)) {
    return 'missed-reel-opening';
  }
  state.pausedAt=mark;
  state.phase='paused';
  return null;
}

function resume(state: SessionState, plan: ScreeningPlan, mark: Extract<Mark,{kind:'resume'}>): Issue | null {
  const pending=state.pausedAt;
  if (!pending || state.phase!=='paused') {
    return 'not-paused';
  }
  if (pending.frame!==mark.frame) {
    return 'resume-at-other-frame';
  }
  const issue=cueReason(plan,mark.frame,mark.signal);
  if (!issue) {
    state.phase='running';
    state.pausedAt=null;
    state.interruptions.push({frame:mark.frame,cause:pending.cause,from:pending.minute,to:mark.minute});
  }
  return issue;
}

function apply(state: SessionState, plan: ScreeningPlan, mark: Mark, ending: number): Issue | null {
  if (mark.minute<plan.minute) {
    return 'before-opening';
  }
  if (mark.minute<state.minute) {
    return 'minute-reversed';
  }
  if (mark.frame<state.cursor) {
    return 'frame-reversed';
  }
  if (state.phase==='closed') {
    return 'after-finish';
  }
  if (mark.kind!=='finish' && mark.frame>=ending) {
    return 'after-end';
  }
  switch (mark.kind) {
    case 'cue':
      return launch(state,plan,mark);
    case 'pause':
      return pause(state,mark);
    case 'resume':
      return resume(state,plan,mark);
    case 'finish':
      if (mark.frame!==ending || state.phase!=='running') {
        return 'incorrect-finish';
      }
      if (missedBefore(state,ending)) {
        return 'missed-reel-opening';
      }
      state.phase='closed';
      return null;
  }
}

export function auditRun(bookFile: Buffer, marksFile: Buffer) {
  const book=openBook(bookFile);
  const evidence=openMarks(marksFile);
  expect(book.order.id===evidence.order && book.room.id===evidence.venue,'policy','observation log belongs to a different opening');
  const plan=book.opening;
  const state=initial(plan);
  const end=plan.reels.at(-1)!.chosen!.last;
  const findings: Finding[]=[];
  for (const [index,mark] of evidence.marks.entries()) {
    const reason=apply(state,plan,mark,end);
    if (!reason) {
      state.cursor=mark.frame;
      state.minute=mark.minute;
    }
    findings.push({number:index+1,kind:mark.kind,frame:mark.frame,minute:mark.minute,accepted:!reason,reason});
  }
  const missing=[...state.openings].filter(frame=>!state.consumed.has(frame)).sort((a,b)=>a-b);
  const report={
    run:evidence.run,
    plan:plan.id,
    marks:evidence.digest,
    state:state.phase,
    finished:state.phase==='closed',
    approved:state.phase==='closed' && findings.every(row=>row.accepted),
    lastAcceptedFrame:state.cursor,
    lastAcceptedMinute:state.minute,
    findings,
    interruptions:state.interruptions,
    missing,
  };
  return {...report,receipt:digest(jsonBytes(report))};
}
