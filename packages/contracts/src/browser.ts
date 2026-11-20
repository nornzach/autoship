export interface BrowserServer { packageDir: string; args: string[]; port: number }
export type BrowserAction = { kind: 'click'; selector: string } | { kind: 'fill' | 'select'; selector: string; value: string };
export type BrowserAssertion = { kind: 'visible'; selector: string } | { kind: 'above' | 'leftOf'; first: string; second: string }
  | { kind: 'noHorizontalOverflow' };
export interface BrowserCase {
  name: string; path: string; width: number; height: number; ready: string;
  actions: BrowserAction[]; assertions: BrowserAssertion[]; captures: string[];
}
export interface BrowserSpec { version: 1; cases: BrowserCase[] }
export const browserAcceptancePolicy = 'browser_acceptance_v3';
export interface BrowserAcceptanceReview {
  policy: typeof browserAcceptancePolicy; allowed: boolean; acceptanceDigest: string; baselineDigest: string; inputDigest: string;
  model: string; decisionId?: string; browser: BrowserReceipt;
  checks: { coverage: boolean; regions: boolean; outputs: boolean };
}
export const browserProbeSpec: BrowserSpec = { version: 1, cases: [{ name: 'BrowserReady', path: '/', width: 1280, height: 800,
  ready: 'body', actions: [], assertions: [{ kind: 'visible', selector: 'body' }], captures: [] }] };
export interface BrowserObservation {
  name: string; width: number; height: number; documentWidth: number;
  boxes: { selector: string; x: number; y: number; width: number; height: number; visible: boolean }[];
  captures: { selector: string; values: string[] }[];
  screenshotDigest: string;
}
export interface BrowserReceipt {
  policy: 'browser_geometry_v1'; specDigest: string; browserVersion: string;
  observations: BrowserObservation[];
}
const selector = { type: 'string', minLength: 1, maxLength: 300 } as const;
export const browserServerSchema = {
  type: 'object', additionalProperties: false, required: ['packageDir', 'args', 'port'], properties: {
    packageDir: { type: 'string', maxLength: 200, pattern: '^(\\.|[A-Za-z0-9_-]+(?:/[A-Za-z0-9_-]+)*)$' },
    args: { type: 'array', maxItems: 12, items: { type: 'string', minLength: 1, maxLength: 200 } },
    port: { type: 'integer', minimum: 1024, maximum: 65535 },
  },
} as const;
export const browserSpecSchema = {
  type: 'object', additionalProperties: false, required: ['version', 'cases'], properties: {
    version: { const: 1 },
    cases: { type: 'array', minItems: 1, maxItems: 6, items: {
      type: 'object', additionalProperties: false, required: ['name', 'path', 'width', 'height', 'ready', 'actions', 'assertions', 'captures'], properties: {
        name: { type: 'string', pattern: '^[A-Za-z][A-Za-z0-9_]{0,100}$' },
        path: { type: 'string', minLength: 1, maxLength: 512, pattern: '^/(?!/)' },
        width: { type: 'integer', minimum: 320, maximum: 2560 }, height: { type: 'integer', minimum: 320, maximum: 1600 },
        ready: selector,
        actions: { type: 'array', maxItems: 20, items: { oneOf: [
          { type: 'object', additionalProperties: false, required: ['kind', 'selector'], properties: { kind: { const: 'click' }, selector } },
          { type: 'object', additionalProperties: false, required: ['kind', 'selector', 'value'], properties: {
            kind: { enum: ['fill', 'select'] }, selector, value: { type: 'string', maxLength: 200 },
          } },
        ] } },
        assertions: { type: 'array', minItems: 1, maxItems: 12, items: { oneOf: [
          { type: 'object', additionalProperties: false, required: ['kind'], properties: { kind: { const: 'noHorizontalOverflow' } } },
          { type: 'object', additionalProperties: false, required: ['kind', 'selector'], properties: { kind: { const: 'visible' }, selector } },
          { type: 'object', additionalProperties: false, required: ['kind', 'first', 'second'], properties: {
            kind: { enum: ['above', 'leftOf'] }, first: selector, second: selector,
          } },
        ] } },
        captures: { type: 'array', maxItems: 10, uniqueItems: true, items: selector },
      },
    } },
  },
} as const;
export function browserTestNames(spec: BrowserSpec): string[] {
  return spec.cases.flatMap(item => [
    ...item.assertions.map((assertion, index) => `${item.name}/${assertion.kind}-${index + 1}`),
    ...item.captures.map((_, index) => `${item.name}/unchanged-${index + 1}`),
  ]);
}
