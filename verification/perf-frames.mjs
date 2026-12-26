import { chromium } from 'playwright';
import { pathToFileURL } from 'node:url';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';

// Run against a built single-file app with an isolated browser context per graph.
// node verification/perf-frames.mjs dist/release/CGER-Canvas.html [500,2000,10000] [60] [normal|fit|bulk|daily|verify|chain]
// fit uses up to 500 synthetic PNGs. bulk selects every node before moving it.
// chain: 11 consecutive whole-selection moves across real autosaves. Check
// every final position, text and edge on disk, as well as the reopened graph.
// Set CHROME_BIN to an existing browser binary to override Playwright's default.
const file = process.argv[2];
const mode = process.argv[5] || 'normal';
assert(['normal', 'fit', 'bulk', 'daily', 'verify', 'chain'].includes(mode));
assert(file, 'node perf-frames.mjs /path/CGER-Canvas.html [500,2000,10000] [samples=60] [normal|fit|bulk|daily|verify|chain]');
const url = pathToFileURL(file).href;
const counts = (
  process.argv[3] ||
  (mode === 'fit' || mode === 'verify' ? '500' : ['bulk', 'chain'].includes(mode) ? '10000' : mode === 'daily' ? '500,2000' : '500,2000,10000')
)
  .split(',')
  .map(Number);
