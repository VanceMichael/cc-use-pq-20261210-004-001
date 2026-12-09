import { constants } from 'node:fs';
import { lstat, open, rename, realpath, unlink } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { randomUUID } from 'node:crypto';
import { expect } from '../index/fields.js';

export async function fileBytes(path: string, limit: number): Promise<Buffer> {
  const info = await lstat(path);
  expect(info.isFile(),'input','expected a regular file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const start = await file.stat();
    expect(start.isFile() && info.dev === start.dev && info.ino === start.ino,'input','source changed before it could be read');
    expect(start.size <= limit,'limit','file exceeds the current read budget');
    const output = Buffer.alloc(start.size);
    let position = 0;
    while (position < output.length) {
      const { bytesRead } = await file.read(output,position,output.length-position,position);
      expect(bytesRead > 0,'truncated','file ended during inspection',position);
      position += bytesRead;
    }
    const end = await file.stat();
    expect(end.mtimeMs === start.mtimeMs && end.size === start.size,'input','source changed during inspection');
    return output;
  } finally {
    await file.close();
  }
}

export async function jsonFile(path: string, limit = 40000): Promise<unknown> {
  return JSON.parse(new TextDecoder('utf8',{fatal:true}).decode(await fileBytes(path,limit)));
}

export async function safeWrite(path: string, data: Buffer): Promise<void> {
  const directory = await realpath(dirname(resolve(path)));
  const destination = join(directory,basename(path));
  const temp = join(directory,'.spool-'+randomUUID());
  const handle = await open(temp,'wx',0o600);
  try {
    try {
      await handle.writeFile(data);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temp,destination);
  } finally {
    await unlink(temp).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') {
        throw error;
      }
    });
  }
}
