import { VideoError } from './storage.mjs';

const invalid = () => new VideoError('invalid_subtitles', '字幕格式有误，请核对字幕时间或分隔符。', 422);

function timestamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const parts = [Math.floor(ms / 3_600_000), Math.floor(ms / 60_000) % 60, Math.floor(ms / 1000) % 60];
  return `${parts.map((part) => String(part).padStart(2, '0')).join(':')},${String(ms % 1000).padStart(3, '0')}`;
}

function parseTime(value) {
  const match = /^(\d{1,2}):([0-5]\d):([0-5]\d)[,.](\d{3})$/.exec(value);
  if (!match) throw invalid();
  const [, hours, minutes, seconds, ms] = match.map(Number);
  return hours * 3600 + minutes * 60 + seconds + ms / 1000;
}

export function makeSubtitles(input, durations) {
  const source = input.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  let entries;
  if (input.format === 'chapters') {
    const chunks = source.split(/^[ \t]*---[ \t]*$/m);
    if (chunks.length !== durations.length) throw new VideoError('subtitle_count', '请用独立的 --- 行分隔字幕，让字幕段落数量与视频片段相同。', 422);
    let cursor = 0;
    entries = chunks.map((body, index) => {
      const start = cursor;
      cursor += durations[index];
      return { start, end: cursor, body: body.trim() };
    });
  } else {
    const total = durations.reduce((sum, duration) => sum + duration, 0);
    entries = source.trim().split(/\n[ \t]*\n/).map((block) => {
      const lines = block.split('\n');
      if (/^\d+$/.test(lines[0].trim())) lines.shift();
      const times = /^(\S+)\s+-->\s+(\S+)$/.exec(lines.shift()?.trim() || '');
      if (!times || !lines.length) throw invalid();
      const start = parseTime(times[1]);
      const end = parseTime(times[2]);
      if (end <= start) throw invalid();
      return { start, end: Math.min(end, total), body: lines.join('\n').trim() };
    });
  }
  return entries.filter(({ start, end, body }) => body && end > start).map(({ start, end, body }, index) =>
    `${index + 1}\n${timestamp(start)} --> ${timestamp(end)}\n${body}\n`).join('\n');
}
