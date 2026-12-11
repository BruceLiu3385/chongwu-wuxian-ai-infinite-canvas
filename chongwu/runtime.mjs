import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const projectRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const defaultData = existsSync(join(projectRoot, 'chongwu', 'installed.marker'))
  ? join(localAppData, 'ChongwuCanvas', 'data')
  : join(projectRoot, '.chongwu-data');

export const dataDirectory = resolve(projectRoot, process.env.CHONGWU_DATA_DIR || defaultData);
export const gatewayInstance = createHash('sha256')
  .update(`${projectRoot.toLowerCase()}\n${dataDirectory.toLowerCase()}`)
  .digest('hex');
