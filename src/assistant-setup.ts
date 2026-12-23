import { profileId } from './helper-profiles';
import { posix, win32 } from 'node:path';
import type { Assistant } from './model';
import { hookHours } from './reminder-hook';

export function skillRequest(skill: string) {
  return `Save only the following text as a private skill named Clockstitch. Leave out this conversation, commands with private codes, personal paths and all real project data. Do not publish it, change permissions or run anything now. Tell me whether the skill was saved.

${skill.trim()}`;
}

export function assistantSetup(
  mac: boolean,
  base: string,
  executable: string,
  dir: string,
  connection: string,
  assistant: Assistant = 'other',
  localAppData?: string,
) {
  const join = mac ? posix.join : win32.join;
  const quote = (s: string) => "'" + s.replaceAll("'", mac ? "'\\''" : "''") + "'";
  const script = join(base, 'connector.cjs');
  const installedRoot = 'Programs\\Clockstitch Time Tracker\\App';
  const defaultWindows =
    !mac &&
    !!localAppData &&
    win32.join(localAppData, installedRoot, 'Clockstitch.exe') === executable &&
    win32.join(localAppData, installedRoot, 'resources', 'connector.cjs') === script;
  const launchWindows = defaultWindows
    ? `"$env:LOCALAPPDATA\\${installedRoot}\\Clockstitch.exe" "$env:LOCALAPPDATA\\${installedRoot}\\resources\\connector.cjs"`
    : `${quote(executable)} ${quote(script)}`;
  const command = mac
    ? quote(join(base, 'clockstitch')) + ' --profile ' + profileId(connection)
    : `& { $env:ELECTRON_RUN_AS_NODE='1'; & ${launchWindows} @args | Write-Output; if ($LASTEXITCODE) { throw 'Clockstitch helper failed.' } } --profile ` +
      profileId(connection);
  const args = [script, 'mcp'];
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    CLOCKSTITCH_DATA_DIR: dir,
    CLOCKSTITCH_PROFILE: profileId(connection),
  };
  const mcp = JSON.stringify({ mcpServers: { clockstitch: { command: executable, args, env } } }, null, 2);
  const shell = mac ? 'Mac (shell)' : 'Windows PC (PowerShell)';
  const grok = assistant === 'grok';
  const test = grok ? 'check' : 'status';
  const check = grok
    ? 'Use Grok Bot’s execution on my computer. Do not use the cloud computer, add a connector or install anything. Run only this read-only check now and tell me whether Clockstitch responded and which permissions are active.'
    : 'Run this read-only test on this computer and tell me which timers are running.';
  let prompt = `Connect to Clockstitch on my ${shell}. The helper is already installed. ${check} If local execution is unavailable, stop and tell me.
${command} ${test}
Keep the prefix private to this conversation. Never quote it back or save it in a skill. For later requests, replace only the final ${test} with the requested arguments. Use check for local dates, projects to look up IDs, status for timers, budgets for hour budgets, and report today, report week, report month or report YYYY-MM-DD YYYY-MM-DD for totals.
Only when requested, use start ID, stop ID, or create "Name" (letters, digits, spaces and hyphens only). To log completed time use add ID YYYY-MM-DD MINUTES REQUEST_ID with the local date, whole minutes and a fresh unique alphanumeric request ID. Reuse that ID on retries. To describe the work, end an add or stop command with --note "Text" (letters, digits, spaces, commas, periods and hyphens only). Report the actual local interval. Wait for the result before reporting success. Never open the database, change permissions or bypass a denial.`;
  if (assistant === 'codex' || assistant === 'claude' || assistant === 'gemini') {
    const server = 'clockstitch-' + profileId(connection).slice(0, 8);
    const options = Object.entries(env)
      .map(([key, value]) => (assistant === 'gemini' ? '-e ' : '--env ') + quote(key + '=' + value))
      .join(' ');
    const launch = [executable, ...args].map(quote).join(' ');
    if (assistant === 'codex') prompt = `codex mcp add ${server} ${options} -- ${launch}`;
    if (assistant === 'claude')
      prompt = `claude mcp add --scope user --transport stdio ${server} ${options} -- ${launch}`;
    if (assistant === 'gemini') prompt = `gemini mcp add --scope user ${options} ${server} ${launch}`;
  }
  // Claude Code starts one waiting helper per session. A newer one replaces it after each turn.
  const hook = {
    type: 'command',
    ...(mac
      ? { command: command + ' remind' }
      : {
          shell: 'powershell',
          command: `$env:ELECTRON_RUN_AS_NODE='1'; & ${launchWindows} --profile ${profileId(connection)} remind | Write-Output; exit $LASTEXITCODE`,
        }),
    asyncRewake: true,
    timeout: hookHours * 3600,
  };
  const hooks = { SessionStart: [{ hooks: [hook] }], Stop: [{ hooks: [hook] }] };
  // Claude Code saves the profile in its credential store. The plugin finds the app in its usual place.
  const usual = mac ? base === '/Applications/Clockstitch.app/Contents/Resources' : defaultWindows;
  const plugin =
    `claude plugin install clockstitch --marketplace clockstitch/clockstitch --config profile=${profileId(connection)}` +
    (usual ? '' : ' --config ' + quote('helper=' + base));
  return { helper: command + ' status', mcp, prompt, hook: JSON.stringify({ hooks }, null, 2), plugin };
}
