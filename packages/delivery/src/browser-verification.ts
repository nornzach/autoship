import { Ajv } from 'ajv';
import { browserAcceptancePolicy, browserSpecSchema, browserTestNames } from '../../contracts/src/browser.js';
import type { BrowserReceipt, BrowserSpec } from '../../contracts/src/browser.js';
import type { DeliveryData } from '../../contracts/src/delivery.js';
import { digest } from './models.js';

const validate = new Ajv({ strict: true }).compile<BrowserSpec>(browserSpecSchema);
export function parseBrowserSpec(content: string, prefix: string): BrowserSpec {
  if (content.length > 32768) throw new Error('browser_acceptance_invalid');
  let spec: unknown;
  try { spec = JSON.parse(content); } catch { throw new Error('browser_acceptance_invalid'); }
  if (!validate(spec) || new Set(spec.cases.map(item => item.name)).size !== spec.cases.length
    || spec.cases.some(item => !item.name.startsWith(prefix) || new URL(item.path, 'http://127.0.0.1').origin !== 'http://127.0.0.1')) {
    throw new Error('browser_acceptance_invalid');
  }
  return spec;
}
export function assertBrowserReceipt(value: unknown, spec: BrowserSpec): asserts value is BrowserReceipt {
  const receipt = value as BrowserReceipt | undefined;
  if (!receipt || receipt.policy !== 'browser_geometry_v1' || receipt.specDigest !== digest(spec)
    || typeof receipt.browserVersion !== 'string' || !receipt.browserVersion || receipt.browserVersion.length > 100
    || !Array.isArray(receipt.observations) || receipt.observations.length !== spec.cases.length) throw new Error('browser_receipt_invalid');
  for (const [index, item] of spec.cases.entries()) {
    const observed = receipt.observations[index];
    if (!observed || observed.name !== item.name || observed.width !== item.width || observed.height !== item.height
      || !Number.isFinite(observed.documentWidth) || observed.documentWidth < 0
      || typeof observed.screenshotDigest !== 'string' || !/^[a-f0-9]{64}$/.test(observed.screenshotDigest)
      || !Array.isArray(observed.boxes) || observed.boxes.length > 30 || !Array.isArray(observed.captures)
      || observed.captures.length !== item.captures.length) throw new Error('browser_receipt_invalid');
    if (new Set(observed.boxes.map(box => box.selector)).size !== observed.boxes.length
      || observed.boxes.some(box => !box || typeof box.selector !== 'string' || typeof box.visible !== 'boolean'
        || [box.x, box.y, box.width, box.height].some(value => !Number.isFinite(value)) || box.width < 0 || box.height < 0)) throw new Error('browser_receipt_invalid');
    for (const [captureIndex, selector] of item.captures.entries()) {
      const capture = observed.captures[captureIndex];
      if (!capture || capture.selector !== selector || !Array.isArray(capture.values) || !capture.values.length || capture.values.length > 30
        || capture.values.some(value => typeof value !== 'string' || !value.trim() || value.length > 2000)) throw new Error('browser_receipt_invalid');
    }
  }
}
export function browserTests(spec: BrowserSpec, receipt: BrowserReceipt, baseline?: BrowserReceipt) {
  assertBrowserReceipt(receipt, spec);
  if (baseline) assertBrowserReceipt(baseline, spec);
  const tests = { expected: browserTestNames(spec), passed: [] as string[], failed: [] as string[], skipped: [] as string[] };
  const record = (name: string, passed: boolean) => tests[passed ? 'passed' : 'failed'].push(name);
  for (const [caseIndex, item] of spec.cases.entries()) {
    const observed = receipt.observations[caseIndex]!;
    const box = (selector: string) => {
      const found = observed.boxes.find(value => value.selector === selector);
      if (!found) throw new Error('browser_receipt_invalid');
      return found;
    };
    for (const [index, check] of item.assertions.entries()) {
      const name = `${item.name}/${check.kind}-${index + 1}`;
      if (check.kind === 'noHorizontalOverflow') record(name, observed.documentWidth <= item.width + 1);
      else if (check.kind === 'visible') record(name, box(check.selector).visible);
      else {
        const first = box(check.first), second = box(check.second);
        const inViewport = [first, second].every(value => value.visible && value.x >= -1 && value.x + value.width <= item.width + 1);
        const correct = check.kind === 'above' ? first.y + first.height <= second.y + 1
          : first.x + first.width <= second.x + 1 && Math.min(first.y + first.height, second.y + second.height) > Math.max(first.y, second.y);
        record(name, inViewport && correct);
      }
    }
    item.captures.forEach((_, index) => record(`${item.name}/unchanged-${index + 1}`,
      !baseline || digest(baseline.observations[caseIndex]!.captures[index]!.values) === digest(observed.captures[index]!.values)));
  }
  return tests;
}
export function browserVerificationValid(data: DeliveryData): boolean {
  if (data.profile?.verification.acceptance.kind !== 'browser') return true;
  try {
    const { acceptance, baseline, verification, browserReview } = data;
    if (!acceptance || !browserReview?.allowed || browserReview.policy !== browserAcceptancePolicy
      || !browserReview.checks.coverage || !browserReview.checks.regions || !browserReview.checks.outputs
      || browserReview.acceptanceDigest !== acceptance.digest || acceptance.digest !== digest(acceptance.content)
      || browserReview.baselineDigest !== digest(baseline?.browser) || digest(browserReview.browser) !== browserReview.baselineDigest) return false;
    if (!acceptance?.tests?.length || !baseline?.browser || !verification || verification.policy !== 'browser_geometry_v1'
      || verification.browserReceipts?.length !== verification.runs || verification.testReceipts?.length !== verification.runs) return false;
    const spec = parseBrowserSpec(acceptance.content, data.profile.verification.acceptance.testPrefix);
    if (digest(browserTestNames(spec)) !== digest(acceptance.tests) || !browserTests(spec, baseline.browser).failed.length
      || verification.browserBaselineDigest !== digest(baseline.browser)) return false;
    return verification.browserReceipts.every((receipt, index) => {
      const tests = browserTests(spec, receipt, baseline.browser);
      // MySQL JSON columns reorder object keys on read; compare receipts canonically.
      const canonical = (t: NonNullable<typeof tests>) => digest({ expected: t.expected, passed: t.passed, failed: t.failed, skipped: t.skipped });
      return tests.failed.length === 0 && canonical(tests) === canonical(verification.testReceipts![index]!);
    });
  } catch { return false; }
}
