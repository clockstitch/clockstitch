import { useEffect, useRef, useState, type ReactNode } from 'react';
import {
  Check,
  ChevronLeft,
  Copy,
  Plus,
  MessagesSquare,
  ShieldCheck,
  Undo2,
  Link2Off,
  Clock3,
  FolderPlus,
  Play,
  Square,
  Pencil,
  Trash2,
  ExternalLink,
} from 'lucide-react';
import {
  assistants,
  projectKey,
  type Assistant,
  type Activity,
  type Client,
  type ClientAccess,
  type ActivityPage,
  type InstallResult,
  type UndoPlan,
  dayStart,
  routineLimits,
} from '../model';
import { dateFormatter, Heading, api, local, span, type UI } from './shared';
import { Dialog } from './Dialogs';
import { DateTimeInput } from './TimeInput';

function CopyButton({
  k,
  client,
  children,
  primary = k === 'prompt',
}: {
  primary?: boolean;
  k: 'helper' | 'prompt' | 'mcp' | 'skill' | 'hook' | 'plugin';
  client: number;
  children: ReactNode;
}) {
  const [result, setResult] = useState('');
  async function copy() {
    try {
      await api.copy(k, client);
      setResult('Copied');
    } catch {
      setResult('Copy failed. Try again.');
    }
    setTimeout(() => setResult(''), 2200);
  }
  return (
    <button
      className={primary ? 'primary' : 'outline'}
      autoFocus={primary && k === 'prompt'}
      aria-live="polite"
      onClick={() => void copy()}
    >
      {result === 'Copied' ? <Check /> : <Copy />}
      {result || children}
    </button>
  );
}
function TestHelper({ id }: { id: number }) {
  const [result, setResult] = useState('');
  async function test() {
    setResult('Testing…');
    try {
      await api.checkHelper(id);
      setResult('The local helper is working. Ask your assistant to check the connection.');
    } catch {
      setResult('Could not reach the local helper. Reopen Clockstitch and try again.');
    }
  }
  return (
    <>
      <div className="row">
        <button className="outline" disabled={result === 'Testing…'} onClick={() => void test()}>
          Test local helper
        </button>
      </div>
      <p role="status">{result}</p>
    </>
  );
}

function GrokSetup({ client, project }: { client: Client; project?: string }) {
  return (
    <div className="assistant-help">
      <h2>{client.connected ? 'Try it in Grok Bot' : 'Finish setup in Grok Bot'}</h2>
      {client.connected ? (
        <>
          <p>
            {client.access === 'read' ? (
              'Ask “How much time did I log this week?” This connection can only read data.'
            ) : project ? (
              <>
                Try asking “Add 30 minutes to {project} for yesterday.” Check the result in{' '}
                <strong>Recent activity</strong>.
              </>
            ) : (
              'Start with “Create a project called Studio.” Then ask “Add 30 minutes to Studio for yesterday.”'
            )}
          </p>
          <p>Grok Bot may still ask to run a command even when Clockstitch allows routine changes.</p>
          <p>
            To reuse the steps, paste this second message into the same chat. It asks Grok Bot to save a
            private skill without your connection details. Your other bots can use that skill too.
          </p>
          <div className="row">
            <CopyButton k="skill" client={client.id} primary>
              Copy skill instructions
            </CopyButton>
          </div>
          <details>
            <summary>Need the setup message again?</summary>
            <p>Paste it in a private chat with the same bot. It uses this computer’s local profile.</p>
            <div className="row">
              <CopyButton k="prompt" client={client.id} primary={false}>
                Copy Grok Bot setup
              </CopyButton>
            </div>
          </details>
        </>
      ) : (
        <>
          <p>
            Open Grok Bot on this computer. Paste the message into a private chat with the bot you want to
            use. Your connection code stays on this computer.
          </p>
          <div className="row">
            <CopyButton k="prompt" client={client.id}>
              Copy Grok Bot setup
            </CopyButton>
          </div>
          <p>
            Review the command and choose <strong>Allow once</strong> to check the connection. Keep
            Clockstitch open. You’ll see “Connected this session” above when it works.
          </p>
        </>
      )}
      <details>
        <summary>Local commands and permissions</summary>
        <p>
          In Grok Bot, go to Settings → Computer → Your computer. Choose <strong>Ask every time</strong> for
          local execution. “Always allow” applies to all your bots.
        </p>
        <p>
          Grok Bot’s command connector runs in the cloud. Use the setup message here to run the included
          helper on this computer. Clockstitch’s permission controls only what the helper can change.
        </p>
        <TestHelper id={client.id} />
      </details>
    </div>
  );
}