const samples = Number(process.argv[4] || (mode === 'chain' ? 30 : mode === 'bulk' ? 12 : 60));
assert(
  counts.every(
    (n) =>
      Number.isSafeInteger(n) &&
      n >= (mode === 'verify' || mode === 'daily' ? 100 : ['bulk', 'chain'].includes(mode) ? 2 : 1) &&
      n <= (mode === 'fit' || mode === 'verify' ? 500 : 10000),
  ),
);
assert(samples >= 6 && samples <= 60 && samples % 6 === 0);
const browser = await chromium.launch({
  executablePath: process.env.CHROME_BIN,
  headless: true,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run', '--host-resolver-rules=MAP * ~NOTFOUND'],
});
console.log(
  JSON.stringify({
    file,
    hash: createHash('sha256').update(readFileSync(file)).digest('hex'),
    samples,
    mode,
    chrome: browser.version(),
    viewport: [1500, 900],
  }),
);
try {
  for (const count of counts) {
    const context = await browser.newContext({ viewport: { width: 1500, height: 900 }, serviceWorkers: 'block' });
    const errors = [];
    await context.route('**/*', (route) => (route.request().url() === url ? route.continue() : route.abort()));
    const page = await context.newPage();
    page.on('pageerror', (e) => errors.push(e.message.slice(0, 160)));
    page.setDefaultTimeout(30000);
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.getByRole('button', { name: '新建画布', exact: true }).first().click();
    await page.locator('[data-canvas-stage]').waitFor();
    await page.waitForFunction(async () => {
      const db = await new Promise((resolve) => {
        const r = indexedDB.open('infinite-canvas-v1');
        r.onsuccess = () => resolve(r.result);
      });
      const size = await new Promise((resolve) => {
        const r = db.transaction('projects_v1').objectStore('projects_v1').count();
        r.onsuccess = () => resolve(r.result);
      });
      db.close();
      return size === 1;
    });
    await page.evaluate(
      async ({ count, mode }) => {
        const r = (request) =>
          new Promise((resolve, reject) => {
            request.onsuccess = () => resolve(request.result);
            request.onerror = () => reject(request.error);
          });
        const db = await r(indexedDB.open('infinite-canvas-v1'));
        const tx = db.transaction('projects_v1', 'readwrite');
        const table = tx.objectStore('projects_v1');
        const [project] = await r(table.getAll());
        project.viewport = { x: 0, y: 0, k: 1 };
        const image = document.createElement('canvas');
        image.width = 64;
        image.height = 40;
        const ctx = image.getContext('2d');
        ctx.fillStyle = '#086775';
        ctx.fillRect(0, 0, 64, 40);
        ctx.fillStyle = '#edddac';
        ctx.fillRect(4, 4, 32, 24);
        const png = image.toDataURL();
        const mixed = mode === 'daily' || mode === 'verify';
        project.nodes = Array.from({ length: count }, (_, i) => ({
          id: 'n' + i,
          type: mode === 'fit' || (mixed && i % 3 !== 2) ? 'image' : 'text',
          title: 'Node ' + i,
          width: 320,
          height: 212,
          position: { x: (i % 50) * 480 + 180, y: Math.floor(i / 50) * 380 + 180 },
          metadata:
            mode === 'fit' || (mixed && i % 3 !== 2)
              ? { content: png, status: 'success', naturalWidth: 64, naturalHeight: 40, mimeType: 'image/png' }
              : { content: 'Synthetic text ' + i },
        }));
        project.connections = project.nodes.flatMap((node, i) =>
          i % 50 === 0 ? [] : [{ id: 'e' + i, fromNodeId: 'n' + (i - 1), toNodeId: node.id }],
        );
        table.put(project, project.id);
        await new Promise((resolve, reject) => {
          tx.oncomplete = resolve;
          tx.onerror = reject;
        });
        db.close();
      },
      { count, mode },
    );
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 60000 });
    await page.locator('[data-node-id="n0"]').waitFor();
    await page.waitForTimeout(750);
    if (mode === 'verify' || mode === 'daily') {
      if (mode === 'verify') await verifyInteractions(page, count);
      else await runNativeInputs(page, count, samples);
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    const report = await page.evaluate(
      async ({ count, samples, mode }) => {
        const stage = document.querySelector('[data-canvas-stage]');
        const target = stage.querySelector('[data-node-id="n0"]');
        const layer = target.parentElement;
        const rect = stage.getBoundingClientRect();
        const frame = () => new Promise(requestAnimationFrame);
        const read = () => new DOMMatrix(layer.style.transform);
        const waitFrames = async (n) => {
          for (let i = 0; i < n; i++) await frame();
        };
        const round = (n) => Math.round(n * 100) / 100;
        const stats = (values) => {
          const sorted = [...values].sort((a, b) => a - b);
          const quantile = (p) => round(sorted[Math.ceil(p * sorted.length) - 1]);
          return { p50: quantile(0.5), p95: quantile(0.95), max: quantile(1) };
        };
        let rectReads = 0,
          rectTime = 0;
        const original = stage.getBoundingClientRect;
        stage.getBoundingClientRect = function () {
          const start = performance.now();
          const value = original.call(this);
          rectReads++;
          rectTime += performance.now() - start;
          return value;
        };
        const digest = [];
        const chain = mode === 'chain';
        const bulk = chain || mode === 'bulk';
        const near = (a, b) => Math.abs(a - b) < 0.02;
        // Verify the visible IDs and stacking order against the fixture's known geometry.
        const validate = (x, y, k, dx) => {
          const matrix = read();
          if (!near(matrix.e, x) || !near(matrix.f, y) || !near(matrix.a, k))
            throw Error('viewport mismatch: ' + [x, y, k, matrix.e, matrix.f, matrix.a]);
          const left = -x / k - 280,
            top = -y / k - 280,
            right = left + rect.width / k + 560,
            bottom = top + rect.height / k + 560;
          const nodes = [],
            edges = [];
          for (let i = 0; i < count; i++) {
            const nx = (i % 50) * 480 + 180 + (i === 0 || bulk ? dx : 0),
              ny = Math.floor(i / 50) * 380 + 180;
            if (nx + 320 > left && nx < right && ny + 212 > top && ny < bottom) nodes.push('n' + i);
            if (i % 50 !== 0 && nx > left && nx - 160 + (i === 1 && !bulk ? dx : 0) < right && ny + 106 > top && ny + 106 < bottom)
              edges.push('e' + i);
          }
          const actualNodes = [...layer.querySelectorAll('[data-node-id]')].map((el) => el.dataset.nodeId);
          const actualEdges = [...layer.querySelectorAll('[data-connection-id]')].map((el) => el.dataset.connectionId);
          if (nodes.join() !== actualNodes.join() || edges.join() !== actualEdges.join())
            throw Error('visibility mismatch: ' + JSON.stringify({ nodes, actualNodes, edges, actualEdges, x, y, k, dx }));
          if (!near(new DOMMatrix(target.style.transform).e, 180 + dx)) throw Error('node mismatch');
          digest.push([round(x), round(y), round(k), round(dx), nodes, edges]);
        };
        // Delay state checks until each gesture ends to keep DOM traversal out of frame timings.
        const idle = [];
        let last = await frame();
        for (let i = 0; i < 30; i++) {
          const now = await frame();
          idle.push(now - last);
          last = now;
        }
        const idleMs = stats(idle).p50;
        // rAF measures frame cadence. The observer measures dispatch-to-DOM, not physical display latency.
        const measure = async (mode, n, record, turn = 0) => {
          const direction = turn === 10 ? 2 : turn % 2 ? -1 : 1;
          const drag = mode === 'drag';
          const stamps = [],
            gaps = [],
            latencies = [];
          let pending = null;
          const observer = new MutationObserver(() => {
            if (pending && pending.element.style.transform !== pending.before) {
              latencies.push(performance.now() - pending.start);
              pending = null;
            }
          });
          observer.observe(drag ? target : layer, { attributes: true, attributeFilter: ['style'] });
          const dispatch = (name, x, buttons) =>
            target.firstElementChild.dispatchEvent(new MouseEvent(name, { bubbles: true, clientX: x, clientY: 280, button: 0, buttons }));
          const initial = read(),
            initialX = new DOMMatrix(target.style.transform).e;
          const alignment = () => document.querySelector('[data-canvas-action="builtin:align:left"]');
          if (drag) {
            if (bulk && !turn) {
              window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', ctrlKey: true, bubbles: true }));
              await waitFrames(3);
              if (!alignment()) throw Error('selection toolbar missing');
            }
            const body = target.querySelector('div.relative.h-full.w-full');
            if (!body) throw Error('missing node body');
            body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, clientX: 300, clientY: 280, button: 0, buttons: 1 }));
            await waitFrames(3);
            if (bulk && alignment()) throw Error('toolbar shown during drag');
          }
          rectReads = 0;
          rectTime = 0;
          let prev = await frame();
          const start = performance.now();
          for (let i = 0; i < n; i++) {
            const delta = i < n / 2 ? 1 : -1;
            const step = chain ? (i + 1) * direction : Math.min(i + 1, n - i - 1);
            const element = drag ? target : layer;
            pending = { element, start: performance.now(), before: element.style.transform };
            if (drag) dispatch('mousemove', 300 + step * 4, 1);
            else
              stage.dispatchEvent(
                new WheelEvent('wheel', {
                  bubbles: true,
                  cancelable: true,
                  clientX: 750,
                  clientY: 450,
                  deltaX: mode === 'pan' ? delta * 24 : 0,
                  deltaY: mode === 'zoom' ? delta * 4 : 0,
                  ctrlKey: mode === 'zoom',
                }),
              );
            const stamp = await frame();
            gaps.push(stamp - prev);
            prev = stamp;
            if (pending) throw Error('missed update ' + mode + ' ' + i + ' ' + element.style.transform);
            const k = mode === 'zoom' ? initial.a * Math.exp(-step * 4 * 0.0085) : initial.a;
            const x = mode === 'pan' ? initial.e - step * 24 : mode === 'zoom' ? 750 + ((initial.e - 750) * k) / initial.a : initial.e;
            const y = mode === 'zoom' ? 450 + ((initial.f - 450) * k) / initial.a : initial.f;
            const dx = initialX - 180 + (drag ? (step * 4) / initial.a : 0);
            const matrix = read();
            if (!near(matrix.e, x) || !near(matrix.f, y) || !near(matrix.a, k) || !near(new DOMMatrix(target.style.transform).e, 180 + dx))
              throw Error('unexpected ' + mode + ' step ' + i + ' ' + [matrix.e, matrix.f, matrix.a, x, y, k, dx]);
            if (bulk && !near(new DOMMatrix(layer.querySelector('[data-node-id=n1]').style.transform).e, 660 + dx))
              throw Error('second node did not move');
            stamps.push([x, y, k, dx]);
          }
          const elapsed = performance.now() - start;
          const reads = { calls: rectReads, ms: round(rectTime) };
          observer.disconnect();
          const releaseStart = performance.now();
          if (drag) dispatch('mouseup', 300 + (chain ? n * 4 * direction : 0), 0);
          const releaseSyncMs = round(performance.now() - releaseStart);
          const releaseFramesMs = [];
          for (let i = 0; i < (drag ? 5 : 4); i++) {
            await frame();
            releaseFramesMs.push(round(performance.now() - releaseStart));
          }
          if (bulk && !alignment()) throw Error('toolbar did not return on release');
          const releaseToFrameMs = drag ? releaseFramesMs[0] : undefined;
          validate(...stamps.at(-1));
          if (record) digest.push(stamps.map((a) => a.map(round)));
          return {
            events: n,
            commits: latencies.length,
            elapsedMs: round(elapsed),
            releaseToFrameMs,
            ...(chain ? { releaseSyncMs, releaseFramesMs, intervals: gaps.map(round) } : {}),
            intervalMs: stats(gaps),
            inputToDomMs: stats(latencies),
            over33: gaps.filter((v) => v > 33.34).length,
            over50: gaps.filter((v) => v > 50).length,
            over2Idle: gaps.filter((v) => v > 2 * idleMs + 0.5).length,
            stageRect: reads,
          };
        };
        validate(0, 0, 1, 0);
        const result = { count, idleMs };
        if (mode === 'fit') {
          const docking = document.querySelector('[data-canvas-bottom-toolbar]')?.getBoundingClientRect();
          const usableHeight = rect.height - (docking ? Math.max(0, rect.bottom - docking.top) : 0);
          const contentW = (Math.min(50, count) - 1) * 480 + 320;
          const contentH = (Math.ceil(count / 50) - 1) * 380 + 212;
          const k = Math.max(0.05, Math.min(1.25, (rect.width - 144) / contentW, (usableHeight - 144) / contentH));
          const expected = [rect.width / 2 - (180 + contentW / 2) * k, usableHeight / 2 - (180 + contentH / 2) * k, k, 0];
          // Shift+1 fits the scene. Sample four frames, count decoded images, then reset with 0.
          const fit = async () => {
            const intervals = [];
            let prev = await frame();
            const start = performance.now();
            window.dispatchEvent(new KeyboardEvent('keydown', { key: '!', code: 'Digit1', shiftKey: true, bubbles: true }));
            let firstFrame;
            for (let i = 0; i < 4; i++) {
              const now = await frame();
              intervals.push(now - prev);
              prev = now;
              if (!firstFrame && near(read().a, k)) firstFrame = performance.now() - start;
            }
            validate(...expected);
            const ready = () =>
              [...layer.querySelectorAll('[data-node-id] img')].filter((img) => img.complete && img.naturalWidth > 0).length;
            while (ready() < count && performance.now() - start < 10000) await frame();
            const images = ready();
            if (images !== count) throw Error('loaded ' + images + ' of ' + count + ' images');
            const imageReadyMs = round(performance.now() - start);
            window.dispatchEvent(new KeyboardEvent('keydown', { key: '0', code: 'Digit0', bubbles: true }));
            await waitFrames(6);
            return { firstFrameMs: round(firstFrame), intervalMs: stats(intervals), imageReadyMs, images };
          };
          result.fit = [];
          for (let i = 0; i < 3; i++) result.fit.push(await fit());
        } else if (chain) {
          result.drags = [];
          for (let turn = 0; turn < 11; turn++) result.drags.push(await measure('drag', samples, true, turn));
        } else {
          for (const action of bulk ? ['drag'] : ['pan', 'zoom', 'drag']) {
            await measure(action, 6, false);
            result[action] = await measure(action, samples, true);
          }
        }
        return { result, digest };
      },
      { count, samples, mode },
    );
    report.result.digest = createHash('sha256').update(JSON.stringify(report.digest)).digest('hex');
    assert.deepEqual(errors, []);
    if (mode === 'chain') {
      assert.equal(report.result.drags.length, 11);
      for (const row of report.result.drags) assert.equal(row.commits, samples);
      // The last drag moves twice as far, so no previous save can satisfy this check.
      // Wait for the normal write, never flush or alter data through the test.
      const stored = () => page.evaluate(async ({ count, samples }) => {
        const read = req => new Promise((resolve, reject) => {
          req.onsuccess = () => resolve(req.result);
          req.onerror = () => reject(req.error);
        });
        const db = await read(indexedDB.open('infinite-canvas-v1'));
        try {
          const [doc] = await read(db.transaction('projects_v1').objectStore('projects_v1').getAll());
          return doc.nodes.length === count && doc.connections.length === count - Math.ceil(count / 50)
            && doc.nodes.every((n, i) => n.id === 'n' + i && n.position.x === 180 + i % 50 * 480 + 8 * samples
              && n.position.y === 180 + Math.floor(i / 50) * 380 && n.metadata.content === 'Synthetic text ' + i)
            && doc.connections.every((c, i) => {
              const end = i + Math.floor(i / 49) + 1;
              return c.id === 'e' + end && c.fromNodeId === 'n' + (end - 1) && c.toNodeId === 'n' + end;
            });
        } finally { db.close(); }
      }, { count, samples });
      // The predicate is asynchronous. Await its boolean, not the Promise object.
      const deadline = performance.now() + 10000;
      while (!(await stored())) {
        assert.ok(performance.now() < deadline, 'last gesture was not saved');
        await page.waitForTimeout(120);
      }
      await page.reload();
      const startNode = page.locator('[data-node-id=n0]');
      await startNode.waitFor();
      assert.ok(await stored(), 'persisted graph changed on reopen');
      assert.equal(await startNode.evaluate(el => new DOMMatrix(el.style.transform).e), 180 + 8 * samples);
      report.result.restored = true;
    }
    console.log(JSON.stringify(report.result));
    await context.close();
  }
} finally {
  await browser.close();
}
// Verify actual pointer capture, release, cancellation, history, picker and resize.
async function verifyInteractions(page, count) {
  const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const node = page.locator('[data-node-id=n0]');
  const point = async () => {
    const r = await node.boundingBox();
    assert(r);
    return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2) };
  };
  const coord = () =>
    node.evaluate((el) => {
      const m = new DOMMatrix(el.style.transform);
      return [m.e, m.f];
    });
  const layer = () =>
    node.evaluate((el) => {
      const m = new DOMMatrix(el.parentElement.style.transform);
      return [m.e, m.f, m.a];
    });
  const line = () => page.locator('[data-connection-id=e1]').getAttribute('d');
  const vis = async () =>
    page.evaluate(
      ({ count }) => {
        const stage = document.querySelector('[data-canvas-stage]');
        const layer = stage.querySelector('[data-node-id]').parentElement;
        const m = new DOMMatrix(layer.style.transform);
        const left = -m.e / m.a - 280,
          top = -m.f / m.a - 280,
          right = left + stage.offsetWidth / m.a + 560,
          bottom = top + stage.offsetHeight / m.a + 560;
        const nodes = [],
          edges = [];
        for (let i = 0; i < count; i++) {
          const x = (i % 50) * 480 + 180,
            y = Math.floor(i / 50) * 380 + 180;
          if (x + 320 > left && x < right && y + 212 > top && y < bottom) nodes.push('n' + i);
          if (i % 50 && x > left && x - 160 < right && y + 106 > top && y + 106 < bottom) edges.push('e' + i);
        }
        if (nodes.join() !== [...layer.querySelectorAll('[data-node-id]')].map((n) => n.dataset.nodeId).join())
          throw Error('nodes mismatch');
        if (edges.join() !== [...layer.querySelectorAll('[data-connection-id]')].map((n) => n.dataset.connectionId).join())
          throw Error('edges mismatch');
        return [nodes.length, edges.length];
      },
      { count },
    );
  const original = await line();
  const first = await point();
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await page.mouse.move(first.x + 40, first.y + 22);
  await page.mouse.up();
  await frame();
  assert.deepEqual(await coord(), [220, 202]);
  assert.notEqual(await line(), original);
  await page.keyboard.press('Control+z');
  await frame();
  assert.deepEqual(await coord(), [180, 180]);
  assert.equal(await line(), original);
  await page.keyboard.press('Control+Shift+z');
  await frame();
  assert.deepEqual(await coord(), [220, 202]);
  await page.keyboard.press('Control+z');
  await frame();
  await page.mouse.move(first.x, first.y);
  await page.mouse.down();
  await page.mouse.move(first.x + 60, first.y + 20);
  await frame();
  await page.evaluate(() => window.dispatchEvent(new PointerEvent('pointercancel', { bubbles: true })));
  await page.mouse.up();
  await frame();
  assert.deepEqual(await coord(), [180, 180]);
  assert.equal(await line(), original);
  await page.keyboard.down('Control');
  await frame();
  await page.mouse.move(530, 480);
  await page.mouse.down();
  await frame();
  await page.mouse.move(1450, 150, { steps: 5 });
  await frame();
  await page.mouse.up();
  await frame();
  await page.keyboard.up('Control');
  assert.equal(await page.locator('[data-canvas-action="builtin:align:left"]').count(), 1);
  assert.equal(await page.locator('[data-canvas-stage] svg[class*="z-[100]"]').count(), 0);
  await page.keyboard.press('Escape');
  await frame();
  await page.mouse.move(100, 440);
  await page.mouse.wheel(0, 120);
  await frame();
  await frame();
  const before = await layer();
  assert(Math.abs(before[2] - Math.exp(-0.15)) < 0.001);
  const loc = await point();
  await page.mouse.click(loc.x, loc.y);
  await frame();
  assert.equal(await page.locator('[data-node-panel=n0]').count(), 1);
  await page.keyboard.press('Escape');
  await frame();
  await page.waitForTimeout(600);
  await page.keyboard.press('0');
  await frame();
  await page.waitForTimeout(200);
  const initial = await vis();
  await page.setViewportSize({ width: 1150, height: 700 });
  await page.waitForTimeout(150);
  await frame();
  const reduced = await vis();
  await page.setViewportSize({ width: 1500, height: 900 });
  await page.waitForTimeout(150);
  await frame();
  assert.deepEqual(await vis(), initial);
  const beforeBatch = await layer();
  await page.evaluate(() => {
    const stage = document.querySelector('[data-canvas-stage]');
    for (let i = 0; i < 8; i++)
      stage.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 12, ctrlKey: true, clientX: 750, clientY: 450 }));
  });
  await frame();
  await frame();
  const afterBatch = await layer();
  assert(Math.abs(beforeBatch[2] * Math.exp(-8 * 12 * 0.0085) - afterBatch[2]) < 0.0001);
  await vis();
  await page.keyboard.press('Shift+Digit1');
  await frame();
  await frame();
  const fitted = await vis();
  assert.equal(fitted[0], count);
  assert.equal(fitted[1], count - Math.ceil(count / 50));
  console.log(JSON.stringify({ count, original, initial, reduced, fitted, before, afterBatch }));
}

