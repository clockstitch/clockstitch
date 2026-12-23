// Runs npm audit signatures, with one retry because the registry can fail briefly.
// This runs before CI trusts the installed packages, so import only Node modules.
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { npm } from './run-npm.mjs';

export async function retryOnce(run, pause) {
  if (run()) return true;
  await pause();
  return run();
}

if (process.argv[1] && fileURLToPath(import.meta.url) === resolve(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.some((arg) => arg !== '--json')) throw Error('Usage: node scripts/verify-signatures.mjs [--json]');
  const command = ['audit signatures --include=dev', ...args].join(' ');
  const passed = await retryOnce(
    () => npm(command, { stdio: 'inherit' }).status === 0,
    () => {
      console.error('npm signature check failed. Trying once more in 15 seconds.');
      return delay(15_000);
    },
  );
  if (!passed) process.exitCode = 1;
}
