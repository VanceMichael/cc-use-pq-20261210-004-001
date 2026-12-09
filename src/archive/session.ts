import { asInteger,asList,checksum,Cursor,digest,expect,jsonBytes,Sink } from '../index/fields.js';
import { MAX_SPOOL } from '../index/spool.js';
import { roomOf,screeningOf,type ProjectionRoom,type ScreeningOrder } from '../venue/contract.js';
import { RECEIPT_LIMIT,SPOOL_LIMIT } from '../screening/intake.js';
import { prepareScreening } from '../screening/plan.js';

const METADATA_LIMIT = 40000;
export const MAX_BOOK = RECEIPT_LIMIT + METADATA_LIMIT * 2 + SPOOL_LIMIT * 36 + 1024;

export interface OpeningRequest {
  order: ScreeningOrder;
  room: ProjectionRoom;
  minute: number;
}

function validated(input: OpeningRequest): OpeningRequest {
  return {
    order: screeningOf(input.order),
    room: roomOf(input.room),
    minute: asInteger(input.minute, 1, 0xffffffff, 'opening minute'),
  };
}

function writeMetadata(sink: Sink, model: unknown): void {
  const bytes = jsonBytes(model);
  expect(bytes.length <= METADATA_LIMIT, 'limit', 'opening record metadata is too large');
  sink.word(bytes.length).write(bytes);
}

function readMetadata(cursor: Cursor): unknown {
  const length = cursor.word();
  expect(length <= METADATA_LIMIT, 'limit', 'opening metadata area exceeds its budget', cursor.location - 4);
  const raw = cursor.take(length);
  try {
    const value = JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(raw));
    expect(jsonBytes(value).equals(raw), 'format', 'opening record metadata is not canonical',cursor.location - length);
    return value;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof TypeError) {
      expect(false,'format','opening record metadata cannot be decoded',cursor.location - length);
    }
    throw error;
  }
}

export function freezeOpening(raw: readonly Buffer[], input: OpeningRequest): Buffer {
  const { order,room,minute } = validated(input);
  const sources = asList(raw, SPOOL_LIMIT, source => {
    expect(Buffer.isBuffer(source) && source.byteLength <= MAX_SPOOL,'limit','source spool cannot be preserved');
    return source;
  }, 'archive sources');
  const opening = prepareScreening(sources,order,room,minute);
  expect(opening.approved,'policy','opening has an unresolved window or incompatible venue');
  const writer = new Sink(MAX_BOOK - 32).write(Buffer.from('TOB1')).word(minute);
  writeMetadata(writer,order);
  writeMetadata(writer,room);
  writer.write(Buffer.from(opening.id,'hex')).byte(sources.length);
  for (const source of sources) {
    writer.word(source.length).write(checksum(source)).write(source);
  }
  const body = writer.end();
  return Buffer.concat([body,checksum(body)]);
}

function readSources(cursor: Cursor): Buffer[] {
  const count = cursor.byte();
  expect(count >= 1 && count <= SPOOL_LIMIT,'limit','too many original spools',cursor.location - 1);
  let budget = RECEIPT_LIMIT;
  const output: Buffer[] = [];
  for (let i = 0; i < count; i++) {
    const size = cursor.word();
    expect(size <= budget && size <= MAX_SPOOL,'limit','archived source overruns the remaining budget',cursor.location - 4);
    budget -= size;
    const expected = cursor.take(32);
    const start = cursor.location;
    const segment = cursor.take(size);
    expect(checksum(segment).equals(expected),'integrity','archived source has changed',start);
    output.push(segment);
  }
  return output;
}

export function openBook(pack: Buffer) {
  expect(pack.length <= MAX_BOOK,'limit','opening book exceeds its byte budget');
  expect(pack.length > 32,'truncated','opening book has no summary');
  const body = pack.subarray(0,-32);
  expect(checksum(body).equals(pack.subarray(-32)),'integrity','opening book failed its overall summary', body.length);
  const cursor = new Cursor(body);
  cursor.marker('TOB1');
  const minute = cursor.word();
  const order = screeningOf(readMetadata(cursor));
  const room = roomOf(readMetadata(cursor));
  const id = cursor.take(32).toString('hex');
  const sources = readSources(cursor);
  cursor.end();
  const recalculated = prepareScreening(sources,order,room,minute);
  expect(recalculated.approved && recalculated.id === id,'integrity','previous approval differs from recomputed opening');
  return { verified: true, book: digest(pack), order, room, opening: recalculated };
}
