import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import type { Tool } from './model';

// Claude Code still enforces the timeout on a hook that can wake it. Finish a little earlier.
export const hookHours = 24;
const lifetime = (hookHours * 60 - 5) * 60_000;
const retry = 30_000;

export async function commandLine(pid: number, platform = process.platform) {
  // PowerShell can take many seconds to start on a busy computer.
  const options = { windowsHide: true, timeout: 30_000 };
  if (platform !== 'win32')
    return (await promisify(execFile)('/bin/ps', ['-o', 'args=', '-p', String(pid)], options)).stdout;
  const shell = join(
    process.env.SystemRoot ?? 'C:\\Windows',
    'System32',
    'WindowsPowerShell',
    'v1.0',
    'powershell.exe',
  );
  const query = `(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine`;
  return (await promisify(execFile)(shell, ['-NoProfile', '-NonInteractive', '-Command', query], options))
    .stdout;
}

// `claude -p` waits for this hook before it exits, so a long wait would hold up a script.
// Only wait in a session someone can come back to. If that is unclear, leave it to the
// desktop notification. Returns the process to follow.
export async function claudeCode(
  env: NodeJS.ProcessEnv,
  parent: number,
  readCommand: (pid: number) => Promise<string>,
) {
  const pid = Number(env.CLAUDE_PID ?? parent);
  if (!Number.isSafeInteger(pid) || pid < 1) return;
  // Outside Claude Code there is no session to check.
  if (!env.CLAUDECODE && !env.CLAUDE_PID) return pid;
  if (!env.CLAUDE_CODE_ENTRYPOINT || env.CLAUDE_CODE_ENTRYPOINT.startsWith('sdk')) return;
  // A `claude -p` started by another session inherits that session's entry point.
  const command = await readCommand(pid).catch(() => '');
  return !command.trim() || /\s(?:-p|--print)(?=[\s=]|$)/.test(command) ? undefined : pid;
}

function alive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

type Reply = { message?: string; done?: boolean; wait?: number };
// Ask in short requests. They outlast the connection limit, an app restart and a closed app.
export async function waitForReminder(
  ask: (input: Tool) => Promise<unknown>,
  session: number,
  { clock = Date.now, pause = (ms: number): Promise<unknown> => sleep(ms), running = alive } = {},
): Promise<string | undefined> {
  const armed = clock();
  while (running(session) && clock() - armed < lifetime) {
    const { message, done, wait } = await ask({ op: 'remind', session, armed, helper: process.pid }).then(
      (reply) => reply as Reply,
      (): Reply => ({ wait: retry }),
    );
    if (message) return message;
    if (done) return;
    await pause(Math.min(retry, Math.max(1000, wait ?? retry)));
  }
}
