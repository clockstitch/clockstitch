import { appendFileSync, existsSync, lstatSync, readFileSync, renameSync } from 'node:fs';
import { homedir, userInfo } from 'node:os';
import { join } from 'node:path';

const maxBytes = 65536;
const maxFrames = 20;

type Report = {
  name?: unknown;
  message?: unknown;
  stack?: unknown;
  code?: unknown;
  errcode?: unknown;
  cause?: unknown;
};

// Only these files hold code from this app. Any other name could be a path,
// or text inside an error message that looks like a stack frame.
const appFile = /(?:^|[\\/])((?:main|preload|connector|backup-worker)\.cjs|ui\.js)$/;
const sourceFile = /[\\/](src[\\/](?:(?:main|ui)[\\/])?[\w-]+\.tsx?)$/;
const internalFile = /^node:[\w./-]+$/;
// A code identifier, such as "async Service.dispatch" or "new Tracker".
const functionName = /^(?:async )?(?:new )?[\w$#]+(?:\.(?:[\w$#]+|<\w+>))*(?: \[as [\w$#]+\])?$/;

function frame(line: string, names: boolean) {
  const match = /^\s+at (?:(.+?) \()?(.+?):(\d{1,9})(?::(\d{1,9}))?\)?$/.exec(line);
  if (!match) return;
  const [, name, path, row, column] = match;
  let file: string | undefined;
  try {
    const plain = decodeURIComponent(path.replace(/^(?:async |file:\/\/)+/, ''));
    file = internalFile.test(plain)
      ? plain
      : (appFile.exec(plain)?.[1] ?? sourceFile.exec(plain)?.[1].replaceAll('\\', '/'));
  } catch {
    /* An invalid escape cannot come from our own files. */
  }
  const label = names && name && functionName.test(name) ? name + ' ' : '';
  return `    at ${label}(${file ? [file, row, column].filter(Boolean).join(':') : 'other code'})`;
}

// Error messages can contain project names, notes, paths and SQL values, and
// span several lines. Keep only locations in code after the message.
function frames({ stack, message }: Report) {
  if (typeof stack !== 'string') return [];
  const text = typeof message === 'string' ? message : '';
  const at = stack.indexOf(text);
  // V8 writes "Name: message" when the error is created. Something else here
  // means the message changed later, and an old one could still be in the text.
  const known = !!text && at >= 0 && at < 200 && !stack.slice(0, at).includes('\n');
  const empty = !text && /^[\w$.]*(?: \[\w+\])?(?:\n|$)/.test(stack);
  const lines = (known ? stack.slice(at + text.length) : stack).split('\n');
  // The real frames are the last unbroken run.
  let first = lines.length;
  while (first && frame(lines[first - 1], false)) first--;
  return lines
    .slice(first)
    .slice(0, maxFrames)
    .map((line) => frame(line, known || empty)!);
}

function errorName(error: Report) {
  const name =
    typeof error.name === 'string' && /^[A-Z][A-Za-z]{0,40}$/.test(error.name) ? error.name : 'Error';
  const code =
    typeof error.errcode === 'number'
      ? ' SQLITE ' + error.errcode
      : typeof error.code === 'string' && /^[A-Z][A-Z0-9_]{0,40}(?: \d{1,6})?$/.test(error.code)
        ? ' ' + error.code
        : '';
  return name + code;
}

const isReport = (error: unknown): error is Report => typeof error === 'object' && error !== null;

export function describeError(error: unknown) {
  // Someone can throw a plain string, which is as private as a message.
  if (!isReport(error)) return 'Thrown ' + typeof error;
  let text = errorName(error);
  let cause = error.cause;
  for (let depth = 0; isReport(cause) && depth < 3; depth++, cause = cause.cause)
    text += ' caused by ' + errorName(cause);
  return [text, ...frames(error)].join('\n');
}

const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
type Private = { home: string; user: string; dir: string };

// A second barrier. Recorded text should already be free of personal details.
export function scrub(text: string, { home, user, dir }: Private) {
  // Match either separator, doubled as in JSON or encoded as in a URL.
  const anywhere = (path: string) =>
    new RegExp(
      path
        .split(/[\\/]+/)
        .map((part) => `(?:${escape(part)}|${escape(encodeURIComponent(part))})`)
        .join('(?:[\\\\/]+|%5C|%2F)'),
      'gi',
    );
  for (const [path, label] of [
    [dir, '<data folder>'],
    [home, '~'],
  ])
    if (path.length > 3) text = text.replace(anywhere(path), label);
  // Other accounts and home folders that moved.
  text = text.replace(
    /((?:\/|[A-Z]:[\\/]+|\\\\)(?:Users|home|Documents and Settings)[\\/]+)[^\\/\r\n:"'<>|]+/gi,
    '$1<user>',
  );
  if (user) text = text.replace(new RegExp(`(?<![A-Za-z0-9])${escape(user)}(?![A-Za-z0-9])`, 'gi'), '<user>');
  return text;
}

function currentUser() {
  try {
    return userInfo().username;
  } catch {
    // Some managed accounts have no entry to read.
    return '';
  }
}

// A short record of crashes and storage failures on this computer. Nothing is
// ever sent. People can copy it into a bug report themselves.
export class Diagnostics {
  private readonly file: string;
  private readonly hidden: Private;
  constructor(
    dir: string,
    private readonly system: { version: string; os: string },
    hidden: Partial<Private> = {},
  ) {
    this.file = join(dir, 'diagnostics.log');
    this.hidden = { home: homedir(), user: currentUser(), dir, ...hidden };
  }
  // Events are fixed phrases or process categories, never messages or names.
  record(process: string, event: string, detail = '') {
    try {
      if (existsSync(this.file) && lstatSync(this.file).size > maxBytes)
        renameSync(this.file, this.file + '.old');
      const { version, os } = this.system;
      const line = `${new Date().toISOString()} ${event} [${process}, ${version}, ${os}]`;
      appendFileSync(this.file, scrub(line + (detail && '\n  ' + detail), this.hidden) + '\n', {
        mode: 0o600,
      });
    } catch {
      /* Diagnostics are best effort. */
    }
  }
  recordError(process: string, event: string, error: unknown, code?: string) {
    const known =
      isReport(error) && code
        ? { name: error.name, message: error.message, stack: error.stack, code }
        : error;
    this.record(process, event, describeError(known));
  }
  text() {
    const { version, os } = this.system;
    let log = '';
    for (const file of [this.file + '.old', this.file]) {
      try {
        if (lstatSync(file).isFile()) log += readFileSync(file, 'utf8');
      } catch {
        /* Most installations have no failures to list. */
      }
    }
    // Start at a whole record. The newest failures matter most.
    if (log.length > maxBytes) log = log.slice(-maxBytes).replace(/^[^]*?\n(?=\d{4}-)/, '');
    return scrub(
      `Clockstitch ${version}\n${os}\n\n${log.trim() || 'No crashes or storage failures recorded.'}\n`,
      this.hidden,
    );
  }
}
