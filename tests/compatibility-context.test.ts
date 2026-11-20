import test from 'node:test';
import assert from 'node:assert/strict';
import { compatibilityContext, mentionedEndpoints } from '../apps/supervisor/src/pipeline.js';

const mainGo = `package main

import "net/http"

func newHandler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /api/perf", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]int{"perf": 1})
	})
	mux.HandleFunc("GET /api/models", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, models)
	})
	return mux
}
`;

test('mentionedEndpoints parses method+path pairs from a title', () => {
  assert.deepEqual([...mentionedEndpoints('新增 GET /api/stats 并修改 POST /api/perf')].sort(), ['GET /api/stats', 'POST /api/perf']);
  assert.equal(mentionedEndpoints('改版计算器首页布局').size, 0);
});

test('compatibilityContext keeps the named existing handler and omits unrelated handlers', () => {
  const evidence = compatibilityContext({ 'main.go': mainGo }, '修改 GET /api/perf 的默认行为');
  assert.ok(evidence['main.go'], 'existing endpoint must yield frozen contract evidence');
  assert.match(evidence['main.go'], /GET \/api\/perf/);
  assert.match(evidence['main.go'], /Unrelated handler omitted/);
  assert.doesNotMatch(evidence['main.go'], /GET \/api\/models/);
});

test('a brand-new endpoint yields no contract evidence, so compatibility adjudication is skipped', () => {
  // Regression for llm-calculate issue #43: /api/stats does not exist in the frozen source.
  // The planning gate used to run compatibility adjudication whenever the title named an
  // endpoint; with empty evidence every clause became "unknown" and the run dead-ended at
  // issue_compatibility_uncertain. Empty evidence must skip adjudication (additive change is
  // still gated by planning, baseline replay and independent verification).
  const evidence = compatibilityContext({ 'main.go': mainGo }, '新增只读 GET /api/stats 返回 catalog 统计计数');
  assert.deepEqual(evidence, {});
});