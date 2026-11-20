import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from '/opt/browser/node_modules/playwright/index.mjs';

const input = JSON.parse(await readFile('/input/browser.json', 'utf8'));
const spec = input.spec;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const expected = spec.cases.flatMap(item => [...item.assertions.map((check, index) => `${item.name}/${check.kind}-${index + 1}`),
  ...item.captures.map((_, index) => `${item.name}/unchanged-${index + 1}`)]);
const tests = { expected, passed: [], failed: [], skipped: [] };
const observations = [], failures = [];
let browser, server, buildFailed = false, completed = false, logs = '', capturedBytes = 0;
const log = chunk => { logs = (logs + chunk.toString()).slice(-8192); };
const origin = `http://127.0.0.1:${input.server.port}`;
function record(name, passed, reason) {
  tests[passed ? 'passed' : 'failed'].push(name);
  if (!passed) failures.push(`${name}: ${reason}`);
}
try {
  const compilation = spawn('go', ['build', '-trimpath', '-o', '/tmp/autoship-browser-app',
    input.server.packageDir === '.' ? '.' : `./${input.server.packageDir}`], { cwd: '/workspace', stdio: ['ignore', 'pipe', 'pipe'] });
  compilation.stdout.on('data', log); compilation.stderr.on('data', log);
  const code = await new Promise((resolve, reject) => { compilation.on('error', reject); compilation.on('close', resolve); });
  if (code !== 0) { buildFailed = true; throw new Error('browser_application_build_failed'); }
  server = spawn('/tmp/autoship-browser-app', input.server.args, { cwd: '/workspace', stdio: ['ignore', 'pipe', 'pipe'] });
  server.stdout.on('data', log); server.stderr.on('data', log);
  let serverError;
  server.on('error', error => { serverError = error; });
  const deadline = Date.now() + 30000;
  let ready = false;
  while (Date.now() < deadline) {
    if (serverError || server.exitCode !== null) throw new Error('browser_application_exited');
    try { const response = await fetch(origin, { signal: AbortSignal.timeout(1000), redirect: 'error' });
      ready = response.ok; await response.body?.cancel(); if (ready) break;
    } catch {}
    await delay(100);
  }
  if (!ready) throw new Error('browser_application_not_ready');
  browser = await chromium.launch({ headless: true });
  for (const item of spec.cases) {
    const context = await browser.newContext({ viewport: { width: item.width, height: item.height }, serviceWorkers: 'block', reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(10000);
      const errors = [];
      page.on('pageerror', error => errors.push(error.message.slice(0, 300)));
      await context.route('**/*', route => {
        const url = new URL(route.request().url());
        return url.origin === origin ? route.continue() : route.abort('blockedbyclient');
      });
      const target = new URL(item.path, origin);
      if (target.origin !== origin) throw new Error('browser_origin_denied');
      const response = await page.goto(target.href, { waitUntil: 'load', timeout: 20000 });
      if (!response?.ok()) throw new Error('browser_page_not_ready');
      for (const action of item.actions) {
        const locator = page.locator(action.selector);
        if (action.kind === 'click') await locator.click();
        else if (action.kind === 'fill') await locator.fill(action.value);
        else await locator.selectOption(action.value);
      }
      if (new URL(page.url()).origin !== origin) throw new Error('browser_origin_denied');
      await page.locator(item.ready).waitFor({ state: 'visible' });
      await page.waitForLoadState('networkidle', { timeout: 10000 });
      if (errors.length) throw new Error(`browser_page_error: ${errors.join('; ')}`);
      const protocol = await context.newCDPSession(page);
      const { cssContentSize } = await protocol.send('Page.getLayoutMetrics');
      const documentWidth = cssContentSize.width;
      await protocol.detach();
      const boxes = [];
      async function box(selector) {
        const found = boxes.find(value => value.selector === selector);
        if (found) return found;
        const locator = page.locator(selector);
        const count = await locator.count();
        if (count > 1) throw new Error(`browser_selector_ambiguous: ${selector}`);
        const visible = count === 1 && await locator.isVisible();
        const rect = visible ? await locator.boundingBox() : null;
        const value = { selector, ...(rect ?? { x: 0, y: 0, width: 0, height: 0 }), visible: visible && !!rect && rect.width > 0 && rect.height > 0 };
        boxes.push(value); return value;
      }
      for (const [index, check] of item.assertions.entries()) {
        const name = `${item.name}/${check.kind}-${index + 1}`;
        if (check.kind === 'noHorizontalOverflow') record(name, documentWidth <= item.width + 1, `document width ${documentWidth} exceeds viewport ${item.width}`);
        else if (check.kind === 'visible') record(name, (await box(check.selector)).visible, `${check.selector} is not visible`);
        else {
          const first = await box(check.first), second = await box(check.second);
          const inViewport = [first, second].every(value => value.visible && value.x >= -1 && value.x + value.width <= item.width + 1);
          const correct = check.kind === 'above' ? first.y + first.height <= second.y + 1
            : first.x + first.width <= second.x + 1 && Math.min(first.y + first.height, second.y + second.height) > Math.max(first.y, second.y);
          record(name, inViewport && correct, `${check.first} must be ${check.kind} ${check.second}; measured ${JSON.stringify([first, second])}`);
        }
      }
      const captures = [];
      for (const [index, selector] of item.captures.entries()) {
        const locator = page.locator(selector), count = await locator.count();
        if (count < 1 || count > 30) throw new Error(`browser_capture_unavailable: ${selector}`);
        const values = [];
        for (let i = 0; i < count; i++) {
          if (!await locator.nth(i).isVisible()) throw new Error(`browser_capture_not_visible: ${selector}`);
          const text = (await locator.nth(i).innerText()).replace(/\s+/g, ' ').trim();
          if (!text || text.length > 2000) throw new Error(`browser_capture_invalid: ${selector}`);
          capturedBytes += Buffer.byteLength(text);
          if (capturedBytes > 65536) throw new Error('browser_capture_too_large');
          values.push(text);
        }
        captures.push({ selector, values });
        const baseline = input.baseline?.observations.find(value => value.name === item.name);
        const previous = baseline?.captures.find(value => value.selector === selector);
        if (input.baseline && (!previous || input.baseline.specDigest !== digest(spec))) throw new Error('browser_baseline_mismatch');
        record(`${item.name}/unchanged-${index + 1}`, !input.baseline || JSON.stringify(previous.values) === JSON.stringify(values), `rendered result changed for identical inputs: ${selector}`);
      }
      const screenshot = await page.screenshot({ type: 'jpeg', quality: 40, animations: 'disabled' });
      observations.push({ name: item.name, width: item.width, height: item.height, documentWidth, boxes, captures,
        screenshotDigest: createHash('sha256').update(screenshot).digest('hex') });
    } finally { await context.close(); }
  }
  completed = true;
} catch (error) {
  failures.push(String(error instanceof Error ? error.message : error));
} finally {
  await browser?.close();
  server?.kill('SIGKILL');
}
const receipt = { policy: 'browser_geometry_v1', specDigest: digest(spec), browserVersion: browser?.version() ?? '', observations };
tests.skipped = expected.filter(name => !tests.passed.includes(name) && !tests.failed.includes(name));
const result = { passed: completed && tests.failed.length === 0, assertionFailure: completed && tests.failed.length > 0,
  buildFailed, tests, browser: receipt, digest: digest({ receipt, tests, failures, completed }),
  excerpt: (failures.join('\n') || 'Browser assertions and baseline output comparison passed.').slice(-1800) + (completed ? '' : `\n${logs.slice(-1000)}`) };
console.log(JSON.stringify(result));
