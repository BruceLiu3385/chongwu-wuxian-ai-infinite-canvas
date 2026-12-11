import { findExecutable } from './video/storage.mjs';
import { dataDirectory } from './runtime.mjs';

const overrides = { ffmpeg: 'CHONGWU_FFMPEG', ffprobe: 'CHONGWU_FFPROBE' };

export function findMediaExecutable(name) {
  return findExecutable(name, process.env[overrides[name]], dataDirectory);
}