// These apps can receive the setup directly. Each one shows it for review.
const installs = {
  claudeDesktop:
    'Clockstitch creates a small extension for this connection and opens it. Claude Desktop shows what it adds and asks before installing.',
  cursor:
    'Clockstitch opens Cursor with this connection filled in. Cursor shows the server and asks before adding it.',
  vscode:
    'Clockstitch opens VS Code with this connection filled in. VS Code shows the server and asks before adding it.',
};
const canInstall = (assistant: Assistant): assistant is keyof typeof installs =>
  Object.hasOwn(installs, assistant);
function InstallApp({ client, assistant }: { client: Client; assistant: keyof typeof installs }) {
  const [result, setResult] = useState<InstallResult | 'working'>();
  const app = assistants[assistant];
  async function install() {
    setResult('working');
    setResult(await api.installAssistant(client.id).catch(() => 'failed' as const));
  }
  return (
    <>
      <p>{installs[assistant]} Clockstitch does not change that app’s settings itself.</p>
      <div className="row">
        <button className="primary" autoFocus disabled={result === 'working'} onClick={() => void install()}>
          <ExternalLink />
          Open in {app}
        </button>
      </div>
      <p role="status">
        {result === 'opened'
          ? 'Finish the setup in ' + app + '.'
          : result === 'folder'
            ? 'Clockstitch opened the folder with the extension file. In Claude Desktop, go to Settings → Extensions → Advanced settings → Install Extension and choose it.'
            : result === 'failed'
              ? 'Could not open ' + app + '. Check that it is installed, or copy the MCP config below.'
              : ''}
      </p>
    </>
  );
}

function WakeClaude({ ui, client }: { ui: UI; client: Client }) {
  return (
    <details>
      <summary>Wake Claude about long timers</summary>
      <p>
        When a timer passes your limit, Claude checks whether the work is still going on. It carries on, or
        stops the timer with a note using the permissions you chose. Each reminder is a short turn that counts
        toward your Claude usage.
      </p>
      {!ui.state.reminder && (
        <p>
          Long timer reminders are off.{' '}
          <button className="tlink" onClick={() => ui.go('settings')}>
            Turn them on in Settings
          </button>
        </p>
      )}
      <p>
        Install the Clockstitch plugin with this command, using the same terminal as before. Then start a new
        Claude Code session. The plugin waits in the background while a session is open, and one session gets
        each reminder. The command is private to this connection.
      </p>
      <div className="row">
        <CopyButton k="plugin" client={client.id}>
          Copy plugin command
        </CopyButton>
      </div>
      <p>
        If you’d rather not use a plugin, add the hook to <code>~/.claude/settings.json</code> yourself and
        keep any hooks you already have. You only need one of them.
      </p>
      <div className="row">
        <CopyButton k="hook" client={client.id}>
          Copy Claude Code hook
        </CopyButton>
      </div>
    </details>
  );
}

