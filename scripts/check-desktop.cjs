const assert = require('node:assert/strict');
const { chromium } = require(process.env.CPTIMER_PLAYWRIGHT_MODULE || 'playwright');

const base = `http://127.0.0.1:${process.env.CPTIMER_DESKTOP_PORT || 47321}`;

async function records(page, table) {
  return page.evaluate(async (name) => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open('cube-timer');
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const rows = await new Promise((resolve, reject) => {
      const request = db.transaction(name).objectStore(name).getAll();
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    db.close();
    return name === 'videos' ? rows.map(row => row.blob.size) : rows;
  }, table);
}

async function run() {
  const browser = await chromium.launch({
    executablePath: process.env.CPTIMER_CHROMIUM,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream'],
  });
  try {
    const context = await browser.newContext({ permissions: ['camera'], serviceWorkers: 'block' });
    const page = await context.newPage();
    await page.goto(base);
    await page.getByRole('button', { name: 'Turn camera on', exact: true }).click();
    await page.getByLabel('Camera preview', { exact: true }).waitFor();
    await page.keyboard.down('Space');
    await page.waitForTimeout(480);
    await page.keyboard.up('Space');
    await page.waitForTimeout(1400);
    await page.keyboard.press('KeyX');
    await page.getByRole('dialog').waitFor();
    for (let i = 0; i < 50 && !(await records(page, 'videos')).length; i++) await page.waitForTimeout(100);
    assert((await records(page, 'solves'))[0]?.scramble?.length > 10, 'saved the generated scramble');
    assert((await records(page, 'videos'))[0] > 0, 'saved the camera video');
    await context.close();

    const reviewContext = await browser.newContext({ serviceWorkers: 'block' });
    const reviewPage = await reviewContext.newPage();
    await reviewPage.goto(base);
    await reviewPage.getByRole('button', { name: 'Turn camera on', exact: true }).waitFor();
    await reviewPage.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('cube-timer');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction(['sessions', 'solves'], 'readwrite');
      const sessions = tx.objectStore('sessions').getAll();
      sessions.onsuccess = () => {
        const moves = ['U', "U'", 'U', "U'", 'U', "U'", 'r2'].map((m, i) => ({
          move: { family: m[0], amount: m === 'r2' ? 2 : m.endsWith("'") ? -1 : 1 },
          startMs: i * 170, endMs: (i + 1) * 170, confidence: 1,
        }));
        tx.objectStore('solves').put({
          id: 'desktop-review-fixture', sessionId: sessions.result.find(s => s.event === '333').id,
          scramble: 'Rw2', timeMs: 1500, penalty: 'OK', finishedAt: Date.now(),
          reconstruction: { source: 'video', moves },
        });
      };
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
      db.close();
    });
    await reviewPage.reload();
    await reviewPage.getByRole('region', { name: 'Solves', exact: true }).locator('tbody tr').first().click();
    const review = reviewPage.getByRole('region', { name: 'CFOP decision review' });
    await review.getByText('Blunder', { exact: true }).click();
    await review.getByRole('button', { name: 'Jump to decision' }).click();
    assert.match(await review.innerText(), /Same-state replacement Rw2/);
    console.log('Desktop timer, capture, auto-open, local engine review and replay jump passed.');
  } finally {
    await browser.close();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
