import assert from 'node:assert/strict';
import { readFileSync, statSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { auditLanding, audit404, scan } from './site-accessibility.mjs';
import { chromium, devices } from 'playwright';

const site = new URL('../site/', import.meta.url);
const home = 'https://clockstitch.com/';
const release = 'https://github.com/clockstitch/clockstitch/releases/latest/download/';
const mac = release + 'Clockstitch.dmg';
const windows = release + 'Clockstitch-Setup.exe';
const publisher = readFileSync(new URL('../scripts/publish-update.mjs', import.meta.url), 'utf8');

const robots = readFileSync(new URL('robots.txt', site), 'utf8');
assert.match(robots, /^Allow: \/$/m);
assert.ok(robots.split('\n').includes('Sitemap: ' + home + 'sitemap.xml'));
const sitemap = readFileSync(new URL('sitemap.xml', site), 'utf8');
assert.ok(sitemap.includes('<loc>' + home + '</loc>'));

const llms = readFileSync(new URL('llms.txt', site), 'utf8');
assert.ok(llms.split('\n').filter((line) => line.trim()).length >= 5);
assert.ok(llms.includes('](https://github.com/clockstitch/clockstitch/blob/main/docs/guide.md)'));

const cases = [
  { platform: 'MacIntel', width: 1440, target: mac },
  { platform: 'MacIntel', width: 1440, target: mac, colorScheme: 'dark' },
  { platform: 'Win32', width: 1024, target: windows, touch: 10, colorScheme: 'dark' },
  { platform: 'Unknown', width: 1280, target: windows, hints: { platform: 'Windows' } },
  { platform: 'Unknown', width: 1280, target: mac, hints: { platform: 'macOS' } },
  ...['light', 'dark'].flatMap((colorScheme) => [
    { platform: 'MacIntel', width: 768, touch: 5, mobile: true, colorScheme },
    { platform: 'iPhone', width: 390, userAgent: devices['iPhone 13'].userAgent, mobile: true, colorScheme },
    {
      platform: 'Linux armv8l',
      width: 844,
      userAgent: devices['Pixel 7'].userAgent,
      mobile: true,
      colorScheme,
    },
    {
      platform: 'Linux armv8l',
      width: 360,
      hints: { platform: 'Android', mobile: true },
      mobile: true,
      colorScheme,
    },
    { platform: 'Linux x86_64', touch: 5, width: 915, mobile: true, colorScheme },
    { platform: 'Unknown', width: 412, hints: { mobile: true }, mobile: true, colorScheme },
    { platform: 'iPhone', width: 320, mobile: true, noScript: true, colorScheme },
    { platform: 'Linux x86_64', width: 1280, colorScheme },
    { platform: 'Linux x86_64', width: 320, colorScheme },
    { platform: 'Win32', width: 320, target: windows, colorScheme },
    { platform: 'Win32', width: 320, noScript: true, colorScheme },
  ]),
];

// Read the original head as a link previewer would, before the page's script runs.
async function checkShareCards(browser) {
  const reader = await browser.newPage({ javaScriptEnabled: false });
  const urls = [...sitemap.matchAll(/<loc>(.*?)<\/loc>/g)].map((m) => m[1]);
  await reader.route('**/*', (route) => route.abort());
  for (const url of urls) {
    assert.ok(url.startsWith(home));
    const path = url.slice(home.length) || 'index.html';
    const file = new URL(path, site);
    assert.ok(file.href.startsWith(site.href));
    const html = readFileSync(file, 'utf8');
    const { tags, icon, canonical } = await reader.evaluate((html) => {
      const head = new DOMParser().parseFromString(html, 'text/html').head;
      const tags = {};
      for (const meta of head.querySelectorAll('meta[property^="og:"],meta[name^="twitter:"]')) {
        const key = meta.name || meta.getAttribute('property');
        if (key in tags || !meta.content.trim()) throw new Error('Invalid share tag ' + key);
        tags[key] = meta.content;
      }
      return {
        tags,
        icon: head.querySelector('link[rel="apple-touch-icon"]')?.getAttribute('href'),
        canonical: head.querySelector('link[rel="canonical"]')?.href,
      };
    }, html);
    assert.equal(canonical, url);
    assert.equal(tags['og:url'], url);
    assert.equal(tags['og:site_name'], 'Clockstitch');
    assert.equal(tags['og:type'], 'website');
    assert.equal(tags['twitter:card'], 'summary_large_image');
    for (const key of ['title', 'description', 'image', 'image:alt']) {
      assert.ok(tags['og:' + key], path + ' needs og:' + key);
      assert.equal(tags['twitter:' + key], tags['og:' + key], path + ' ' + key);
    }
    assert.equal(tags['og:image'], home + 'assets/clockstitch-v1.jpg');
    assert.equal(tags['og:image:secure_url'], tags['og:image']);
    assert.equal(tags['og:image:type'], 'image/jpeg');
    assert.equal(tags['og:image:width'], '1200');
    assert.equal(tags['og:image:height'], '630');
    assert.equal(new URL(icon, url).href, home + 'apple-touch-icon.png');
    if (url === home) {
      assert.equal(tags['og:video'], home + 'assets/clockstitch-v1.mp4');
      assert.equal(tags['og:video:secure_url'], tags['og:video']);
      assert.equal(tags['og:video:type'], 'video/mp4');
      assert.equal(tags['og:video:width'], tags['og:image:width']);
      assert.equal(tags['og:video:height'], tags['og:image:height']);
    } else assert.equal(tags['og:video'], undefined);
  }
  for (const [file, type, w, h] of [
    ['assets/clockstitch-v1.jpg', 'jpeg', 1200, 630],
    ['apple-touch-icon.png', 'png', 180, 180],
  ]) {
    const bytes = readFileSync(new URL(file, site));
    assert.equal(bytes.toString('hex', 0, 3), type === 'jpeg' ? 'ffd8ff' : '89504e');
    assert.ok(bytes.length < 100 * 1024, file + ' exceeds the share image budget');
    const dimensions = await reader.evaluate(
      async (src) => {
        const image = new Image();
        image.src = src;
        await image.decode();
        return [image.naturalWidth, image.naturalHeight];
      },
      'data:image/' + type + ';base64,' + bytes.toString('base64'),
    );
    assert.deepEqual(dimensions, [w, h]);
  }
  const video = readFileSync(new URL('assets/clockstitch-v1.mp4', site));
  assert.ok(video.length < 1024 * 1024 && video.toString('ascii', 4, 8) === 'ftyp');
  assert.ok(
    video.includes('avc1') && video.indexOf('moov') > 0 && video.indexOf('moov') < video.indexOf('mdat'),
    'Expected a fast-start H.264 preview',
  );
  await reader.close();
}

const browser = await chromium.launch();
try {
  await checkShareCards(browser);
  for (const {
    platform,
    width,
    hints,
    userAgent,
    touch = 0,
    mobile,
    target,
    noScript,
    colorScheme = 'light',
  } of cases) {
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 256 : width === 844 ? 390 : 850 },
      userAgent,
      hasTouch: !!(mobile || touch),
      javaScriptEnabled: !noScript,
      colorScheme,
      reducedMotion: 'reduce',
    });
    const errors = [];
    const files = new Set();
    page.on('console', (message) => {
      if (/violates.*Content Security Policy/i.test(message.text())) errors.push(message.text());
    });
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('requestfailed', (request) => errors.push(request.url()));
    // Use only local resources. Do not contact GitHub or fetch the actual installers.
    await page.route('**/*', (route) => {
      const url = route.request().url();
      if (!url.startsWith(home)) return route.abort();
      const file = new URL(url.slice(home.length) || 'index.html', site);
      if (!file.href.startsWith(site.href)) return route.abort();
      files.add(file.href);
      return route.fulfill({ path: fileURLToPath(file) });
    });
    await page.addInitScript(
      ({ platform, hints, touch }) => {
        Object.defineProperties(navigator, {
          platform: { value: platform },
          userAgentData: { value: hints },
          maxTouchPoints: { value: touch },
        });
      },
      { platform, hints, touch },
    );

    await page.goto(home);
    await page.evaluate(() => document.fonts.ready);
    await page.keyboard.press('Tab');
    assert.ok(await page.locator('a.skip:focus-visible').isVisible());
    await page.keyboard.press('Enter');
    assert.ok(await page.locator('main:focus').isVisible());
    await page.keyboard.press('Tab');
    const desktop = !mobile && !noScript;
    assert.ok(
      await page.locator(desktop ? '#primary:focus-visible' : '.benefits a:focus-visible').isVisible(),
    );
    assert.equal(await page.locator('nav a:visible').count(), desktop ? 4 : 3);
    if (!desktop) {
      assert.ok(await page.getByText(/Open this page on your Mac or Windows PC/).isVisible());
      assert.equal(
        await page
          .locator(
            '[data-desktop]:visible, .primary:visible, .platforms:visible, a[href*="/releases"]:visible, a[href="#download"]:visible, a[href="#build"]:visible',
          )
          .count(),
        0,
      );
      assert.equal(await page.getByRole('link', { name: /download|installation|SHA-256/i }).count(), 0);
      assert.equal(await page.getByRole('radio').count(), 0);
      if (mobile && !noScript)
        assert.equal(await page.locator('a[href*="/releases"], #download, #primary').count(), 0);
    } else {
      assert.equal(await page.locator('.device-note').count(), 0);

      const button = page.locator('#primary');
      assert.equal(await button.getAttribute('href'), target ?? '#download');
      assert.equal(
        (await button.innerText()).trim(),
        target === mac
          ? 'Download for Mac'
          : target === windows
            ? 'Download for Windows'
            : 'Download for Mac or Windows',
      );
      assert.equal(await page.locator('.other').isVisible(), !!target);
      assert.equal(await page.locator('#mac').getAttribute('href'), mac);
      assert.equal(await page.locator('#windows').getAttribute('href'), windows);
      for (const asset of [mac, windows]) {
        assert.ok(publisher.includes("'" + asset.slice(release.length) + "'"), 'Release filename changed');
        assert.equal(await page.locator('a[href="' + asset + '.sha256"]').count(), 1);
      }

      const downloads = page.locator('#download');
      const installer = downloads.locator('a.primary:visible');
      const picker = downloads.getByRole('group', { name: 'Which computer are you downloading for?' });
      const checkInstaller = async (asset) => {
        const isMac = asset === mac;
        assert.equal(await installer.count(), 1);
        assert.equal(await installer.getAttribute('href'), asset);
        const description = await installer.getAttribute('aria-describedby');
        assert.equal(
          description,
          isMac
            ? 'mac-requirements test-build mac-note warning'
            : 'windows-requirements test-build windows-note warning',
        );
        if (target) assert.equal(await button.getAttribute('aria-describedby'), description);
        assert.ok(
          await downloads
            .getByRole('link', { name: isMac ? 'Download for Mac' : 'Download for Windows', exact: true })
            .isVisible(),
        );
        assert.equal(
          await downloads.locator('a[href$=".sha256"]:visible').getAttribute('href'),
          asset + '.sha256',
        );
        assert.equal(await downloads.locator('#mac-note').isVisible(), isMac);
        assert.equal(await downloads.locator('#windows-note').isVisible(), !isMac);
        assert.equal(await downloads.locator('#mac-requirements').isVisible(), isMac);
        assert.equal(await downloads.locator('#windows-requirements').isVisible(), !isMac);
      };
      if (target) {
        assert.equal(await picker.count(), 0);
        await checkInstaller(target);
      } else {
        assert.ok(await picker.isVisible());
        assert.equal(await installer.count(), 0);
        await scan(page, 'unselected picker');
        await page.keyboard.press('Enter');
        assert.ok(page.url().endsWith('#download'));
        await page.keyboard.press('Tab');
        assert.ok(await downloads.locator('#build a:focus-visible').isVisible());
        await page.keyboard.press('Tab');
        assert.ok(await picker.locator('input[value="mac"]:focus-visible').isVisible());
        await page.keyboard.press('Space');
        await checkInstaller(mac);
        await scan(page, 'Mac selected');
        await page.keyboard.press('ArrowRight');
        await checkInstaller(windows);
        await page.keyboard.press('Tab');
        assert.ok(await downloads.locator('#windows:focus-visible').isVisible());
      }
    }
    const timeline = page.locator('.screen img');
    await timeline.scrollIntoViewIfNeeded();
    await page.waitForFunction(() => document.querySelector('.screen img').naturalWidth > 0);
    const isDark = colorScheme === 'dark';
    const screenshot = new URL(isDark ? 'assets/day-dark.webp' : 'assets/day.webp', home).href;
    assert.equal(await timeline.evaluate((img) => img.currentSrc), screenshot);
    assert.equal(await page.locator('.screen a:visible').evaluate((link) => link.href), screenshot);
    assert.equal(
      [...files].filter((file) => file.endsWith('.webp')).length,
      1,
      'Fetch only the active screenshot',
    );

    const size = [...files].reduce((total, file) => total + statSync(new URL(file)).size, 0);
    assert.ok(size < 112 * 1024, 'Initial page exceeds 112 KiB uncompressed');
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'Horizontal overflow at ' + width,
    );
    assert.equal(await page.locator('h1').count(), 1);
    assert.ok(
      await page.evaluate(() =>
        [...document.links]
          .filter((a) => a.hash && a.origin === location.origin)
          .every((a) => document.getElementById(a.hash.slice(1))),
      ),
      'Broken section link',
    );
    assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), home);
    const data = JSON.parse(await page.locator('script[type="application/ld+json"]').textContent());
    const node = (type) => data['@graph'].find((entry) => entry['@type'] === type);
    const app = node('SoftwareApplication');
    assert.equal(app.url, home);
    assert.equal(app['@id'], home + '#app');
    assert.equal(app.image, home + 'assets/clockstitch-v1.jpg');
    assert.equal(await page.locator('meta[property="og:url"]').getAttribute('content'), home);
    assert.equal(await page.locator('meta[property="og:image"]').getAttribute('content'), app.image);
    assert.equal(await page.locator('link[rel=sitemap]').evaluate((el) => el.href), home + 'sitemap.xml');
    assert.ok(app.screenshot.includes(screenshot));
    assert.deepEqual(app.downloadUrl, [mac, windows]);
    assert.equal(
      app.description,
      await page.locator('meta[name="description"]').getAttribute('content'),
      'Structured data and meta description differ',
    );
    for (const feature of [/billing/i, /hour budgets/i, /month reports/i])
      assert.ok(
        app.featureList.some((item) => feature.test(item)),
        'featureList lacks ' + feature,
      );
    const billing = await page.locator('#billing').innerText();
    for (const topic of [/hourly rate/i, /currency/i, /CSV/, /budget/i, /six-month trend/i])
      assert.match(billing, topic);
    assert.doesNotMatch(await page.content(), /by day or week\b|invoic/i);

    const organization = node('Organization');
    assert.equal(app.publisher['@id'], organization['@id']);
    assert.equal(organization.logo, home + 'assets/mark.svg');
    assert.equal(organization.contactPoint.url, await page.getByText('Report a bug').getAttribute('href'));
    assert.equal(node('WebSite').url, home);
    const questions = await page.locator('#faq details').evaluateAll((items) =>
      items.map((item) => ({
        name: item.querySelector('summary').textContent.trim(),
        text: item.querySelector('p').textContent.trim().replace(/\s+/g, ' '),
      })),
    );
    assert.deepEqual(
      node('FAQPage').mainEntity.map(({ name, acceptedAnswer }) => ({ name, text: acceptedAnswer.text })),
      questions,
    );
    assert.equal(await page.locator('main ul.benefits > li').count(), 3);
    assert.deepEqual(await page.locator('img').evaluateAll((imgs) => imgs.map((img) => img.loading)), [
      'eager',
      'eager',
      'eager',
      'lazy',
    ]);

    if (process.env.WEBSITE_PREVIEWS && (width === 1440 || width === 390)) {
      await page.evaluate(() => {
        document.activeElement.blur();
        window.scrollTo(0, 0);
      });
      await page.screenshot({
        path:
          process.env.WEBSITE_PREVIEWS + '/' + (mobile ? 'phone' : 'desktop') + '-' + colorScheme + '.png',
        fullPage: true,
      });
    }

    // Phones have no download section, so the billing guide link precedes the questions.
    await page.locator(desktop ? '#download .more' : '#billing .more').focus();
    await page.keyboard.press('Tab');
    assert.ok(await page.locator('summary:focus-visible').isVisible());
    await page.keyboard.press('Enter');
    assert.ok(await page.locator('details[open] p').isVisible());
    if (width === 1440 || width === 390) {
      const lightImage = await timeline.evaluate(async (img) => {
        await img.decode();
        // Check the pixels too, so swapped image contents fail even with the right filenames.
        const canvas = document.createElement('canvas');
        canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d');
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, 1, 1);
        return ctx
          .getImageData(0, 0, 1, 1)
          .data.slice(0, 3)
          .every((channel) => channel > 180);
      });
      assert.equal(lightImage, !isDark);
    }
    if (!noScript && [390, 320, 1440, 1280].includes(width)) {
      await page.keyboard.press('Space');
      await auditLanding(page);
    }
    if (width === 1440 || width === 390) {
      await page.locator('#full-size').focus();
      await page.emulateMedia({ colorScheme: isDark ? 'light' : 'dark' });
      await page.waitForFunction((previous) => {
        const img = document.querySelector('.screen img');
        return img.complete && img.naturalWidth && img.currentSrc !== previous;
      }, screenshot);
      const current = await timeline.evaluate((img) => img.currentSrc);
      await page.waitForFunction((url) => document.getElementById('full-size').href === url, current);
      assert.equal(await page.locator('.screen a:visible').evaluate((link) => link.href), current);
      assert.ok(await page.locator('#full-size:focus-visible').isVisible());
    }
    // Check narrow screens with text doubled independently of viewport width.
    await page.evaluate(() => {
      document.documentElement.style.fontSize = '200%';
    });
    assert.ok(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      'Horizontal overflow with 200% text at ' + width,
    );
    if ((width === 320 && target) || width === 1440) {
      const about = page.locator('footer').getByRole('link', { name: 'About' });
      assert.equal(await about.evaluate((link) => link.href), home + 'about.html');
      await about.click();
      await page.waitForURL(home + 'about.html');
      assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), page.url());
      assert.equal(await page.locator('h1').innerText(), 'About Clockstitch');
      await scan(page, 'About');
      await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      await page.getByRole('link', { name: 'Back to Clockstitch' }).click();
      await page.waitForURL(home);
      for (const [label, file] of [
        ['Privacy', 'privacy.html'],
        ['License terms', 'terms.html'],
      ]) {
        await page.locator('footer').getByRole('link', { name: label }).click();
        await page.waitForURL(home + file);
        assert.equal(await page.locator('link[rel=canonical]').getAttribute('href'), page.url());
        assert.equal(await page.locator('h1').innerText(), label);
        if (file === 'terms.html') {
          const license = readFileSync(new URL('../LICENSE', site), 'utf8');
          const terms = await page.locator('main h2, main p').allTextContents();
          assert.equal(terms.join(' ').replace(/\s+/g, ' ').trim(), license.replace(/\s+/g, ' ').trim());
        }
        if (file === 'privacy.html') {
          const privacy = (await page.locator('main').innerText()).replace(/\s+/g, ' ');
          assert.match(privacy, /about every six hours/);
          assert.match(privacy, /downloads the installer in the background/);
        }
        await scan(page, label);
        await page.evaluate(() => (document.documentElement.style.fontSize = '200%'));
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
        await page.locator('header .wordmark').click();
        await page.waitForURL(home);
      }
      await audit404(page, home);
    }
    assert.ok(
      ![...files].some((file) => /\/clockstitch-v1\.(jpg|mp4)$/.test(file)),
      'Share assets fetched while browsing',
    );
    assert.deepEqual(errors, []);
    console.log(
      colorScheme,
      platform,
      width,
      target ?? (noScript ? 'no script' : mobile ? 'mobile' : 'chooser'),
      size,
      'bytes',
    );
    await page.close();
  }
} finally {
  await browser.close();
}
