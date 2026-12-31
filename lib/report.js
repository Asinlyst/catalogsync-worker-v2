// Worker V2 — what it tells the owner: its last log lines, and when it was off.
import fs from 'node:fs';
import os from 'node:os';

const LINES_MAX = 300;
const CHARS_MAX = 48_000;
const OFF_MS = 5 * 60_000;

/** Nothing leaves this computer that says whose it is or that opens a door. */
export function cleanLine(line, secret = '') {
  let s = String(line || '').slice(0, 400);
  if (secret) s = s.split(secret).join('[key]');
  const home = os.homedir();
  if (home && home.length > 3) s = s.split(home).join('~');
  return s
    .replace(/([A-Za-z]:\\Users\\|\/home\/|\/Users\/)[^\\/\n]+/g, '$1~')
    .replace(/\b[0-9a-f]{40,}\b/gi, '[key]');
}

function readLines(file) {
  try { return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean); } catch { return []; }
}

export function lastLines(logPath, secret = '', max = LINES_MAX) {
  let lines = readLines(logPath);
  if (lines.length < max) lines = [...readLines(`${logPath}.1`), ...lines];
  const out = [];
  let size = 0;
  for (const line of lines.slice(-max).reverse()) {
    const clean = cleanLine(line, secret);
    size += clean.length + 3;
    if (size > CHARS_MAX) break;
    out.push(clean);
  }
  return out.reverse();
}

/** The time of the last line, before this run writes its first. 0 when there is none. */
export function lastSeenAt(logPath) {
  const at = readLines(logPath).slice(-1)[0] || readLines(`${logPath}.1`).slice(-1)[0] || '';
  return Date.parse(at.split(' ')[0]) || 0;
}

/** "WAS_OFF from=… minutes=…", or empty when it was not away for long. */
export function offNote(lastAt, nowMs = Date.now()) {
  if (!(lastAt > 0) || nowMs - lastAt < OFF_MS) return '';
  return `WAS_OFF from=${new Date(lastAt).toISOString()} minutes=${Math.round((nowMs - lastAt) / 60_000)}`;
}
