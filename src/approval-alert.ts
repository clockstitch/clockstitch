import { minute } from './duration';
import type { AlertPermission } from './budget';
import { sanitizeLabel, type State } from './model';

export type Notice = {
  onClick: (listener: () => void) => void;
  onFailed: (listener: () => void) => void;
  close: () => void;
};
export type Desk = {
  focused: () => boolean;
  // Only for a click by the user. Everything else must leave the focus alone.
  open: () => void;
  reveal: () => void;
  attention: (on: boolean) => void;
  notify: (title: string, body: string) => Notice | undefined;
  permission: () => Promise<AlertPermission>;
  clock?: () => number;
};
const permissionTtl = 5 * minute;

export function requestText(state: Pick<State, 'pending' | 'projects'>) {
  const r = state.pending!;
  const label = (text: string | undefined, fallback: string) => sanitizeLabel(text ?? '') || fallback;
  // An assistant can choose a project's name. Quote it so that it cannot read
  // as part of this message.
  const quoted = (text: string | undefined) => {
    const name = label(text, '');
    return name ? '“' + name.replace(/[“”"]/g, '') + '”' : 'a project';
  };
  const project =
    'projectId' in r
      ? quoted(state.projects.find((p) => p.id === r.projectId)?.name)
      : 'name' in r
        ? quoted(r.name)
        : '';
  const amount = () => {
    if (!('start' in r)) return '';
    const total = Math.round((r.end - r.start) / minute);
    const hours = Math.floor(total / 60);
    const minutes = total % 60;
    const unit = (n: number, name: string) => (n ? [n + ' ' + name + (n === 1 ? '' : 's')] : []);
    return [...unit(hours, 'hour'), ...unit(minutes, 'minute')].join(' ') || 'less than a minute';
  };
  const what = {
    start: () => 'start the timer for ' + project,
    stop: () => 'stop the timer for ' + project,
    create: () => 'create the project ' + project,
    add: () => 'add ' + amount() + ' to ' + project,
    edit: () => 'edit a time entry for ' + project,
    delete: () => 'delete a time entry for ' + project,
    import: () => 'import a CSV file',
    export: () => 'export a CSV file',
  }[r.op]();
  return label(r.source, 'An assistant') + ' wants to ' + what;
}

// Tell the user about a waiting request without taking the keyboard away from
// whatever they are doing. The notification has no action buttons: approving
// always goes through the dialog that shows the details.
export class ApprovalAlert {
  private request?: string;
  private notice?: Notice;
  private known?: { value: AlertPermission; at: number };
  constructor(private desk: Desk) {}

  update(state: Pick<State, 'pending' | 'projects'>) {
    const id = state.pending?.id;
    if (id === this.request) return;
    this.clear();
    this.request = id;
    if (!id || this.desk.focused()) return;
    this.desk.attention(true);
    // One request can bring the window forward at most once, and never with focus.
    let revealed = false;
    const reveal = () => {
      if (revealed || this.request !== id || this.desk.focused()) return;
      revealed = true;
      this.desk.reveal();
    };
    const notice = this.desk.notify(requestText(state), 'Open Clockstitch to review the request.');
    if (!notice) return reveal();
    this.notice = notice;
    notice.onClick(() => {
      if (this.request === id) this.desk.open();
    });
    notice.onFailed(reveal);
    void this.permission().then((permission) => {
      if (permission === 'disabled') reveal();
    });
  }
  private async permission() {
    const now = (this.desk.clock ?? Date.now)();
    if (!this.known || now - this.known.at >= permissionTtl) {
      const value = await this.desk.permission().catch(() => 'unknown' as const);
      this.known = { value, at: now };
    }
    return this.known.value;
  }
  // The window has the focus, so the dialog itself is in front of the user.
  seen() {
    this.clear();
  }
  private clear() {
    if (this.request) this.desk.attention(false);
    this.notice?.close();
    this.notice = undefined;
  }
  close() {
    this.clear();
    this.request = undefined;
  }
}