// Playwright drives native input. Report capture-to-DOM and event timestamp-to-DOM
// separately because browser event delivery can itself wait for a refresh.
async function runNativeInputs(page, count, samples) {
  const frame = () => page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  const start = await page.evaluate(() => {
    const stage = document.querySelector('[data-canvas-stage]');
    const node = stage.querySelector('[data-node-id="n0"]');
    const layer = node.parentElement;
    const rect = node.getBoundingClientRect();
    const initial = new DOMMatrix(layer.style.transform);
    const state = { initial, mode: '', samples: [], gaps: [], last: 0, missing: 0, events: 0, active: false, expected: 0, dragStart: 0 };
    window.frameProbe = state;
    const loop = (t) => {
      if (state.active) {
        if (state.last) state.gaps.push(t - state.last);
        state.last = t;
      }
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    const capture = (event) => {
      if (!state.active || (event.type === 'mousemove' && !event.buttons)) return;
      if (state.pending) state.missing++;
      state.events++;
      state.pending = {
        at: performance.now(),
        ts: event.timeStamp,
        before: state.mode === 'zoom' ? layer.style.transform : node.style.transform,
      };
      if (state.mode === 'zoom') state.expected += event.deltaY;
      else state.expected = event.clientX - state.dragStart;
    };
    window.addEventListener('wheel', capture, true);
    window.addEventListener('mousemove', capture, true);
    const changes = new MutationObserver(() => {
      const p = state.pending;
      if (!p) return;
      const raw = state.mode === 'zoom' ? layer.style.transform : node.style.transform;
      if (raw === p.before) return;
      state.pending = null;
      const m = new DOMMatrix(raw);
      const expected =
        state.mode === 'zoom' ? state.initial.a * Math.exp(-state.expected * 0.00125) : 180 + state.expected / state.initial.a;
      const actual = state.mode === 'zoom' ? m.a : m.e;
      if (Math.abs(actual - expected) > 0.03) state.incorrect = (state.incorrect || 0) + 1;
      state.samples.push([performance.now() - p.at, performance.now() - p.ts, actual]);
    });
    for (const element of [layer, node]) changes.observe(element, { attributes: true, attributeFilter: ['style'] });
    const hit = (x, y) => document.elementFromPoint(x, y)?.closest('[data-node-id]')?.dataset.nodeId;
    return {
      x: Math.round(rect.x + rect.width / 2),
      y: Math.round(rect.y + rect.height / 2),
      hit: hit(rect.x + rect.width / 2, rect.y + rect.height / 2),
      k: initial.a,
      nodes: layer.querySelectorAll('[data-node-id]').length,
      imgs: layer.querySelectorAll('img').length,
    };
  });
  assert.equal(start.hit, 'n0');
  assert(start.imgs > 0);
  const outputs = { count, start };
  for (const action of ['zoom', 'drag', 'multi']) {
    const drag = action !== 'zoom';
    if (drag) {
      if (action === 'multi') {
        await page.keyboard.press('Control+a');
        await page.waitForSelector('[data-canvas-action="builtin:align:left"]');
      }
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await frame();
      await frame();
    } else await page.mouse.move(100, 440);
    await page.evaluate(
      ({ action, x }) => {
        const s = window.frameProbe;
        Object.assign(s, {
          active: true,
          mode: action,
          samples: [],
          gaps: [],
          events: 0,
          last: 0,
          missing: 0,
          expected: 0,
          dragStart: x,
          incorrect: 0,
        });
      },
      { action, x: start.x },
    );
    for (let i = 0; i < samples; i++) {
      const delta = i < samples / 2 ? 1 : -1;
      const step = Math.min(i + 1, samples - i - 1);
      if (drag) await page.mouse.move(start.x + step * 4, start.y);
      else await page.mouse.wheel(0, delta * 6);
      await frame();
      await frame();
    }
    const result = await page.evaluate(() => {
      const s = window.frameProbe;
      s.active = false;
      const stats = (values) => {
        const sorted = [...values].sort((a, b) => a - b);
        const q = (p) => Math.round(sorted[Math.ceil(p * sorted.length) - 1] * 10) / 10;
        return [q(0.5), q(0.95), q(1)];
      };
      return {
        events: s.events,
        commits: s.samples.length,
        missing: s.missing,
        incorrect: s.incorrect,
        pending: !!s.pending,
        interval: stats(s.gaps),
        latency: stats(s.samples.map((x) => x[0])),
        eventLatency: stats(s.samples.map((x) => x[1])),
        over33: s.gaps.filter((x) => x > 33.34).length,
        over50: s.gaps.filter((x) => x > 50).length,
        actual: s.samples.map((x) => Math.round(x[2] * 1000) / 1000),
      };
    });
    if (drag) {
      await page.mouse.up();
      await frame();
      await frame();
    }
    outputs[action] = result;
    assert.equal(result.events, samples, action + ' received');
    assert.equal(result.commits, samples, action + ' committed');
    assert.equal(result.incorrect, 0, action + ' positions');
    assert.equal(result.missing, 0, action + ' superseded inputs');
    assert.equal(result.pending, false, action + ' pending input');
  }
  outputs.digest = createHash('sha256')
    .update(JSON.stringify(Object.values(outputs).map((x) => x.actual)))
    .digest('hex');
  for (const a of ['zoom', 'drag', 'multi']) delete outputs[a].actual;
  console.log(JSON.stringify(outputs));
}
