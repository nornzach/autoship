// A policy change may reconsider an old denial once; polling the same policy
// must never turn a probabilistic gate into retry-until-approved.
export const planVersion = 'pilot_plan_v2';
export const generalPlanVersion = 'general_plan_v6';
export const generalPlanEvidencePolicy = 'general_plan_evidence_v1';
export const planCounterexamplePolicy = 'general_plan_counterexample_v1';
export const supersededPlanVersions: readonly (string | null)[] = [null, 'pilot_plan_v1', 'general_plan_v1'];
export const codingVersion = 'pilot_coding_v2';
export const pilotSyntax = 'Source import policy: use exactly one exported function declaration with plain identifier parameters (no default parameters, destructuring or arrow functions). Local const/let declarations, return, if, numeric operators, conditionals, string literals and template literals are allowed. The only permitted property accesses are .trim and .length; the only permitted call is .trim() with no arguments. Do not use global helpers such as String, reassignment, imports, loops, classes or async code. The sum inputs are numbers; greet input is a string. This narrow contract does not require coercion or handling other input types.';

export function pilotPlan(fixture: 'sum' | 'greet'): string {
  const behavior = fixture === 'sum'
    ? 'Implement sum(a,b) using numeric addition a+b. sum(2,3) must return 5; preserve correct results for zero, negative numbers and decimals.'
    : 'Implement greet(name) by trimming surrounding whitespace from name, using world when the trimmed name is empty, and returning Hello, NAME! with the comma, space and exclamation mark. greet("  Zach  ") must return "Hello, Zach!"; greet("   ") must return "Hello, world!"; preserve ordinary names.';
  return `${behavior} Change only src/${fixture}.mjs, preserving its exports. Keep dependencies, credentials, tests, CI workflow and publishing policy unchanged. Reproduce the trusted acceptance failure on the base snapshot, then run existing regression tests and trusted acceptance checks in two independent fresh remote containers.`;
}