function Instructions({ ui, client, project }: { ui: UI; client: Client; project?: string }) {
  const assistant = client.assistant ?? 'other';
  if (assistant === 'grok') return <GrokSetup client={client} project={project} />;
  const app = canInstall(assistant);
  const cli = !app && assistant !== 'other';
  return (
    <div className="assistant-help">
      <h2>
        {cli || app
          ? 'Connect with ' + assistants[assistant]
          : client.connected
            ? 'Connection instructions'
            : 'Finish setup in your assistant'}
      </h2>
      {canInstall(assistant) ? (
        <InstallApp client={client} assistant={assistant} />
      ) : cli ? (
        <p>
          With {assistants[assistant]} installed, run this command in PowerShell on Windows or Terminal on
          Mac. It adds a local MCP server for your user account. Keep the command and your shell history
          private.
        </p>
      ) : (
        <p>
          Copy the instructions and paste them into a private chat with {client.name}. The helper uses this
          connection’s local profile. Share it only with this assistant.
        </p>
      )}
      {!app && (
        <div className="row">
          <CopyButton k="prompt" client={client.id}>
            {cli ? 'Copy install command' : 'Copy setup instructions'}
          </CopyButton>
        </div>
      )}
      <p>
        {client.connected
          ? 'This assistant has reached Clockstitch. Try asking “How much time did I log this week?”'
          : cli || app
            ? 'Restart your assistant and ask “Which Clockstitch timers are running?” Look for “Connected this session” above.'
            : 'Your assistant will check which timers are running. Look for “Connected” above to confirm it worked.'}
      </p>
      {assistant === 'claude' && <WakeClaude ui={ui} client={client} />}
      <details>
        <summary>Can’t connect?</summary>
        <p>
          Keep Clockstitch open and let your assistant run the command on this computer. An assistant that
          runs only in the cloud can’t reach it. If your app offers local MCP servers, use the configuration
          below.
        </p>
        <TestHelper id={client.id} />
      </details>
      <details>
        <summary>Advanced setup with MCP</summary>
        <p>
          Add this configuration to your app’s local MCP servers, keeping any other servers. Restart the app
          and ask “Which timers are running?”
        </p>
        <div className="row">
          <CopyButton k="mcp" client={client.id}>
            Copy MCP config
          </CopyButton>
          <CopyButton k="helper" client={client.id}>
            Copy test command
          </CopyButton>
          <CopyButton k="skill" client={client.id}>
            Copy skill text
          </CopyButton>
        </div>
      </details>
    </div>
  );
}

const verbs = {
  start: 'Started timer',
  stop: 'Stopped timer',
  create: 'Created project',
  add: 'Added time',
  edit: 'Edited time',
  delete: 'Deleted time',
};
const icons = { start: Play, stop: Square, create: FolderPlus, add: Clock3, edit: Pencil, delete: Trash2 };
const stamp = dateFormatter({
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
});
const newest = 30;
// The state always carries the newest changes. Read older ones only when asked,
// and again after a change, because it can decide what can still be undone.
function useOlder(ui: UI, activity: Activity[]) {
  const { revision } = ui.state;
  const [limit, setLimit] = useState(newest);
  const [page, setPage] = useState<ActivityPage>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (limit === newest) return;
    let active = true;
    api.activity(limit).then(
      (next) => {
        if (!active) return;
        setPage(next);
        setFailed(false);
      },
      () => {
        if (active) setFailed(true);
      },
    );
    return () => {
      active = false;
    };
  }, [limit, revision]);
  const last = activity.at(-1)?.id ?? 0;
  return {
    rows: [...activity, ...(page?.rows.filter((row) => row.id < last) ?? [])],
    more: page?.more ?? activity.length >= newest,
    failed,
    show: () => setLimit(limit + 50),
  };
}

