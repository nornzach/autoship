export interface GoTestReceipt {
  expected: string[]; passed: string[]; failed: string[]; skipped: string[];
}
export function goTestFailureExcerpt(output: string, failed: string[]): string {
  const failedTests = new Set(failed);
  const excerpts: string[] = [];
  for (const line of output.split('\n')) {
    let event: { Action?: string; Test?: string; Output?: string } | null;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?.Action !== 'output' || !event.Test || !failedTests.has(event.Test) || typeof event.Output !== 'string') continue;
    const message = event.Output.trim();
    if (message && !/^(=== RUN|--- FAIL:)/.test(message)) excerpts.push(`${event.Test}: ${message.slice(0, 500)}`);
  }
  return excerpts.join('\n').slice(0, 1900);
}
export function inspectGoTestOutput(output: string, packageName: string, expected: string[], exitCode: number) {
  const started = new Set<string>(), ended = new Map<string, string>();
  let valid = expected.length > 0 && new Set(expected).size === expected.length;
  let packageStarted = false, packageResult: string | undefined, buildFailed = false;
  const belongs = (name: string) => expected.some(test => name === test || name.startsWith(`${test}/`));
  for (const line of output.split('\n').filter(line => line.trim())) {
    let event: { Action?: string; Package?: string; Test?: string; Output?: string };
    try { event = JSON.parse(line); } catch { valid = false; continue; }
    if (!event || typeof event.Action !== 'string' || event.Test !== undefined && typeof event.Test !== 'string'
      || event.Output !== undefined && typeof event.Output !== 'string') { valid = false; continue; }
    if (event.Action === 'build-fail' || event.Output?.includes('[build failed]')) buildFailed = true;
    if (event.Package !== packageName) continue;
    if (!event.Test) {
      if (event.Action === 'start') { if (packageStarted) valid = false; packageStarted = true; }
      if (['pass', 'fail', 'skip'].includes(event.Action)) {
        if (!packageStarted || packageResult) valid = false;
        packageResult = event.Action;
      }
      continue;
    }
    if (typeof event.Test !== 'string') { valid = false; continue; }
    if (!belongs(event.Test)) continue;
    if (!packageStarted || packageResult) valid = false;
    if (event.Action === 'run') {
      if (started.has(event.Test)) valid = false;
      started.add(event.Test);
    } else if (['pass', 'fail', 'skip'].includes(event.Action)) {
      if (!started.has(event.Test) || ended.has(event.Test)) valid = false;
      ended.set(event.Test, event.Action);
    }
  }
  const names = (outcome: string) => [...ended].filter(([, value]) => value === outcome).map(([name]) => name).sort();
  const tests: GoTestReceipt = { expected: [...expected].sort(), passed: names('pass'), failed: names('fail'), skipped: names('skip') };
  const complete = valid && packageStarted && expected.every(name => ended.has(name)) && [...started].every(name => ended.has(name));
  return { tests, buildFailed,
    passed: complete && !buildFailed && exitCode === 0 && packageResult === 'pass' && tests.failed.length === 0 && tests.skipped.length === 0,
    assertionFailure: complete && !buildFailed && exitCode === 1 && packageResult === 'fail' && tests.failed.length > 0 && tests.skipped.length === 0 };
}
