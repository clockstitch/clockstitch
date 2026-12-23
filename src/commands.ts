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
  const noted = flag >= 0;
  if (noted && (args.length !== flag + 2 || !['add', 'edit', 'start', 'stop'].includes(args[0])))
    throw Error('Put --note "Text" at the end of an add, edit, start or stop command.');
  const note = noted ? { note: args[flag + 1] } : {};
  if (noted) args = args.slice(0, flag);
  const [op, arg, ...extra] = args;
  if ((op === 'mcp' || op === 'remind') && args.length === 1) return op;
  const dates = op === 'report' && args.length === 3;
  // One-shot commands like status and start do not use the schema library.
  if (['create', 'add', 'edit', 'delete', 'entries'].includes(op) || dates || noted) {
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
        ...note,
      });
    if (op === 'edit' && (args.length === 3 || (args.length === 2 && noted)))
      return toolSchema.parse({
        op,
        entryId: positive(arg),
        ...(args.length === 3 && { minutes: positive(args[2]) }),
        ...note,
      });
    if ((op === 'start' || op === 'stop') && args.length === 2)
      return toolSchema.parse({ op, id: positive(arg), ...note });
    if (dates) return toolSchema.parse({ op, from: arg, to: args[2] });
    if (op === 'entries' && (args.length === 3 || args.length === 4))
      return toolSchema.parse({
        op,
        from: arg,
        to: args[2],
        ...(args.length === 4 && { id: positive(args[3]) }),
      });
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
  else if ((op === 'start' || op === 'stop') && /^[1-9]\d*$/.test(arg) && Number.isSafeInteger(Number(arg)))
    input = { op, id: Number(arg) };
  else
    throw Error(
      'Usage: clockstitch --profile PROFILE check | ping | projects | status | report today | report week | report month | report FROM TO | budgets | entries FROM TO [PROJECT_ID] | create "Name" | start ID [--note "TEXT"] | stop ID [--note "TEXT"] | add ID YYYY-MM-DD MINUTES REQUEST_ID [--note "TEXT"] | edit ENTRY_ID [MINUTES] [--note "TEXT"] | delete ENTRY_ID | import | export | remind | mcp',
    );
  if (extra.length) throw Error('Unexpected arguments.');
  return input;
}