const plural = (n: number, one: string, many = one + 's') => n + ' ' + (n === 1 ? one : many);
function undoParts(plan: UndoPlan) {
  return [
    plan.add && plural(plan.add, 'added time entry', 'added time entries'),
    plan.timers && plural(plan.timers, 'finished timer'),
    plan.running && plural(plan.running, 'running timer') + ', including the time so far',
    plan.create && plural(plan.create, 'new project'),
  ].filter((part) => typeof part === 'string');
}
type Origin = { source: string; client: number | null };
function UndoSeveral({ ui, origins, close }: { ui: UI; origins: Origin[]; close: () => void }) {
  const { revision } = ui.state;
  const [opened] = useState(() => Date.now());
  const [chosen, setChosen] = useState(0);
  const [since, setSince] = useState<'hour' | 'today' | 'week' | 'custom'>('hour');
  const [custom, setCustom] = useState(() => local(opened - 3600000));
  const [preview, setPreview] = useState<{ key: string; plan?: UndoPlan }>();
  const { source, client } = origins[chosen];
  const from = {
    hour: opened - 3600000,
    today: dayStart(opened),
    week: opened - 7 * 86400000,
    custom: Date.parse(custom),
  }[since];
  const valid = Number.isSafeInteger(from) && from >= 0;
  const key = [revision, chosen, from].join();
  useEffect(() => {
    if (!valid) return;
    let active = true;
    const show = (plan?: UndoPlan) => {
      if (active) setPreview({ key, plan });
    };
    api.previewUndo({ source, client, since: from }, revision).then(show, () => show());
    return () => {
      active = false;
    };
  }, [key, valid, source, client, from, revision]);
  const plan = valid && preview?.key === key ? preview.plan : undefined;
  const parts = plan ? undoParts(plan) : [];
  const total = plan ? plan.add + plan.timers + plan.running + plan.create : 0;
  async function undo() {
    if (await ui.act({ kind: 'undoSince', source, client, since: from })) close();
  }
  return (
    <Dialog title="Undo several changes" close={close}>
      <div className="undo-fields">
        <label htmlFor="undo-assistant">Automatic changes from</label>
        <select id="undo-assistant" value={chosen} onChange={(e) => setChosen(Number(e.target.value))}>
          {origins.map((o, i) => (
            <option key={i} value={i}>
              {o.source}
            </option>
          ))}
        </select>
        <label htmlFor="undo-since">Since</label>
        <select id="undo-since" value={since} onChange={(e) => setSince(e.target.value as typeof since)}>
          <option value="hour">The last hour</option>
          <option value="today">Today</option>
          <option value="week">The last 7 days</option>
          <option value="custom">Choose a time</option>
        </select>
        {since === 'custom' && (
          <DateTimeInput label="Date and time" name="since" defaultValue={custom} change={setCustom} />
        )}
      </div>
      <div className="dialogcopy undo-plan" aria-live="polite">
        {!valid ? (
          <p>Choose a date and time.</p>
        ) : preview?.key !== key ? (
          <p>Checking changes…</p>
        ) : !plan ? (
          <p>Could not check these changes. Close this and try again.</p>
        ) : (
          <>
            {total ? (
              <>
                <p>This removes:</p>
                <ul>
                  {parts.map((part) => (
                    <li key={part}>{part}</li>
                  ))}
                </ul>
              </>
            ) : (
              <p>There is nothing to undo here.</p>
            )}
            {plan.changed > 0 && (
              <p>{plural(plan.changed, 'change')} will stay because the records have changed since.</p>
            )}
            {plan.stopped > 0 && (
              <p>
                {plural(plan.stopped, 'stopped timer')} will stay stopped. To resume one and count the time
                since, undo it from the list.
              </p>
            )}
          </>
        )}
        <p>Changes you approved are not included.</p>
      </div>
      <div className="right">
        <button className="ghost" data-initial onClick={close}>
          Cancel
        </button>
        <button className="primary" disabled={!total} onClick={() => void undo()}>
          {total ? 'Undo ' + plural(total, 'change') : 'Undo changes'}
        </button>
      </div>
    </Dialog>
  );
}

