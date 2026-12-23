import assert from 'node:assert/strict';
import { test } from 'node:test';
import plist, { build, parse } from 'plist';

test('the packaging tools load with a patched plist through either import style', async () => {
  assert.equal(plist.parse, parse);
  assert.equal(plist.build, build);
  const info = { CFBundleName: 'Clockstitch', LSUIElement: false, Versions: ['0.11.0'], Count: 2 };
  assert.deepEqual({ ...plist.parse(plist.build(info)) }, info);
  // These fail on import if plist loses its default export.
  await Promise.all(
    ['@electron/packager', '@electron/universal', '@electron/osx-sign'].map((name) => import(name)),
  );
});
