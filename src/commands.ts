import type { Tool } from './model';
export function bridgeAddress(platform: NodeJS.Platform, suffix: string) {
  return platform === 'win32' ? '\\\\.\\pipe\\Clockstitch-' + suffix : '/tmp/clockstitch-' + suffix + '.sock';
}
export function validAddress(address: unknown): address is string {
  return (
    typeof address === 'string' &&
    /^(\/tmp\/clockstitch-[a-f0-9]{36}\.sock|\\\\\.\\pipe\\Clockstitch-[a-f0-9]{36})$/.test(address)
  );
}
export async function parseCommand(args: string[]): Promise<Tool | 'mcp' | 'remind'> {
  // A flag keeps a second ID or a stray word from being saved as a note.
  const flag = args.indexOf('--note');
  const note = flag < 0 ? undefined : args[flag + 1];
  if (flag >= 0) {
    if (note === undefined || args.length !== flag + 2 || !['add', 'stop'].includes(args[0]))
      throw Error('Put --note "Text" at the end of an add or stop command.');
    args = args.slice(0, flag);
  }
  const [op, arg, ...extra] = args;
  if ((op === 'mcp' || op === 'remind') && args.length === 1) return op;
  // One-shot commands like status and start do not use the schema library.
  if (op === 'create' || op === 'add' || op === 'edit' || op === 'delete' || note !== undefined) {
    const { projectFields, toolSchema } = await import('./validation');
    if (op === 'create' && arg) {
      const name = projectFields.name.parse(arg);
      if (extra.length) throw Error('Unexpected arguments.');
      return { op, name };
    }
    const positive = (value: string) => (/^[1-9]\d*$/.test(value) ? Number(value) : NaN);
    if (op === 'add' && args.length === 5)
      return toolSchema.parse({
        op,
        id: positive(arg),
        date: args[2],
        minutes: positive(args[3]),
        requestId: args[4],
        ...(note !== undefined && { note }),
      });
    if (op === 'stop' && args.length === 2) return toolSchema.parse({ op, id: positive(arg), note });
    if (op === 'edit' && args.length === 3)
      return toolSchema.parse({ op, entryId: positive(arg), minutes: positive(args[2]) });
    if (op === 'delete' && args.length === 2) return toolSchema.parse({ op, entryId: positive(arg) });
  }
  let input: Tool;
  if (
    arg === undefined &&
    (op === 'ping' ||
      op === 'check' ||
      op === 'projects' ||
      op === 'status' ||
      op === 'budgets' ||
      op === 'import' ||
      op === 'export')
  )
    input = { op };
  else if (op === 'report' && ['today', 'week', 'month'].includes(arg))
    input = { op, period: arg as 'today' | 'week' | 'month' };
  else if (op === 'report' && args.length === 3) {
    const { toolSchema } = await import('./validation');
    return toolSchema.parse({ op, from: arg, to: args[2] });
  } else if ((op === 'start' || op === 'stop') && /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg)))
    input = { op, id: Number(arg) };
  else
    throw Error(
      'Usage: clockstitch --profile PROFILE check | ping | projects | status | report today | report week | report month | report YYYY-MM-DD YYYY-MM-DD | budgets | create "Name" | start ID | stop ID [--note "Text"] | add ID YYYY-MM-DD MINUTES REQUEST_ID [--note "Text"] | edit ENTRY_ID MINUTES | delete ENTRY_ID | import | export | remind | mcp',
    );
  if (extra.length) throw Error('Unexpected arguments.');
  return input;
}
