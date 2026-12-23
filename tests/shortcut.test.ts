import test from 'node:test';
import assert from 'node:assert/strict';
import { isModifier, shortcutFrom, shortcutLabel, shortcutProblem } from '../src/shortcut';

const none = { ctrlKey: false, altKey: false, shiftKey: false, metaKey: false };

test('captured keys become accelerators from the key itself, not the typed character', () => {
  const from = (keyCode: number, held: Partial<typeof none> = {}) =>
    shortcutFrom({ ...none, ...held, keyCode });
  assert.equal(from(75, { altKey: true, metaKey: true }), 'Command+Alt+K');
  assert.equal(from(32, { ctrlKey: true, shiftKey: true }), 'Control+Shift+Space');
  assert.equal(from(123, { ctrlKey: true, altKey: true }), 'Control+Alt+F12');
  assert.equal(from(56, { shiftKey: true }), 'Shift+8');
  assert.equal(from(38), 'Up');
  assert.equal(from(188, { ctrlKey: true }), undefined);
  assert.ok(isModifier({ ...none, keyCode: 91 }));
  assert.ok(!isModifier({ ...none, keyCode: 75 }));
});

test('shortcuts that would take common keys or repeat the menu are explained', () => {
  for (const mac of [true, false]) {
    assert.equal(shortcutProblem('Control+Alt+K', mac), undefined);
    assert.equal(shortcutProblem('Alt+Shift+F5', mac), undefined);
    assert.match(shortcutProblem('Control+C', mac)!, /at least two/);
    assert.match(shortcutProblem('F5', mac)!, /at least two/);
    for (const keys of [
      '',
      'Control+Alt',
      'Control+Control+K',
      'Hyper+Alt+K',
      'Control+Alt+F25',
      'Alt+Shift+k',
    ])
      assert.match(shortcutProblem(keys, mac)!, /letter/);
  }
  assert.match(shortcutProblem('Command+Shift+T', true)!, /Command \+ Shift \+ T already works/);
  assert.match(shortcutProblem('Control+Shift+T', false)!, /Ctrl \+ Shift \+ T already works/);
  assert.equal(shortcutProblem('Control+Shift+T', true), undefined);
  assert.equal(shortcutProblem('Control+Alt+Shift+T', false), undefined);
  assert.match(shortcutProblem('Command+Alt+K', false)!, /Windows key/);
  assert.equal(shortcutLabel('Command+Alt+PageUp', true), 'Command + Option + Page Up');
  assert.equal(shortcutLabel('Control+Alt+K', false), 'Ctrl + Alt + K');
});
