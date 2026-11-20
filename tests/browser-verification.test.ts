import test from 'node:test';
import assert from 'node:assert/strict';
import { browserVerificationValid, parseBrowserSpec, browserTests } from '../packages/delivery/src/browser-verification.js';
import { browserAcceptancePolicy, browserTestNames, type BrowserReceipt, type BrowserSpec } from '../packages/contracts/src/browser.js';
import type { DeliveryData } from '../packages/contracts/src/delivery.js';
import { digest } from '../packages/delivery/src/models.js';

const spec: BrowserSpec = parseBrowserSpec(JSON.stringify({ version: 1, cases: [{ name: 'TestXNote', path: '/', width: 390, height: 900,
  ready: '#note', actions: [], assertions: [{ kind: 'visible', selector: '#note' }], captures: [] }] }), 'TestX');
const content = JSON.stringify(spec, null, 2);
const receipt = (visible: boolean): BrowserReceipt => ({ policy: 'browser_geometry_v1', specDigest: digest(spec), browserVersion: 'synthetic',
  observations: [{ name: 'TestXNote', width: 390, height: 900, documentWidth: 390,
    boxes: [{ selector: '#note', x: 0, y: 0, width: 100, height: 20, visible }], captures: [], screenshotDigest: 'a'.repeat(64) }] });
const baseline = receipt(false), candidate = receipt(true);
const tests = browserTests(spec, candidate, baseline);
// MySQL JSON columns reorder object keys on read; the stored receipt must still validate.
const stored = { failed: tests.failed, passed: tests.passed, skipped: tests.skipped, expected: tests.expected };
const data = {
  profile: { verification: { acceptance: { kind: 'browser', testPrefix: 'TestX' } } },
  acceptance: { path: 'acceptance.spec.json', content, digest: digest(content), tests: browserTestNames(spec) },
  baseline: { browser: baseline },
  browserReview: { policy: browserAcceptancePolicy, allowed: true, checks: { coverage: true, regions: true, outputs: true },
    acceptanceDigest: digest(content), baselineDigest: digest(baseline), browser: baseline, inputDigest: 'b'.repeat(64), model: 'synthetic' },
  verification: { policy: 'browser_geometry_v1', runs: 1, browserReceipts: [candidate], testReceipts: [stored], browserBaselineDigest: digest(baseline) },
} as unknown as DeliveryData;

test('browser verification validity tolerates MySQL JSON key reordering but rejects tampered receipts', async suite => {
  await suite.test('a reordered stored test receipt still validates', () => {
    assert.equal(browserVerificationValid(data), true);
  });
  await suite.test('a receipt whose results contradict the stored receipt fails closed', () => {
    const tampered = { ...data, verification: { ...data.verification!, browserReceipts: [receipt(false)] } } as DeliveryData;
    assert.equal(browserVerificationValid(tampered), false);
  });
  await suite.test('a baseline that already passes is not a reproduced defect', () => {
    const satisfied = { ...data, baseline: { browser: candidate },
      browserReview: { ...data.browserReview!, baselineDigest: digest(candidate), browser: candidate },
      verification: { ...data.verification!, browserBaselineDigest: digest(candidate) } } as DeliveryData;
    assert.equal(browserVerificationValid(satisfied), false);
  });
});