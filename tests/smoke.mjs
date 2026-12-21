// Smoke test: serve the static app and check layout, robustness guards and the easter egg.
// Usage: node tests/smoke.mjs   (requires the `playwright` package and Chromium)
import { chromium } from 'playwright';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
const TYPES = { '.woff2': 'font/woff2', '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json', '.png': 'image/png' };
const server = http.createServer((req, res) => {
  let file = path.join(ROOT, decodeURIComponent(new URL(req.url, 'http://x').pathname));
  // Like GitHub Pages, a directory serves its index.html (the worker precaches './')
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!(file === ROOT || file.startsWith(ROOT + path.sep)) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise(r => server.listen(0, '127.0.0.1', r));
const URL_ = `http://127.0.0.1:${server.address().port}/index.html`;

const results = [];
const check = (name, ok, extra = '') => results.push({ name, ok, extra });
// CHROMIUM_PATH lets a preinstalled browser be used when its version differs from the pinned one
const browser = await chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
// Privacy: the app may only talk to its own origin and the GitHub API (mocked per test).
// Anything else is recorded and blocked.
const thirdParty = [];
const newCtx = opts => browser.newContext({ serviceWorkers: 'block', ...opts }).then(async c => {
  await c.route('**/*', r => {
    const u = new URL(r.request().url());
    if (u.hostname === '127.0.0.1' || u.protocol === 'data:' || u.protocol === 'blob:') return r.continue();
    if (u.hostname !== 'api.github.com') thirdParty.push(u.href);
    return r.abort();
  });
  return c;
});
// Page errors plus Content Security Policy violations reported by the browser
const watchErrors = p => {
  const errs = [];
  p.on('pageerror', e => errs.push(e.message));
  p.on('console', m => { if (m.type() === 'error' && /Content Security Policy/i.test(m.text())) errs.push(m.text()); });
  return errs;
};

// Contents of the local backups
const BACKUPS = () => Object.keys(localStorage).filter(k => k.startsWith('diluizione_backup_')).sort().map(k => localStorage.getItem(k));
const SAMPLE = [
  { id: 's1', product: 'Prodotto di prova con un nome piuttosto lungo', date: '2020-03-01', price: 1234.56, category: 'Laptop' },
  { id: 's2', product: 'Cuffie', date: '2022-06-15', price: 99, category: 'Audio' },
  { id: 's3', product: 'Telefono', date: '2021-01-10', price: 650, category: 'Smartphone', retired: true, retiredDate: '2024-01-10' }
];

try {
  {
    // A fresh install ships no personal data: empty state, nothing seeded
    const ctx = await newCtx({ viewport: { width: 360, height: 740 } });
    const p = await ctx.newPage(); const errs = watchErrors(p);
    await p.goto(URL_); await p.waitForSelector('#productList .empty');
    check('fresh install starts empty', await p.evaluate(() => items.length === 0 && JSON.parse(localStorage.getItem('diluizione_data')).items.length === 0));
    check('no JS errors on empty start', !errs.length, errs.join(' | '));
    await ctx.close();
  }
  for (const [w, h] of [[320, 640], [360, 740], [820, 1180], [1280, 900]]) for (const colorScheme of ['light', 'dark']) {
    const ctx = await newCtx({ viewport: { width: w, height: h }, colorScheme });
    // The app starts empty: load fictitious sample rows so the table layout is exercised
    await ctx.addInitScript(rows => { if (!localStorage.getItem('diluizione_data')) localStorage.setItem('diluizione_data', JSON.stringify({ items: rows, lastModified: '2024-01-01T00:00:00.000Z' })); }, SAMPLE);
    const p = await ctx.newPage(); const errs = watchErrors(p);
    await p.goto(URL_); await p.waitForSelector('#productList .product');
    const [sw, iw] = await p.evaluate(() => [document.documentElement.scrollWidth, innerWidth]);
    check(`no horizontal scroll ${w}px ${colorScheme}`, sw <= iw, `${sw}>${iw}`);
    check(`rows and actions fit ${w}px ${colorScheme}`, await p.evaluate(() => {
      toggleProduct('s1');
      // The moving layers of the chart are transparent and clipped: what they carry is checked
      return document.documentElement.scrollWidth <= innerWidth && [...document.querySelectorAll('.product *:not(.scrub, .scrub-y, .marker, .marker-y)')].every(el => { const r = el.getBoundingClientRect(); return !r.width || (r.left >= 0 && r.right <= innerWidth); });
    }));
    check(`no JS errors ${w}px ${colorScheme}`, !errs.length, errs.join(' | '));
    await ctx.close();
  }

  const ctx = await newCtx({ viewport: { width: 360, height: 740 } });
  const p = await ctx.newPage(); const errs = watchErrors(p);
  await p.goto(URL_);

  check('milestone guard on huge price', await p.evaluate(() => getMilestoneDate({ price: 3e7, date: '2024-01-01' }, 0.25) === null));
  await p.evaluate(() => localStorage.setItem('diluizione_data', JSON.stringify({ items: [
    { id: 'a', product: 'Big', date: '2024-01-01', price: 3e7, category: 'Altro' },
    { id: 'b', product: 'Ok', date: '2024-01-01', price: 100, category: 'Audio' }] })));
  await p.reload();
  check('app renders with oversized price stored', await p.$$eval('#productList .product', r => r.length) === 1);

  await p.evaluate(() => localStorage.setItem('diluizione_data', '{oops'));
  await p.reload();
  check('corrupt storage is backed up', (await p.evaluate(BACKUPS)).includes('{oops'));

  check('duplicate ids are regenerated', await p.evaluate(() => {
    const ids = normalizeItems([{ id: 'x', product: 'a', date: '2024-01-01', price: 1 }, { id: 'x', product: 'b', date: '2024-01-01', price: 2 }]).map(i => i.id);
    return ids[0] !== ids[1];
  }));
  check('malformed remote payload rejected', await p.evaluate(() => { try { parseRemoteItems({ items: 'x' }); return false; } catch { return true; } }));
  check('future remote timestamp clamped', await p.evaluate(() => clampTimestamp('9999-12-31T00:00:00Z') < '2100'));
  check('quota error rolls back', await p.evaluate(() => {
    const orig = Storage.prototype.setItem;
    Storage.prototype.setItem = () => { throw new DOMException('full', 'QuotaExceededError'); };
    const n = items.length;
    items.push({ id: 'z', product: 'z', date: '2024-01-01', price: 5, category: 'Altro' });
    const ok = afterModification();
    Storage.prototype.setItem = orig;
    return ok === false && items.length === n;
  }));

  // Data integrity fixes (batch 11)
  check('retired date one day ahead is kept', await p.evaluate(() => {
    const t = new Date(Date.parse(today()) + 86400000).toISOString().slice(0, 10);
    return normalizeItems([{ product: 'x', date: '2024-01-01', price: 10, retired: true, retiredDate: t }])[0].retiredDate === t;
  }));
  check('retired item without date gets one (no ageing)', await p.evaluate(() =>
    normalizeItems([{ product: 'x', date: '2024-01-01', price: 10, retired: true }])[0].retiredDate === today()));
  check('retired date far in the future clamped to today', await p.evaluate(() =>
    normalizeItems([{ product: 'x', date: '2024-01-01', price: 10, retired: true, retiredDate: '2999-01-01' }])[0].retiredDate === today()));
  check('rejected edit leaves item intact', await p.evaluate(() => {
    items = normalizeItems([{ id: 'r', product: 'Old', date: '2020-01-01', price: 100, category: 'Audio', retired: true, retiredDate: '2021-01-01' }]);
    openModal('r');
    document.getElementById('fDate').value = '2022-06-01';
    document.getElementById('fPrice').value = '5';
    saveProduct();
    closeModal();
    const i = items[0];
    return i.date === '2020-01-01' && i.price === 100 && i.retiredDate === '2021-01-01';
  }));
  check('stale category filter resets', await p.evaluate(() => {
    filterCategory = 'Drone';
    items = normalizeItems([{ product: 'a', date: '2024-01-01', price: 10, category: 'Audio' }]);
    render();
    return filterCategory === 'all' && document.querySelectorAll('#productList .product').length === 1;
  }));
  check('second confirm cancels the first', await p.evaluate(async () => {
    const first = showConfirm('a');
    showConfirm('b');
    const r = await first;
    closeConfirm(false);
    return r === false;
  }));

  // UI wiring: every control now goes through delegated listeners instead of inline handlers
  await p.evaluate(rows => {
    localStorage.clear();
    localStorage.setItem('diluizione_data', JSON.stringify({ items: [...rows, { id: 'd', product: 'Drone di prova', date: '2021-05-01', price: 800, category: 'Drone' }], lastModified: '2024-01-01T00:00:00.000Z' }));
  }, SAMPLE);
  await p.reload(); await p.waitForSelector('#productList .product');
  await p.click('[data-action="toggleSettings"]');
  check('settings open', await p.isVisible('#settingsPanel'));
  await p.click('[data-action="setTheme"][data-arg="light"]');
  check('theme button works', await p.getAttribute('html', 'data-theme') === 'light');
  await p.keyboard.press('Escape');
  await p.waitForSelector('#settingsPanel', { state: 'hidden' });
  check('Escape closes settings and restores focus', await p.evaluate(() => document.activeElement.dataset.action === 'toggleSettings'));
  await p.click('header [data-action="openModal"]');
  check('add button opens modal', await p.isVisible('#modalOverlay.active') && !(await p.isVisible('#editFields')));
  await p.click('#modalSaveBtn');
  check('empty form shows the error next to the field', (await p.textContent('#fProductErr')).length > 0 && await p.isVisible('#modalOverlay.active'));
  await p.fill('#fProduct', 'Test CSP'); await p.fill('#fPrice', '1.042,50');
  check('form previews the cost per day', (await p.textContent('#preview')).includes('1.042,50'));
  await p.press('#fPrice', 'Enter');
  check('save adds product', !(await p.isVisible('#modalOverlay.active')) && (await p.textContent('#productList')).includes('Test CSP'));
  check('Italian price format parsed', await p.evaluate(() => items.some(i => i.product === 'Test CSP' && i.price === 1042.5)));
  check('new product is opened in the list', await p.isVisible('.product.open:has-text("Test CSP") .curve'));
  const markerX = () => p.evaluate(() => {
    const m = document.querySelector('.product.open .marker'), box = m.parentElement.getBoundingClientRect();
    return { on: m.classList.contains('show'), x: (m.getBoundingClientRect().left - box.left) / box.width, label: m.textContent };
  });
  const seen = [];
  for (const g of ['1', '0.5', '0.25']) { await p.hover(`.product.open .step[data-goal="${g}"]`); await p.waitForTimeout(750); seen.push(await markerX()); }
  check('hovering a goal moves the marker to its date', seen.every(s => s.on && s.label) && seen[0].x < seen[1].x && seen[1].x < seen[2].x && Math.abs(seen[2].x - 1 / 1.06) < 0.02, JSON.stringify(seen));
  await p.hover('.product.open .p-facts');
  check('marker leaves with the pointer', !(await markerX()).on);
  // Time travel: drag today's point (bought today: there is only a future)
  const grab = async frac => {
    const d = await p.locator('.product.open .scrub-dot').boundingBox(), c = await p.locator('.product.open .curve').boundingBox();
    await p.mouse.move(d.x + d.width / 2, d.y + d.height / 2); await p.mouse.down();
    await p.mouse.move(c.x + c.width * frac, c.y + 20, { steps: 8 }); await p.waitForTimeout(600);
  };
  const scrubState = () => p.evaluate(() => ({ day: scrub.day, days: scrub.c.days, max: scrub.c.max, price: scrub.item.price,
    tip: document.querySelector('.product.open .scrub-tip').textContent, away: !!document.querySelector('.product.open .away') }));
  await grab(0.5); await p.mouse.up();
  let sc = await scrubState();
  check('dragging the point previews a future cost', sc.away && Math.abs(sc.day / sc.max - 0.5) < 0.02 && sc.tip.includes('tra ') &&
    sc.tip.includes((sc.price / sc.day).toFixed(2).replace('.', ',')), JSON.stringify(sc));
  {
    // The point must move while the pointer moves, not only when it stops
    const d = await p.locator('.product.open .scrub-dot').boundingBox(), y = d.y + d.height / 2;
    await p.mouse.move(d.x + d.width / 2, y); await p.mouse.down();
    await p.evaluate(() => { window.days = []; const f = () => { if (!window.days) return; window.days.push(scrub.day); requestAnimationFrame(f); }; requestAnimationFrame(f); });
    for (let k = 1; k <= 60; k++) { await p.mouse.move(d.x + d.width / 2 - k * 3, y); await p.waitForTimeout(8); }
    const days = await p.evaluate(() => { const l = days; window.days = null; return l; });
    await p.mouse.up(); await p.waitForTimeout(700);
    const still = days.slice(5, -3).filter((v, i, l) => i && v === l[i - 1]).length;
    check('the point follows a moving pointer frame by frame', days.length > 15 && still < days.length / 3, `${still} still frames of ${days.length}`);
  }
  await grab(1.5); sc = await scrubState();
  check('drag stops at the end of the chart', sc.day === sc.max);
  await p.mouse.move(0, 300, { steps: 5 }); await p.waitForTimeout(700); sc = await scrubState(); await p.mouse.up();
  check('drag stops at the purchase', sc.day === 1);
  await p.keyboard.press('PageUp'); await p.waitForTimeout(700);
  check('keyboard moves the point', (await scrubState()).day === 366 && (await p.getAttribute('.product.open .scrub-dot', 'aria-valuenow')) === '366');
  await p.click('.product.open .back-today'); await p.waitForTimeout(800); sc = await scrubState();
  check('back to today', sc.day === sc.days && !sc.away && await p.evaluate(() => items.find(i => i.product === 'Test CSP').price === 1042.5));
  await p.click('.product:has-text("Test CSP") [data-action="edit"]');
  check('edit opens modal with edit fields', await p.isVisible('#editFields'));
  await p.mouse.click(5, 5);
  check('click on overlay closes modal', !(await p.isVisible('#modalOverlay.active')));
  const inList = async () => (await p.textContent('#productList')).includes('Test CSP');
  await p.click('.product:has-text("Test CSP") [data-action="delete"]');
  check('delete acts at once', !(await inList()));
  await p.click('.toast:has-text("eliminato") button');
  check('delete can be undone, tombstone included', await inList() && await p.evaluate(() => !Object.keys(deleted).length));
  await p.click('.product:has-text("Test CSP") [data-action="retire"]');
  check('retire moves the product out of the active list', !(await inList()));
  await p.click('[data-action="setView"][data-arg="retired"]');
  check('retired view lists it', await inList() && await p.isVisible('#retiredSummary'));
  await p.click('.toast:has-text("ritirato") button');
  check('retire can be undone', await p.evaluate(() => view === 'active' && items.some(i => i.product === 'Test CSP' && !i.retired && i.retiredDate === null)));
  await p.waitForTimeout(700); // smooth scroll
  await p.click('.bubble[data-id="d"]');
  check('bubble opens its product', await p.isVisible('.product.open[data-id="d"]'));
  check('goal reached is celebrated once', await p.evaluate(() => {
    const n = () => [...document.querySelectorAll('.toast')].filter(t => t.textContent.includes('Traguardo')).length;
    items.find(i => i.id === 'd').date = '2000-01-01'; render(); const first = n(); render();
    const again = n(); items.find(i => i.id === 'd').date = '2021-05-01'; render();
    return first === 1 && again === 1;
  }));
  await p.click('[data-action="filterCategory"][data-arg="Drone"]');
  check('category filter works', await p.$$eval('#productList .product', r => r.length) === 1);
  await p.click('[data-action="filterCategory"][data-arg="all"]');
  check('search filters the list', await p.evaluate(() => {
    const input = document.getElementById('searchInput'), n = () => document.querySelectorAll('#productList .product').length;
    const type = v => { input.value = v; input.dispatchEvent(new Event('input')); return n(); };
    const all = n();
    return type('cuffie') === 1 && type('zzz') === 0 && type('') === all;
  }));
  check('icon picked from the product name, category as fallback', await p.evaluate(() => {
    const got = (product, category = 'Altro') => productIcon({ product, category }).match(/#i-([\w-]+)/)[1];
    return got('Robot aspirapolvere') === 'robot-vacuum' && got('GeForce RTX 5060') === 'gpu' && got('Dock eGPU') === 'gpu-dock' &&
      got('iPad mini 5') === 'tablet-home' && got('iPad Air 4') === 'tablet-full' && got('MacBook Pro 16"') === 'laptop-bar' &&
      got('MacBook Pro 16 M3') === 'laptop-notch' && got('Qualcosa', 'Gaming') === 'Gaming' &&
      PRODUCT_ICONS.every(([, name]) => document.getElementById('i-' + name));
  }));
  check('dynamic styles applied via CSSOM', await p.$eval('.bar i', el => el.style.width !== '' && !el.hasAttribute('data-css')));

  for (let i = 0; i < 7; i++) await p.click('header h1 .logo');
  check('easter egg after 7 logo taps', (await p.textContent('#toastWrap').catch(() => '') || '').includes('caffè'));
  check('no JS errors in robustness run', !errs.length, errs.join(' | '));

  {
    // Touch has no hover: a tap shows the goal on the curve, a second tap hides it
    const c = await newCtx({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
    await c.addInitScript(rows => localStorage.setItem('diluizione_data', JSON.stringify({ items: rows, lastModified: '2024-01-01T00:00:00.000Z' })), SAMPLE);
    const q = await c.newPage(); const qerrs = watchErrors(q);
    await q.goto(URL_);
    await q.tap('.product[data-id="s1"] .product-head');
    await q.waitForTimeout(400);
    const on = () => q.evaluate(() => !!document.querySelector('.marker.show'));
    await q.tap('.step[data-goal="0.5"]'); const first = await on();
    await q.tap('.step[data-goal="0.5"]'); const second = await on();
    const box = await q.locator('.curve').boundingBox();
    await q.touchscreen.tap(box.x + box.width * 0.2, box.y + 60); await q.waitForTimeout(700);
    check('tap on the chart moves the point there', await q.evaluate(() => scrub.day < scrub.c.days && Math.abs(scrub.c.x(scrub.day) - 0.2) < 0.03));
    check('tap shows and hides the goal marker', first && !second && !qerrs.length, qerrs.join(' | '));
    await c.close();
  }

  // Gist sync against a mocked GitHub API
  const REMOTE = { items: [{ id: 'real', product: 'Dato vero', date: '2024-01-01', price: 100, category: 'Audio' }], lastModified: '2025-01-01T00:00:00.000Z' };
  const syncCtx = async (gist, status = 200) => {
    const c = await newCtx({ viewport: { width: 360, height: 740 } });
    const log = [];
    await c.route('https://api.github.com/**', async r => {
      const req = r.request();
      log.push({ method: req.method(), body: req.postData() });
      if (status !== 200) return r.fulfill({ status, body: '{}' });
      if (req.method() === 'PATCH' || req.method() === 'POST') {
        gist.content = JSON.parse(req.postData()).files['diluizione_data.json'].content;
        return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'abc123' }) });
      }
      const files = gist.content ? { 'diluizione_data.json': { content: gist.content } } : {};
      return r.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ id: 'abc123', files }) });
    });
    return { c, log };
  };
  const configure = async (q, { gistId = 'abc123', pass = '' } = {}) => {
    if (!(await q.isVisible('#inputToken'))) await q.click('[data-action="toggleSettings"]');
    await q.fill('#inputToken', 'tok'); await q.fill('#inputGistId', gistId); await q.fill('#inputPassphrase', pass);
    await q.click('[data-action="configureSync"]');
  };
  const synced = q => q.waitForFunction(() => document.getElementById('syncBadge').dataset.state === 'ok' && !syncRunning);
  // A device already linked to the Gist, with the given local data and last-sync point
  const linkedDevice = async (c, local, base) => {
    const q = await c.newPage(); const qerrs = watchErrors(q);
    await q.addInitScript(([local, base]) => {
      if (localStorage.getItem('test_init')) return;
      localStorage.setItem('test_init', '1');
      localStorage.setItem('diluizione_data', JSON.stringify(local));
      localStorage.setItem('sync_token', 'tok'); localStorage.setItem('sync_gist_id', 'abc123');
      if (base) localStorage.setItem('sync_base', base);
    }, [local, base]);
    await q.goto(URL_);
    await synced(q);
    return { q, qerrs };
  };
  const ids = gist => JSON.parse(gist.content).items.map(i => i.id).sort().join(',');
  {
    // New, empty device linking an existing Gist: the Gist wins, no prompt, no overwrite
    const gist = { content: JSON.stringify(REMOTE) };
    const { c, log } = await syncCtx(gist);
    const q = await c.newPage(); const qerrs = watchErrors(q);
    await q.goto(URL_); await q.waitForSelector('#productList .empty');
    await configure(q);
    await q.waitForFunction(() => items.length === 1 && items[0].id === 'real');
    await q.reload(); await q.waitForSelector('#productList .product');
    await q.waitForTimeout(300);
    check('empty fresh data never overwrites the Gist', !log.some(l => l.method === 'PATCH') && JSON.parse(gist.content).items[0].id === 'real');
    check('no JS errors in sync run', !qerrs.length, qerrs.join(' | '));
    await c.close();
  }
  {
    // Real local data + "Annulla": local data is uploaded right away, as the prompt says
    const gist = { content: JSON.stringify(REMOTE) };
    const { c, log } = await syncCtx(gist);
    const q = await c.newPage();
    await q.goto(URL_);
    await q.evaluate(() => localStorage.setItem('diluizione_data', JSON.stringify({ items: [{ id: 'mine', product: 'Locale', date: '2024-01-01', price: 50, category: 'Audio' }], lastModified: '2024-06-01T00:00:00.000Z' })));
    await q.reload(); await q.waitForSelector('#productList .product');
    await configure(q);
    await q.click('[data-action="closeConfirm"][data-arg="false"]');
    await q.waitForFunction(() => document.getElementById('syncBadge').dataset.state === 'ok');
    check('"Annulla" pushes local data to the Gist', log.some(l => l.method === 'PATCH') && JSON.parse(gist.content).items[0].id === 'mine');
    await c.close();
  }
  {
    // Two devices edit at the same time: the stale one merges instead of overwriting
    const T1 = new Date(Date.now() - 2 * 86400000).toISOString(), T2 = new Date(Date.now() - 86400000).toISOString();
    const real = { ...REMOTE.items[0], updatedAt: T1 };
    const gist = { content: JSON.stringify({ items: [real], lastModified: T1 }) };
    const { c, log } = await syncCtx(gist);
    const { q, qerrs } = await linkedDevice(c, { items: [real], lastModified: T1 }, T1);
    check('in-sync device does not write', !log.some(l => l.method === 'PATCH'));
    // Meanwhile another device deletes "real" and adds "other"
    gist.content = JSON.stringify({ items: [{ id: 'other', product: 'Altro device', date: '2024-02-01', price: 30, category: 'Audio', updatedAt: T2 }], deleted: { real: T2 }, lastModified: T2 });
    // ...and this stale device adds a product
    await q.evaluate(() => { items.push({ id: 'mine', product: 'Nuovo', date: '2024-03-01', price: 20, category: 'Audio', retired: false, retiredDate: null, notes: '', updatedAt: nowIso() }); afterModification(); });
    await q.waitForFunction(() => items.some(i => i.id === 'other'));
    await synced(q);
    check('concurrent edits merged, nothing overwritten', ids(gist) === 'mine,other', ids(gist));
    check('deletion from the other device kept', !(await q.evaluate(() => items.some(i => i.id === 'real'))));
    check('local data backed up before the merge', (await q.evaluate(BACKUPS)).some(b => b.includes('"real"')));

    // An emptied Gist does not silently wipe this device
    gist.content = JSON.stringify({ items: [], lastModified: new Date().toISOString() });
    await q.evaluate(() => { localStorage.setItem('sync_base', JSON.parse(localStorage.getItem('diluizione_data')).lastModified); doSync(); });
    await q.waitForSelector('#confirmOverlay.active');
    await q.click('[data-action="closeConfirm"][data-arg="false"]');
    await synced(q);
    check('empty Gist asks before wiping local data', ids(gist) === 'mine,other', ids(gist));
    check('no JS errors in merge run', !qerrs.length, qerrs.join(' | '));
    await c.close();
  }
  {
    // Upgrade from the previous version (old format, no sync_base): data already
    // in sync is left exactly as it is, nothing is written or lost
    const T = '2025-05-01T10:00:00.000Z';
    const old = { items: [REMOTE.items[0], { id: 'x2', product: 'Secondo', date: '2023-01-01', price: 10, category: 'Audio' }], lastModified: T };
    const gist = { content: JSON.stringify(old) };
    const { c, log } = await syncCtx(gist);
    const { q, qerrs } = await linkedDevice(c, old, null);
    check('upgrade: synced data untouched', !log.some(l => l.method === 'PATCH') && (await q.evaluate(() => items.length)) === 2 && gist.content === JSON.stringify(old));
    check('upgrade: sync point recorded', (await q.evaluate(() => localStorage.getItem('sync_base'))) === T);
    check('no JS errors in upgrade run', !qerrs.length, qerrs.join(' | '));
    await c.close();
  }
  {
    // Encryption: the Gist only ever holds ciphertext, and a device without
    // (or with the wrong) passphrase can neither read nor overwrite it
    const gist = {};
    const { c, log } = await syncCtx(gist);
    const q = await c.newPage(); const qerrs = watchErrors(q);
    await q.goto(URL_);
    await q.evaluate(() => localStorage.setItem('diluizione_data', JSON.stringify({ items: [{ id: 'secret', product: 'Acquisto segreto', date: '2024-01-01', price: 50, category: 'Audio' }], lastModified: '2024-06-01T00:00:00.000Z' })));
    await q.reload(); await q.waitForSelector('#productList .product');
    await configure(q, { gistId: '', pass: 'passphrase-di-prova' });
    await synced(q);
    check('new Gist is created encrypted', !!gist.content && JSON.parse(gist.content).enc && !gist.content.includes('segreto') && !gist.content.includes('2024-01-01'));
    await q.evaluate(() => { items[0].product = 'Modificato'; items[0].updatedAt = nowIso(); afterModification(); });
    await q.waitForFunction(() => document.getElementById('syncBadge').dataset.state === 'pending');
    await synced(q);
    check('edits are pushed encrypted', !gist.content.includes('Modificato'));
    check('encryption state shown', (await q.textContent('#syncEncState')).includes('cifrati'));
    await c.close();

    const { c: c2, log: log2 } = await syncCtx(gist);
    const d = await c2.newPage(); const derrs = watchErrors(d);
    await d.goto(URL_);
    await configure(d, { pass: 'passphrase-sbagliata' });
    await d.waitForSelector('.toast-error');
    check('wrong passphrase is refused', (await d.textContent('#toastWrap')).includes('passphrase errata') && !(await d.evaluate(() => localStorage.getItem('sync_token'))));
    await configure(d, { pass: 'passphrase-di-prova' });
    await d.waitForFunction(() => items.length === 1 && items[0].product === 'Modificato');
    check('right passphrase decrypts on another device', !log2.some(l => l.method === 'PATCH'));
    // Same device without the passphrase: refuses to sync or push plaintext over it
    await d.evaluate(() => { localStorage.removeItem('sync_passphrase'); keyCache = null; });
    await d.reload();
    await d.waitForSelector('.toast-error');
    await d.evaluate(() => pushToGist());
    check('no passphrase: no plaintext written over the encrypted Gist', !log2.some(l => l.method === 'PATCH') && JSON.parse(gist.content).enc);
    check('no JS errors in encryption run', !qerrs.length && !derrs.length, [...qerrs, ...derrs].join(' | '));
    await c2.close();
  }
  {
    // Remote with an invalid record: kept in a backup and reported
    const gist = { content: JSON.stringify({ items: [...REMOTE.items, { product: 'rotto', date: 'x', price: -1 }], lastModified: REMOTE.lastModified }) };
    const { c } = await syncCtx(gist);
    const q = await c.newPage();
    await q.goto(URL_);
    await q.evaluate(() => { localStorage.setItem('sync_token', 'tok'); localStorage.setItem('sync_gist_id', 'abc123'); });
    await q.reload();
    await q.waitForFunction(() => items.length === 1 && items[0].id === 'real');
    check('dropped remote records are backed up', (await q.evaluate(BACKUPS)).some(b => b.includes('rotto')));
    await c.close();
  }
  {
    // Expired token: the user is told, not just a red badge
    const { c } = await syncCtx({}, 401);
    const q = await c.newPage();
    await q.goto(URL_);
    await q.evaluate(() => { localStorage.setItem('sync_token', 'tok'); localStorage.setItem('sync_gist_id', 'abc123'); });
    await q.reload();
    await q.waitForSelector('.toast-error');
    check('expired token is reported', (await q.textContent('#toastWrap')).includes('Token GitHub'));
    await c.close();
  }

  // Service worker: precaches the app shell, takes control on the next load and
  // serves page, scripts and styles from its cache when the network is gone
  const sctx = await newCtx({ serviceWorkers: 'allow', viewport: { width: 360, height: 740 } });
  const sp = await sctx.newPage(); const serrs = watchErrors(sp);
  await sp.goto(URL_); await sp.waitForSelector('#productList .empty');
  await sp.evaluate(() => navigator.serviceWorker.ready);
  await sp.waitForFunction(async () => {
    const keys = await caches.keys();
    if (!keys.length) return false;
    for (const a of ['./index.html', './theme.js', './app.js', './app.css']) if (!(await caches.match(a))) return false;
    return true;
  });
  await sp.reload(); await sp.waitForSelector('#productList .empty');
  check('service worker controls the page', await sp.evaluate(() => !!navigator.serviceWorker.controller));
  await sctx.setOffline(true);
  await sp.reload(); await sp.waitForSelector('#productList .empty');
  check('app shell served offline from cache', await sp.evaluate(() =>
    document.documentElement.hasAttribute('data-theme') &&
    [...document.styleSheets].some(s => s.href && s.href.endsWith('/app.css') && s.cssRules.length > 0)));
  check('no JS errors in service worker run', !serrs.length, serrs.join(' | '));
  check('fonts served from the cache offline', await sp.evaluate(async () => {
    await document.fonts.ready;
    return document.fonts.check('16px "DM Sans"') && [...document.fonts].some(f => f.family.includes('DM Sans') && f.status === 'loaded');
  }));

  check('no third-party requests', !thirdParty.length, thirdParty.join(' | '));
} finally {
  await browser.close();
  server.close();
}

for (const r of results) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name}${r.ok || !r.extra ? '' : '  → ' + r.extra}`);
const failed = results.filter(r => !r.ok).length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
