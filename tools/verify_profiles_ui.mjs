/* Runs in the same local-only Chromium harness as the results pages. */
import assert from 'node:assert/strict';
import { join } from 'node:path';

export async function verifyProfiles(pageAt, origin, index, output) {
  const sun = index.profiles?.['skater-long-sun'];
  if (index.current_season !== '2026/27') return false;
  assert.ok(sun);
  const url = '/athletes/' + sun + '/?distance=1000&season=2026-27';
  const { page, context } = await pageAt(origin, url, 1280);
  try {
    await page.emulateMedia({ reducedMotion: 'reduce' });
    const json = await page.evaluate(() =>
      performance
        .getEntriesByType('resource')
        .map((r) => new URL(r.name).pathname)
        .filter((p) => p.endsWith('.json'))
    );
    assert.deepEqual(json, []);
    // A slow or filtered JSON endpoint must not block even the first visit.
    await page.route(/\/data\/(?:profiles|careers)\//, (route) => route.abort('connectionreset'));
    for (const width of [1280, 820, 390, 320]) {
      await page.setViewportSize({ width, height: 956 });
      await page.emulateMedia({ colorScheme: width === 390 ? 'dark' : 'light' });
      for (const scale of ['100%', '150%']) {
        const result = await page.evaluate((scale) => {
          document.documentElement.style.fontSize = scale;
          const plot = document.querySelector('.sk-plot').getBoundingClientRect();
          const points = Array.from(document.querySelectorAll('.sk-point'));
          const positions = points.map((point, i) => {
            const { left, right } = point.getBoundingClientRect();
            const center = plot.x + (plot.width * (i + 0.5)) / points.length;
            const num = point.querySelector('.num').getBoundingClientRect();
            return Math.abs((left + right) / 2 - center) < 1 && num.top >= plot.top - 1;
          });
          const clash = Array.from(document.querySelectorAll('.sk-heat > summary')).some((s) => {
            const a = s.querySelector('.sk-round').getBoundingClientRect();
            const b = s.querySelector('.sk-race-place').getBoundingClientRect();
            return a.right > b.left + 1 && a.top < b.bottom;
          });
          return { clash, positions, overflow: document.documentElement.scrollWidth > innerWidth };
        }, scale);
        assert.ok(result.positions.length >= 5 && result.positions.every(Boolean));
        assert.equal(
          result.overflow || result.clash,
          false,
          'Athlete results overlap at ' + width + ' ' + scale
        );
      }
      await page.evaluate(() => (document.documentElement.style.fontSize = ''));
      if ([390, 1280].includes(width))
        await page.screenshot({ path: join(output, 'screenshots', 'athlete-' + width + '.png') });
    }
    await page.locator('.sk-personal-best').click();
    await page.waitForSelector('.sk-laps');
    assert.equal(await page.locator('.sk-laps tbody tr').count(), 9);
    assert.equal(await page.locator('.sk-trace b').count(), 9);
    assert.equal(await page.locator('.to-top').isVisible(), false);
    await page.locator('.sk-up').click();
    await page.waitForFunction(() => scrollY === 0);
    await page.waitForURL(/heat=/);
    const linked = page.url();
    await page.reload();
    await page.waitForSelector('.sk-laps');
    assert.equal(
      new URL(linked).searchParams.get('heat'),
      await page.locator('.sk-heat[open]').getAttribute('data-heat')
    );
    await page.locator('.sk-help').click();
    await page.waitForSelector('.sk-definitions');
    await page.keyboard.press('Escape');
    await page.locator('.sk-compare-btn').click();
    await page.locator('dialog input').fill('张子夏');
    await page.locator('.sk-candidate').click();
    await page.waitForSelector('.sk-comparison');
    assert.equal(await page.locator('.sk-joint-row').count(), 3);
    assert.equal(
      await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
      true
    );
    await page.locator('.sk-compare .sk-icon').click();
    await page.locator('[data-signal="gain"]').click();
    await page.waitForSelector('.sk-sample-head');
    assert.equal(await page.locator('.sk-sample-line').count(), 7);
    await page.goto(origin + '/athletes/wu-dajing/');
    await page.waitForSelector('.career-row');
    assert.match(await page.locator('h1').textContent(), /武大靖/);
    // The regular directory and results page must keep their own navigation.
    await page.goto(origin + '/athletes/?q=Sunlong');
    await page.waitForSelector('.directory-card');
    assert.equal(
      await page.locator('.directory-card').getAttribute('href'),
      '/athletes/' + sun + '/'
    );
    await page.locator('.directory-card').click();
    await page.waitForSelector('.sk-profile');
    await page.locator('.sk-back').click();
    await page.waitForSelector('.directory-card');
    assert.equal(await page.locator('input[name=q]').inputValue(), 'Sunlong');
    await page.goto(origin + '/events/2026-27/beijing/?view=athletes&country=CHN');
    await page
      .locator('.athlete-card a.profile-name[href*="' + sun + '"]')
      .first()
      .click();
    await page.waitForSelector('.sk-profile');
    assert.equal(await page.locator('.sk-profile h1').textContent(), '孙龙');
    await page.goto(origin + '/events/2026-27/beijing/');
    await page.locator('.competition-open').first().click();
    const racer = page.locator('.competition-dialog[open] a.profile-name').first();
    const meters = new URL(await racer.evaluate((a) => a.href)).searchParams.get('distance');
    assert.ok(['500', '1000', '1500'].includes(meters));
    await racer.click();
    await page.waitForSelector('.sk-profile');
    assert.equal(
      await page.locator('.sk-controls [aria-pressed=true]').getAttribute('data-value'),
      meters
    );
    const meet = index.events.find((e) => e.season === '2026/27' && e.id.includes('beijing'));
    if (meet) {
      await page.goto(origin + '/results/events/' + meet.id + '/');
      const target = page
        .locator('.result-row a.profile-name[href*="' + sun + '"][href*="distance=1000"]')
        .first();
      await target.click();
      await page.waitForSelector('.sk-profile');
      assert.equal(await page.locator('.sk-controls [aria-pressed=true]').textContent(), '1000 米');
      assert.equal(await page.locator('select[name=season]').inputValue(), '2026/27');
    }
  } finally {
    await context.close();
  }
  const saved = await pageAt(origin, url, 390, true);
  try {
    await saved.page.evaluate(async () => {
      await navigator.serviceWorker.ready;
    });
    await saved.page.reload();
    await saved.page.waitForSelector('.sk-trend');
    await saved.page.locator('.sk-compare-btn').click();
    await saved.page.locator('dialog input').fill('张子夏');
    await saved.page.locator('.sk-candidate').click();
    await saved.page.waitForSelector('.sk-comparison');
    const peer = new URL(saved.page.url()).searchParams.get('vs');
    assert.match(peer, /^ath-[a-f0-9]{20}$/);
    await saved.page.goto(origin + '/athletes/wu-dajing/');
    await saved.page.waitForSelector('.career-row');
    await saved.context.setOffline(true);
    await saved.page.goto(origin + '/athletes/' + peer + '/?distance=1000');
    await saved.page.waitForSelector('.sk-profile');
    assert.equal(await saved.page.locator('h1').textContent(), '张子夏');
    await saved.page.goto(origin + url + '&vs=' + peer);
    await saved.page.waitForSelector('.sk-trend');
    await saved.page.waitForSelector('.sk-comparison');
    assert.equal(await saved.page.locator('h1').textContent(), '孙龙');
    await saved.page.locator('.sk-personal-best').click();
    await saved.page.waitForSelector('.sk-laps');
  } finally {
    await saved.context.close();
  }
  return true;
}
