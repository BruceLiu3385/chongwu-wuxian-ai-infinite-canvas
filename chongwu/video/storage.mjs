import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';

export class VideoError extends Error {
  constructor(code, message, httpStatus = 400) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export const isId = (id) => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id);

export async function writeRecord(directory, id, value) {
  await mkdir(directory, { recursive: true });
  const destination = join(directory, `${id}.json`);
  const temporary = join(directory, `${id}.${randomUUID()}.tmp`);
  try {
    await writeFile(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}

export async function readRecord(directory, id) {
  return JSON.parse((await readFile(join(directory, `${id}.json`), 'utf8')).replace(/^\uFEFF/, ''));
}

export function findExecutable(name, override, installDirectory) {
  const filename = process.platform === 'win32' ? `${name}.exe` : name;
  const search = (process.env.PATH || '').split(delimiter).filter(Boolean);
  return [override, ...search.map((directory) => join(directory, filename)),
    installDirectory && join(installDirectory, 'tools', filename)]
    .filter(Boolean).find(existsSync) || null;
}

export function safeError(error) {
  return error instanceof VideoError
    ? { code: error.code, message: error.message }
    : { code: 'internal_error', message: '本地视频作业遇到错误。' };
}
