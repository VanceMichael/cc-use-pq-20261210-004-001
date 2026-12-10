import { pathToFileURL } from 'node:url';
import { asInteger,digest,expect,IndexError,MAX_FRAME } from './index/fields.js';
import { MAX_SPOOL,packSpool,scanSpool } from './index/spool.js';
import { roomOf,screeningOf } from './venue/contract.js';
import { RECEIPT_LIMIT,SPOOL_LIMIT } from './screening/intake.js';
import { auditRun } from './screening/audit.js';
import { inspectionRange, inspectTransitions } from './screening/coverage.js';
import { fragmentReport, packReviewSheet, verifyReviewSheet } from './screening/fragments.js';
import { MAX_MARK_FILE, packMarks } from './index/marks.js';
import { locateFrame,prepareScreening } from './screening/plan.js';
import { briefOpening,checkRehearsal,compareRooms } from './screening/rehearsal.js';
import { MAX_BOOK,freezeOpening,openBook } from './archive/session.js';
import { fileBytes,jsonFile,safeWrite } from './archive/files.js';

const commands = [
  'pack SPEC_JSON OUTPUT',
  'scan SPOOL',
  'plan ORDER ROOM MINUTE SPOOL…',
  'seek BOOK FRAME',
  'rehearsal ORDER ROOM MINUTE MARKS_JSON SPOOL…',
  'compare ORDER_A ROOM_A ORDER_B ROOM_B MINUTE SPOOL…',
  'freeze ORDER ROOM MINUTE OUTPUT SPOOL…',
  'verify BOOK',
  'pack-marks MARKS_JSON OUTPUT',
  'audit-run BOOK MARKS_FILE',
  'range BOOK FIRST LAST SEEK_LIMIT',
  'changes BOOK CONTEXT_FRAMES',
  'load-list ORDER ROOM MINUTE SPOOL…',
  'fragments SPOOL',
  'review SPOOL OUTPUT',
  'review-verify SHEET SPOOL…',
];

function integer(raw: string | undefined, max: number, label: string): number {
  expect(raw && /^(0|[1-9][0-9]{0,9})$/.test(raw),'field','invalid ' + label);
  return asInteger(Number(raw),0,max,label);
}

function argument(args: string[], number: number, label: string): string {
  const value = args[number];
  expect(value,'input','missing ' + label);
  return value;
}

function count(args: string[], needed: number): void {
  expect(args.length===needed,'input','wrong number of arguments');
}

async function spools(args: string[]) {
  expect(args.length > 0 && args.length <= SPOOL_LIMIT,'limit','provide one to twenty spools');
  let budget = RECEIPT_LIMIT;
  const data = [];
  for (const path of args) {
    const raw = await fileBytes(path,Math.min(budget,MAX_SPOOL));
    budget -= raw.length;
    data.push(raw);
  }
  return data;
}

export async function execute(command: string | undefined, args: string[]): Promise<unknown> {
  if (command === undefined || command === '--help' || command === 'help') {
    return { commands };
  }
  if (command === 'pack') {
    count(args,2);
    const packed = packSpool(await jsonFile(args[0]!,6 * MAX_SPOOL));
    const spool = scanSpool(packed);
    await safeWrite(args[1]!,packed);
    return { depot:spool.depot,lot:spool.lot,bytes:packed.length,reels:spool.entries.length,id:spool.id };
  }
  if (command === 'pack-marks') {
    count(args,2);
    const marks=packMarks(await jsonFile(args[0]!,MAX_MARK_FILE));
    await safeWrite(args[1]!,marks);
    return {bytes:marks.length};
  }
  if (command === 'audit-run') {
    count(args,2);
    return auditRun(await fileBytes(args[0]!,MAX_BOOK),await fileBytes(args[1]!,MAX_MARK_FILE));
  }
  if (command === 'changes') {
    count(args,2);
    const book=openBook(await fileBytes(args[0]!,MAX_BOOK));
    return inspectTransitions(book.opening,integer(args[1],10000,'context frames'));
  }
  if (command === 'range') {
    count(args,4);
    const book=openBook(await fileBytes(args[0]!,MAX_BOOK));
    return inspectionRange(book.opening,integer(args[1],MAX_FRAME-1,'first'),integer(args[2],MAX_FRAME,'last'),integer(args[3],MAX_FRAME,'seek limit'));
  }
  if (command === 'scan') {
    count(args,1);
    return scanSpool(await fileBytes(args[0]!,MAX_SPOOL));
  }
  if (command === 'fragments') {
    count(args,1);
    return fragmentReport(await fileBytes(args[0]!,MAX_SPOOL));
  }
  if (command === 'review') {
    count(args,2);
    const sheet=packReviewSheet(await fileBytes(args[0]!,MAX_SPOOL));
    await safeWrite(args[1]!,sheet);
    return { bytes:sheet.length, sheet:digest(sheet) };
  }
  if (command === 'review-verify') {
    expect(args.length>=2,'input','wrong number of arguments');
    const sheet=await fileBytes(args[0]!,256*1024);
    return verifyReviewSheet(sheet,await spools(args.slice(1)));
  }
  if (command === 'verify' || command === 'seek') {
    count(args,command === 'seek' ? 2 : 1);
    const book = openBook(await fileBytes(args[0]!,MAX_BOOK));
    return command === 'verify' ? book : locateFrame(book.opening,integer(args[1],MAX_FRAME-1,'frame'));
  }
  expect(['plan','load-list','rehearsal','compare','freeze'].includes(command),'input','unknown command');
  const order = screeningOf(await jsonFile(argument(args,0,'screening order')));
  const room = roomOf(await jsonFile(argument(args,1,'room profile')));
  if (command === 'compare') {
    const second = screeningOf(await jsonFile(argument(args,2,'second screening order')));
    const secondRoom = roomOf(await jsonFile(argument(args,3,'second room profile')));
    const minute = integer(args[4],0xffffffff,'opening minute');
    return compareRooms(await spools(args.slice(5)),order,room,second,secondRoom,minute);
  }
  const minute = integer(args[2],0xffffffff,'opening minute');
  if (command === 'plan' || command === 'load-list') {
    const plan = prepareScreening(await spools(args.slice(3)),order,room,minute);
    return command === 'plan' ? plan : briefOpening(plan);
  }
  if (command === 'rehearsal') {
    const notes = await jsonFile(argument(args,3,'rehearsal marks'));
    return checkRehearsal(await spools(args.slice(4)),order,room,minute,notes);
  }
  const output = argument(args,3,'output');
  const book = freezeOpening(await spools(args.slice(4)),{order,room,minute});
  const verified = openBook(book);
  await safeWrite(output,book);
  return { book:verified.book,order:order.id,room:room.id,opening:verified.opening.id };
}

export async function main(args: string[]): Promise<number> {
  try {
    process.stdout.write(JSON.stringify(await execute(args[0],args.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : 'input failed';
    const detail = error instanceof IndexError ? { code:error.code,offset:error.offset,message } : { code:'input',message };
    process.stderr.write(JSON.stringify(detail)+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
