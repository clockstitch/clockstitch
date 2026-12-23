import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { type Action, type ClientAccess, type Tool } from '../src/model';
import { Service } from '../src/service';
import { Tracker } from '../src/store';

const add = { op: 'add', id: 1, date: '2026-06-01', minutes: 30, requestId: 'receipt' } as const;

function fixture(t: TestContext, access: ClientAccess) {
  const dir = mkdtempSync(join(tmpdir(), 'clockstitch-permissions-'));
  const file = join(dir, 'clockstitch.sqlite');
  let now = new Date(2026, 5, 2, 12).getTime();
  const clock = () => now;
  const open = () => new Service(new Tracker(file, clock), () => {}, 45000, undefined, clock);
  let service = open();
  t.after(() => {
    service.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const state = () => service.snapshot();
  const act = (a: Action) => service.dispatch(state().revision, a);
  act({ kind: 'create', name: 'Study', color: 1, icon: 1, pinned: false, start: false });
  act({ kind: 'connect', name: 'Helper', access });
  const code = service.connectionCode(1);
  return {
    act,
    state,
    code,
    restart() {
      service.close();
      service = open();
    },
    tick() {
      now += 60_000;
    },
    dispatchAt(revision: number, action: Action) {
      service.dispatch(revision, action);
    },
    async expectDuplicate(credential = code) {
      const before = state().entries;
      const added = before.find((e) => e.projectId === 1 && e.end! - e.start === 30 * 60_000);
      const controller = new AbortController();
      const retry = service.tool('Desktop helper', add, controller.signal, credential);
      // A duplicate must fail before showing a new prompt. Cancel any unexpected
      // request immediately so a regression cannot stall on the approval timer.
      if (state().pending) controller.abort();
      // An identical retry recovers the original entry. Nothing brings back one
      // that has since been removed.
      if (added) {
        const reply = (await retry) as { entryId: number; alreadyRecorded: boolean };
        assert.equal(reply.entryId, added.id);
        assert.equal(reply.alreadyRecorded, true);
      } else await assert.rejects(retry, /already added time.*deleted or undone/);
      assert.deepEqual(state().entries, before);
    },
    call(input: Tool, signal = new AbortController().signal, credential = code) {
      return service.tool('Local MCP', input, signal, credential);
    },
    connect() {
      act({ kind: 'connect', name: 'Helper', access: 'ask' });
      return service.connectionCode(state().clients!.at(-1)!.id);
    },
  };
}

// Automatic access still needs an explicit choice for overlapping projects.
// Predict the only transition that consumes a receipt and adds time. An old
// approval must not apply to the next pending request, even at a fresh revision.
for (const access of ['ask', 'routine'] as const) {
  for (const outcome of [
    'allow',
    'deny',
    'expire',
    'abort',
    'downgrade',
    'disconnect',
    'disconnectAll',
  ] as const) {
    test(`${access} approval, ${outcome}, restart and replay`, async (t) => {
      const { act, state, code, restart, tick, call, connect, expectDuplicate } = fixture(t, access);
      if (access === 'routine') {
        act({ kind: 'create', name: 'Other', color: 1, icon: 1, pinned: false, start: false });
        const start = new Date(2026, 5, 1, 9).getTime();
        act({ kind: 'save', projectId: 2, start, end: start + 3600000, note: '' });
      }
      const before = state().entries;
      const controller = new AbortController();
      const first = call(add, controller.signal);
      const request = state().pending!.id;
      const replay = () => act({ kind: 'answer', request, decision: 'allow' });
      await assert.rejects(call(add), /waiting for approval/);
      assert.deepEqual(state().entries, before);
      const accepted = outcome === 'allow';
      const result = accepted ? first : assert.rejects(first, /denied|expired|disconnected|changed/);
      switch (outcome) {
        case 'allow':
          replay();
          break;
        case 'deny':
          act({ kind: 'answer', request, decision: 'deny' });
          break;
        case 'expire':
          tick();
          replay();
          break;
        case 'abort':
          controller.abort();
          break;
        case 'downgrade':
          act({ kind: 'permission', id: 1, access: 'read' });
          break;
        case 'disconnect':
          act({ kind: 'disconnect', id: 1 });
          break;
        case 'disconnectAll':
          act({ kind: 'disconnectAll' });
          break;
      }
      await result;
      assert.equal(state().pending, null);
      assert.throws(replay, /no longer active/);
      restart();
      assert.equal(state().entries.length, before.length + Number(accepted));
      assert.equal(state().activity?.length ?? 0, Number(accepted));
      if (!accepted) assert.deepEqual(state().entries, before);
      let credential = code;
      if (outcome === 'disconnect' || outcome === 'disconnectAll') {
        credential = connect();
        assert.notEqual(credential, code);
        await assert.rejects(call({ op: 'status' }), /revoked/);
        await assert.rejects(call(add), /revoked/);
      } else if (outcome === 'downgrade') {
        await assert.rejects(call(add), /disabled/);
        act({ kind: 'permission', id: 1, access: 'ask' });
      }
      if (accepted) await expectDuplicate();
      const next = call(
        accepted ? { op: 'delete', entryId: state().entries.find((e) => e.projectId === 1)!.id } : add,
        undefined,
        credential,
      );
      const pending = state().pending!;
      assert.notEqual(pending.id, request);
      assert.throws(replay, /no longer active/);
      assert.deepEqual(state().pending, pending);
      act({ kind: 'answer', request: pending.id, decision: accepted ? 'deny' : 'allow' });
      if (accepted) await assert.rejects(next, /denied/);
      else await next;
      await expectDuplicate(credential);
      const rows = state().entries.filter((e) => e.projectId === 1);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].end! - rows[0].start, 30 * 60_000);
    });
  }
}

// Undo is valid only while the affected project and entry are unchanged.
// A change to an unrelated setting survives a successful undo.
for (const op of ['start', 'stop', 'add'] as const) {
  for (const edit of ['none', 'setting', 'note', 'rename'] as const) {
    for (const reopen of [false, true]) {
      test(`undo ${op} after ${edit} (restart ${reopen})`, async (t) => {
        const { act, state, call, tick, restart, expectDuplicate, dispatchAt } = fixture(t, 'routine');
        if (op === 'stop') {
          act({ kind: 'start', id: 1 });
          tick();
        }
        const original = state().entries;
        const action = op === 'add' ? add : { op, id: 1 };
        const result = call(action);
        if (op === 'add') await expectDuplicate();
        await result;
        const entry = state().entries[0];
        const id = state().activity![0].id;
        const revision = state().revision;
        if (edit === 'setting') act({ kind: 'settings', key: 'seconds', value: false });
        if (edit === 'note') act({ kind: 'save', ...entry, note: 'New note' });
        if (edit === 'rename')
          act({ kind: 'update', id: 1, name: 'Revised', icon: 1, color: 1, pinned: false });
        if (edit !== 'none')
          assert.throws(() => dispatchAt(revision, { kind: 'undoAutomatic', id }), /changed/);
        if (reopen) restart();
        const before = state();
        const allowed = edit === 'none' || edit === 'setting';
        const undo = () => act({ kind: 'undoAutomatic', id });
        assert.equal(before.activity![0].canUndo, allowed);
        if (allowed) undo();
        assert.throws(undo, /no longer be undone/);
        if (op === 'add') await expectDuplicate();
        restart();
        assert.deepEqual(state().entries, allowed ? original : before.entries);
        assert.deepEqual(state().projects, before.projects);
        assert.deepEqual(state().settings, before.settings);
        assert.equal(state().activity![0].undone, allowed);
      });
    }
  }
}