function Changes({ ui, activity: recent }: { ui: UI; activity: Activity[] }) {
  const older = useOlder(ui, recent);
  const activity = older.rows;
  const [several, setSeveral] = useState<Origin[]>();
  const origins = () => {
    const found = new Map<string, Origin>();
    const include = (source: string, client: number | null) =>
      found.set(client + ':' + source, { source, client });
    for (const row of activity) if (row.automatic && !row.undone) include(row.source, row.clientId ?? null);
    for (const c of ui.state.clients ?? []) if (c.access === 'routine') include(c.name, c.id);
    return [...found.values()];
  };
  const [selection, setSelection] = useState<{ id: number; revision: number }>();
  const timer =
    selection?.revision === ui.state.revision
      ? activity.find((row) => row.id === selection.id && row.canUndo)
      : undefined;
  return (
    <div>
      <p>
        Recent project and time changes. You can undo automatic changes from the last 7 days while the
        affected records are unchanged.
      </p>
      {activity.some((row) => row.automatic && !row.undone) && (
        <div className="row undo-several">
          <button className="outline" onClick={() => setSeveral(origins())}>
            <Undo2 />
            Undo several
          </button>
        </div>
      )}
      {activity.length === 0 && <div className="blank">No assistant changes yet.</div>}
      {activity.map((item) => {
        const Icon = icons[item.op];
        const label =
          item.op === 'add' && item.end !== null && item.start !== null
            ? 'Added ' + span(item.end - item.start)
            : verbs[item.op];
        return (
          <div key={item.id} className="assistant-row">
            <span className="assistant-mark">
              <Icon />
            </span>
            <div className="stack expand">
              <strong>
                {label} · {item.project}
              </strong>
              <small>
                {item.source} · {item.automatic ? 'Automatic' : 'Approved'} · {stamp(item.at)}
              </small>
              {item.op === 'add' && item.start !== null && <small>Time entry for {stamp(item.start)}</small>}
            </div>
            {item.undone ? (
              <small>Undone</small>
            ) : (
              item.canUndo && (
                <button
                  className="outline"
                  aria-label={'Undo ' + label + ' for ' + item.project}
                  onClick={() =>
                    item.op === 'start' || item.op === 'stop'
                      ? setSelection({ id: item.id, revision: ui.state.revision })
                      : void ui.act({ kind: 'undoAutomatic', id: item.id })
                  }
                >
                  <Undo2 />
                  Undo
                </button>
              )
            )}
          </div>
        );
      })}
      {older.more && (
        <div className="row show-older">
          <button className="outline" onClick={older.show}>
            Show more
          </button>
        </div>
      )}
      <p role="status">{older.failed && 'Could not load older changes. Try again.'}</p>
      {several && <UndoSeveral ui={ui} origins={several} close={() => setSeveral(undefined)} />}
      {timer && (
        <Dialog
          title={
            timer.op === 'start'
              ? 'Discard running time?'
              : timer.overlap
                ? 'Resume with overlap?'
                : 'Resume timer?'
          }
          close={() => setSelection(undefined)}
        >
          <p className="dialogcopy">
            {timer.op === 'start' ? (
              <>
                Undoing this start will remove all time since{' '}
                <b>
                  <bdi>{timer.project}</bdi>
                </b>{' '}
                started at {stamp(timer.at)}.
              </>
            ) : (
              <>
                Resuming{' '}
                <b>
                  <bdi>{timer.project}</bdi>
                </b>{' '}
                will count all time since {stamp(timer.end ?? timer.at)}.
                {timer.overlap === 'running' &&
                  ' Other timers will keep running. Each project will count the shared time.'}
                {timer.overlap === 'recorded' &&
                  ' Another project already has time in this period. Both projects will count the shared time.'}
              </>
            )}
          </p>
          <div className="right">
            <button className="ghost" data-initial onClick={() => setSelection(undefined)}>
              Cancel
            </button>
            <button
              className="primary"
              onClick={() =>
                void ui
                  .act({ kind: 'undoAutomatic', id: timer.id, overlap: timer.overlap })
                  .then(() => setSelection(undefined))
              }
            >
              {timer.op === 'start'
                ? 'Discard time'
                : timer.overlap === 'running'
                  ? 'Run together'
                  : timer.overlap === 'recorded'
                    ? 'Count overlap and resume'
                    : 'Resume timer'}
            </button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function AccessOptions() {
  return (
    <>
      <option value="ask">Ask every time</option>
      <option value="read">Read only</option>
      <option value="routine">Allow routine changes</option>
    </>
  );
}

function NewConnection({ ui, onClose }: { ui: UI; onClose: (name?: string) => void }) {
  const clients = ui.state.clients ?? [];
  const [access, setAccess] = useState<ClientAccess>('ask');
  const [name, setName] = useState('');
  const [assistant, setAssistant] = useState<Assistant | ''>('');
  function selectAssistant(next: Assistant) {
    const suggestion = (key: Assistant) => {
      if (key === 'other') return '';
      const used = new Set(clients.map((c) => projectKey(c.name)));
      const base = assistants[key];
      let candidate: string = base;
      for (let n = 2; used.has(projectKey(candidate)); n++) candidate = base + ' ' + n;
      return candidate;
    };
    if (!name.trim() || (assistant && name === suggestion(assistant))) setName(suggestion(next));
    setAssistant(next);
  }
  async function connect() {
    const chosen = name.trim();
    if (chosen && assistant && (await ui.act({ kind: 'connect', name: chosen, assistant, access })))
      onClose(chosen);
  }
  return (
    <form
      className="assistant-new"
      onSubmit={(event) => {
        event.preventDefault();
        void connect();
      }}
    >
      <h2>Connect an assistant</h2>
      <div className="assistant-fields">
        <div className="assistant-field">
          <label htmlFor="assistant-type">Assistant</label>
          <select
            id="assistant-type"
            required
            autoFocus
            value={assistant}
            onChange={(e) => selectAssistant(e.target.value as Assistant)}
          >
            <option value="" disabled>
              Choose an assistant
            </option>
            {Object.entries(assistants).map(([key, label]) => (
              <option key={key} value={key}>
                {label}
              </option>
            ))}
          </select>
        </div>
        <div className="assistant-field">
          <label htmlFor="assistant-name">Assistant name</label>
          <input
            id="assistant-name"
            value={name}
            placeholder="Work assistant"
            maxLength={64}
            required
            onChange={(e) => {
              if (!assistant) setAssistant('other');
              setName(e.target.value);
            }}
          />
        </div>
      </div>
      <div className="assistant-field">
        <label htmlFor="assistant-permissions">Permissions</label>
        <select
          id="assistant-permissions"
          value={access}
          onChange={(e) => setAccess(e.target.value as ClientAccess)}
          aria-describedby="access-summary"
        >
          <AccessOptions />
        </select>
      </div>
      <div className="access-summary" id="access-summary">
        <ShieldCheck aria-hidden="true" />
        <div>
          <p>
            This assistant can read project names, timers, time entries, totals and hour budgets. It can see
            that an entry has a note, but not what the note says. It can’t read rates or earnings.
          </p>
          <p aria-live="polite">
            {access === 'ask'
              ? 'Clockstitch will ask you to approve each change.'
              : access === 'read'
                ? 'This assistant can’t make changes.'
                : `It can add time and notes, start and stop timers and create projects without asking, up to ${routineLimits.hour} changes an hour and ${routineLimits.day} a day. You’ll still approve overlaps, edits, deletions and CSV transfers.`}
          </p>
        </div>
      </div>
      <div className="right">
        <button type="button" className="ghost" onClick={() => onClose()}>
          Cancel
        </button>
        <button type="submit" className="primary" disabled={!assistant || !name.trim()}>
          {access === 'routine' ? 'Connect and allow routine changes' : 'Connect assistant'}
        </button>
      </div>
    </form>
  );
}

export function Bot({ ui, back }: { ui: UI; back?: { label: string; go: () => void } }) {
  const { clients = [], activity = [] } = ui.state;
  const [history, setHistory] = useState(false);
  const [adding, setAdding] = useState(!!back && !clients.length);
  const addButton = useRef<HTMLButtonElement>(null);
  const [opened, setOpened] = useState<string>();
  const [confirm, setConfirm] = useState<
    { kind: 'routine' | 'disconnect'; client: Client } | { kind: 'off' }
  >();
  const active = clients.find((c) => c.name === opened);
  function add() {
    setOpened(undefined);
    setAdding(true);
  }
  const close = () => setConfirm(undefined);
  return (
    <>
      <button className="tlink back-settings" onClick={back?.go ?? (() => ui.go('settings'))}>
        <ChevronLeft />
        {back?.label ?? 'Back to settings'}
      </button>
      <Heading title="Integrations" sub="Connect assistants to Clockstitch on this computer." />
      <section className="assistants" aria-label="Assistant connections">
        {!adding && (clients.length > 0 || activity.length > 0) && (
          <div className="spread assistant-tools">
            <div className="seg">
              {['Assistants', 'Recent activity'].map((label, i) => (
                <button
                  key={label}
                  aria-pressed={history === !!i}
                  className={history === !!i ? 'picked' : ''}
                  onClick={() => setHistory(!!i)}
                >
                  {label}
                </button>
              ))}
            </div>
            {clients.length > 0 && !history && (
              <button className="outline" ref={addButton} onClick={add}>
                <Plus />
                Add assistant
              </button>
            )}
          </div>
        )}
        {adding ? (
          <NewConnection
            ui={ui}
            onClose={(chosen) => {
              if (!chosen && back && !clients.length) return back.go();
              setAdding(false);
              setOpened(chosen);
              if (!chosen) requestAnimationFrame(() => addButton.current?.focus());
            }}
          />
        ) : history ? (
          <Changes ui={ui} activity={activity} />
        ) : clients.length === 0 ? (
          <div className="assistant-welcome">
            <span className="assistant-mark">
              <MessagesSquare aria-hidden="true" />
            </span>
            <h2>Track time from a conversation</h2>
            <p>
              Ask an assistant to log time, start a timer or check your weekly totals. Choose what each
              assistant can do.
            </p>
            <button ref={addButton} className="primary" onClick={add}>
              <Plus />
              Connect an assistant
            </button>
            <small>Access stays off until you confirm a connection.</small>
          </div>
        ) : (
          <>
            {clients.map((client) => (
              <div className="assistant-item" key={client.id}>
                <div className="assistant-row">
                  <span className="assistant-mark" aria-hidden="true">
                    {Array.from(client.name)[0]?.toUpperCase()}
                  </span>
                  <div className="stack expand">
                    <strong>{client.name}</strong>
                    <small role="status" className={client.connected ? 'on' : ''}>
                      {client.connected ? 'Connected this session' : 'Waiting for a request'}
                    </small>
                  </div>
                  <select
                    aria-label={'Permissions for ' + client.name}
                    value={client.access}
                    onChange={(e) => {
                      const access = e.target.value as ClientAccess;
                      if (access === 'routine') setConfirm({ kind: 'routine', client });
                      else void ui.act({ kind: 'permission', id: client.id, access });
                    }}
                  >
                    <AccessOptions />
                  </select>
                  <button
                    className="outline"
                    aria-expanded={active === client}
                    aria-label={(active === client ? 'Close setup for ' : 'Set up ') + client.name}
                    onClick={() => setOpened(active === client ? undefined : client.name)}
                  >
                    {active === client ? 'Close' : 'Set up'}
                  </button>
                  <button
                    className="iconbutton"
                    title={'Disconnect ' + client.name}
                    onClick={() => setConfirm({ kind: 'disconnect', client })}
                  >
                    <Link2Off />
                  </button>
                </div>
                {active === client && (
                  <Instructions
                    ui={ui}
                    client={client}
                    project={ui.state.projects.find((p) => !p.archived)?.name}
                  />
                )}
              </div>
            ))}
            <p className="assistant-note">
              <strong>Routine changes</strong> include adding time and notes, starting or stopping a timer and
              creating a project. After {routineLimits.hour} changes in an hour or {routineLimits.day} in a
              day, Clockstitch asks about each one. You’ll still approve overlaps, edits, deletions and CSV
              transfers.
            </p>
            {clients.length > 1 && (
              <button className="tlink assistant-off" onClick={() => setConfirm({ kind: 'off' })}>
                <Link2Off />
                Disconnect all assistants
              </button>
            )}
          </>
        )}
      </section>
      {confirm && (
        <Dialog
          title={
            confirm.kind === 'off'
              ? 'Disconnect all assistants?'
              : confirm.kind === 'routine'
                ? 'Allow routine changes?'
                : 'Disconnect assistant?'
          }
          close={close}
        >
          <p className="dialogcopy">
            {confirm.kind === 'off' ? (
              'This disconnects all assistants and revokes their setup codes. To connect again, you’ll need new instructions. Your time entries stay in place.'
            ) : confirm.kind === 'routine' ? (
              <>
                <b>{confirm.client.name}</b> can add time and notes, start and stop timers and create projects
                without asking, up to {routineLimits.hour} changes an hour and {routineLimits.day} a day.
                You’ll still review overlaps, edits, deletions and CSV transfers. Anyone using this setup code
                on this computer gets the same access.
              </>
            ) : (
              <>
                The setup code for <b>{confirm.client.name}</b> will stop working. Other assistants and your
                time entries stay in place.
              </>
            )}
          </p>
          <div className="right">
            <button className="ghost" data-initial onClick={close}>
              Cancel
            </button>
            <button
              className="primary"
              onClick={() =>
                void ui
                  .act(
                    confirm.kind === 'off'
                      ? { kind: 'disconnectAll' }
                      : confirm.kind === 'routine'
                        ? { kind: 'permission', id: confirm.client.id, access: 'routine' }
                        : { kind: 'disconnect', id: confirm.client.id },
                  )
                  .then((ok) => ok && close())
              }
            >
              {confirm.kind === 'off'
                ? 'Disconnect all'
                : confirm.kind === 'routine'
                  ? 'Allow routine changes'
                  : 'Disconnect'}
            </button>
          </div>
        </Dialog>
      )}
    </>
  );
}
