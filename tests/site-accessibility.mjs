import assert from 'node:assert/strict';
import axe from 'axe-core';

// Include the opt-in WCAG 2.2 target-size rule alongside axe's default checks.
export async function scan(page, state) {
  // Load the audit through Playwright so the page can keep blocking inline scripts.
  if (!(await page.evaluate(() => !!window.axe))) await page.evaluate(axe.source);
  const results = await page.evaluate(async () => {
    const { violations, incomplete } = await window.axe.run({ rules: { 'target-size': { enabled: true } } });
    const summarize = (rules) => rules.map((rule) => [rule.id, rule.nodes.map((node) => node.target)]);
    return { violations: summarize(violations), review: summarize(incomplete) };
  });
  assert.deepEqual(results.violations, [], state);
  if (results.review.length) console.warn('Review manually', state, JSON.stringify(results.review));
}

async function checkFocus(locator) {
  const visible = await locator.evaluate((el) => {
    if (!el.matches(':focus-visible') || parseFloat(getComputedStyle(el).outlineWidth) < 2) return false;
    // A wrapped inline link can have a bounding box whose center isn't on the link.
    return [...el.getClientRects()].some((rect) => {
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      return el.contains(document.elementFromPoint(x, y));
    });
  });
  assert.ok(
    visible,
    'Invisible, covered or out-of-order focus at ' +
      (await locator.evaluate((el) => el.outerHTML.slice(0, 120))),
  );
}

async function walkPage(page) {
  // A selected radio group contributes one Tab stop. The picker is exercised
  // separately with Space and the arrow keys before this walk.
  const stops = await page.locator('a[href]:visible, summary:visible, input:checked:visible').all();
  await stops[0].focus();
  await checkFocus(stops[0]);
  for (const stop of stops.slice(1)) {
    await page.keyboard.press('Tab');
    await checkFocus(stop);
  }
  for (const stop of stops.slice(0, -1).reverse()) {
    await page.keyboard.press('Shift+Tab');
    await checkFocus(stop);
  }
}

async function checkReflow(page) {
  const style = await page.evaluateHandle(() => {
    const sheet = new CSSStyleSheet();
    document.adoptedStyleSheets.push(sheet);
    return sheet;
  });
  const original = await page.locator('h1').evaluate((el) => parseFloat(getComputedStyle(el).fontSize));
  for (const scale of [100, 125, 150, 175, 200, 'spacing']) {
    const css =
      scale === 'spacing'
        ? '*{line-height:1.5!important;letter-spacing:.12em!important;word-spacing:.16em!important}p{margin-bottom:2em!important}'
        : 'html{font-size:' + scale + '%}';
    await style.evaluate((sheet, css) => sheet.replaceSync(css), css);
    const result = await page.evaluate(() => {
      const title = document.querySelector('h1');
      const boxes = [
        ...document.querySelectorAll('a,summary,label,h1,h2,details[open] p,.lead,.device-note'),
      ];
      return {
        overflow: document.documentElement.scrollWidth - innerWidth,
        clipped: boxes
          .filter((el) => {
            // Glyphs and the rotated FAQ marker may paint outside a visible line box.
            const style = getComputedStyle(el);
            return (
              el.clientWidth &&
              ((style.overflowX !== 'visible' && el.scrollWidth > el.clientWidth + 1) ||
                (style.overflowY !== 'visible' && el.scrollHeight > el.clientHeight + 1))
            );
          })
          .map((el) => el.outerHTML.slice(0, 80)),
        title: parseFloat(getComputedStyle(title).fontSize),
      };
    });
    assert.ok(result.overflow <= 0, 'Horizontal scroll at ' + scale);
    assert.deepEqual(result.clipped, [], 'Clipping at ' + scale);
    if (scale === 200) assert.ok(result.title >= original * 2 - 0.01, 'Heading did not resize');
  }
  await style.evaluate((sheet) => {
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((other) => other !== sheet);
  });
}

export async function auditLanding(page) {
  const summaries = await page.locator('summary').all();
  assert.equal(summaries.length, 8);
  assert.ok(await page.getByRole('link', { name: /^View full size/ }).isVisible());
  assert.ok(await page.getByRole('navigation', { name: 'Main' }).isVisible());
  assert.ok(await page.getByRole('main').isVisible());
  assert.equal(await page.locator('details[open]').count(), 0);
  await scan(page, 'collapsed questions');
  for (const summary of summaries) {
    await summary.focus();
    for (const [key, open] of [
      ['Enter', true],
      ['Space', false],
      ['Space', true],
    ]) {
      await page.keyboard.press(key);
      assert.equal(await summary.evaluate((el) => el.parentElement.open), open);
      assert.ok(await summary.evaluate((el) => el === document.activeElement));
    }
  }
  assert.equal(await page.locator('details[open] p:visible').count(), summaries.length);
  await scan(page, 'expanded questions');
  await walkPage(page);
  await checkReflow(page);
  await page.emulateMedia({ forcedColors: 'active' });
  await walkPage(page);
  await page.emulateMedia({ forcedColors: 'none' });
  for (const [link, id] of [
    ['#faq', 'faq'],
    ['#assistants', 'assistants'],
    ['#download', 'download'],
    ['#build', 'build'],
  ]) {
    const fragment = page.locator('a[href="' + link + '"]').first();
    if (!(await fragment.isVisible())) continue;
    await fragment.focus();
    await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => document.activeElement.id), id);
  }
  assert.equal(await page.evaluate(() => getComputedStyle(document.documentElement).scrollBehavior), 'auto');
  assert.equal(
    await page.locator('.screen img').evaluate((el) => getComputedStyle(el).transitionDuration),
    '0s',
  );
}

export async function audit404(page, home) {
  await page.goto(home + '404.html');
  await scan(page, '404');
  await checkReflow(page);
  await page.keyboard.press('Tab');
  const link = page.getByRole('link', { name: 'Clockstitch home page' });
  assert.equal(await link.evaluate((el) => el.href), home);
  assert.equal(await page.locator('main img').evaluate((el) => el.currentSrc), home + 'assets/mark.svg');
  await checkFocus(link);
  await page.keyboard.press('Enter');
  await page.waitForURL(home);
}
