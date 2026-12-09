import { asInteger,asList,asName,asObject,checksum,Cursor,digest,expect,MAX_FRAME,Sink } from './fields.js';

const MAX_PART = 300;
export const MAX_MARKS = 2048;
export const MAX_MARK_FILE = 300_000;

interface AtFrame {
  minute: number;
  frame: number;
}

export interface Cue extends AtFrame {
  kind: 'cue';
  signal: number;
}
export interface Pause extends AtFrame {
  kind: 'pause';
  cause: 'scheduled' | 'technical';
}
export interface Resume extends AtFrame {
  kind: 'resume';
  signal: number;
}
export interface Finish extends AtFrame {
  kind: 'finish';
}
export type Mark = Cue | Pause | Resume | Finish;

export interface Marks {
  venue: string;
  order: string;
  run: string;
  marks: Mark[];
}

function prepareMark(value: unknown): Mark {
  expect(value && typeof value === 'object', 'field','observed mark must be an object');
  const variant = (value as {kind?:unknown}).kind;
  const keys = ['kind','minute','frame'];
  if (variant === 'cue' || variant === 'resume') {
    keys.push('signal');
  } else if (variant === 'pause') {
    keys.push('cause');
  }
  const raw = asObject(value,keys,'observed mark');
  const standard = {
    minute:asInteger(raw.minute,1,0xffffffff,'observation minute'),
    frame:asInteger(raw.frame,0,MAX_FRAME,'projected frame'),
  };
  switch (variant) {
    case 'cue':
    case 'resume':
      return {...standard,kind:variant,signal:asInteger(raw.signal,0,255,'observed signal')};
    case 'pause':
      expect(raw.cause==='scheduled' || raw.cause==='technical','field','unknown interruption type');
      return {...standard,kind:variant,cause:raw.cause};
    case 'finish':
      return {...standard,kind:variant};
    default:
      expect(false,'field','unknown observed mark variant');
  }
}

function parseMarks(input: unknown): Marks {
  const raw=asObject(input,['venue','order','run','marks'],'marks');
  return {
    venue:asName(raw.venue,'venue'),
    order:asName(raw.order,'screening'),
    run:asName(raw.run,'observation run'),
    marks:asList(raw.marks,MAX_MARKS,prepareMark,'observed marks'),
  };
}

function id(mark: Mark): number {
  switch (mark.kind) {
    case 'cue':
      return 1;
    case 'pause':
      return 2;
    case 'resume':
      return 3;
    case 'finish':
      return 4;
  }
}

function packMark(mark: Mark): Buffer {
  const row=new Sink(MAX_PART).byte(id(mark)).word(mark.minute).varint(mark.frame,MAX_FRAME);
  if (mark.kind==='cue' || mark.kind==='resume') {
    row.byte(mark.signal);
  } else if (mark.kind==='pause') {
    row.byte(mark.cause==='technical'?1:0);
  }
  return row.end();
}

function unpackMark(content: Buffer, start: number): Mark {
  const read=new Cursor(content,start);
  const tag=read.byte();
  const minute=read.word();
  const frame=read.varint(MAX_FRAME);
  const header={minute,frame};
  let mark: unknown;
  if (tag===1 || tag===3) {
    mark={...header,kind:tag===1?'cue':'resume',signal:read.byte()};
  } else if (tag===2) {
    const cause=read.byte();
    expect(cause===0 || cause===1,'format','unknown pause code',read.location-1);
    mark={...header,kind:'pause',cause:cause?'technical':'scheduled'};
  } else {
    expect(tag===4,'format','unknown observed mark tag',start);
    mark={...header,kind:'finish'};
  }
  read.end();
  return prepareMark(mark);
}

export function packMarks(input: unknown): Buffer {
  const data=parseMarks(input);
  const writer=new Sink(MAX_MARK_FILE-32).write(Buffer.from('MRK1')).name(data.venue,'venue')
    .name(data.order,'screening').name(data.run,'run').short(data.marks.length);
  for (const mark of data.marks) {
    const body=packMark(mark);
    writer.short(body.length).write(body);
  }
  const body=writer.end();
  return Buffer.concat([body,checksum(body)]);
}

export function openMarks(raw: Buffer): Marks & { digest: string } {
  expect(raw.length<=MAX_MARK_FILE,'limit','marks file exceeds its budget');
  expect(raw.length>32,'truncated','marks file has no closing summary');
  const data=raw.subarray(0,-32);
  expect(checksum(data).equals(raw.subarray(-32)),'integrity','marks file summary differs',data.length);
  const read=new Cursor(data);
  read.marker('MRK1');
  const venue=read.name('venue');
  const order=read.name('screening');
  const run=read.name('run');
  const count=read.short();
  expect(count>0 && count<=MAX_MARKS,'limit','observed mark count is out of range',read.location-2);
  const marks: Mark[]=[];
  for (let n=0;n<count;n++) {
    const size=read.short();
    const start=read.location;
    expect(size>0 && size<=MAX_PART,'limit','mark length is out of range',start);
    marks.push(unpackMark(read.take(size),start));
  }
  read.end();
  return {venue,order,run,marks,digest:digest(raw)};
}
