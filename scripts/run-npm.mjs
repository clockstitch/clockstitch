import { spawnSync } from 'node:child_process';

// Pass only fixed text. Windows needs a shell to start npm.cmd.
export const npm = (command, options) =>
  spawnSync('npm ' + command, { shell: true, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...options });
