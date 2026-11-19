import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

export const fixtureRepository = 'fixture/operations-demo';
export const claudeRepository = 'fixture/operations-claude';
const baseSha = 'a'.repeat(40), treeSha = 'b'.repeat(40), prHead = 'c'.repeat(40), incomingHead = 'd'.repeat(40);
const actor = { login: 'fixture-maintainer', id: 41 };
const repositories = [fixtureRepository, claudeRepository].map(full_name => ({ full_name, name: full_name.split('/')[1],
  owner: actor, private: true, default_branch: 'main', archived: false }));
const code = 'package main\n\nfunc Add(a, b int) int { return a - b }\n\nfunc main() {}\n';
const candidate = code.replace('a - b', 'a + b');
const acceptance = 'package main\nimport "testing"\nfunc TestAutoshipAcceptanceAdd(t *testing.T) { if Add(2, 3) != 5 { t.Fatal("wrong sum") } }\n';
const files = Object.entries({ 'go.mod': 'module fixture\n\ngo 1.25\n', 'main.go': code,
  'main_test.go': 'package main\nimport "testing"\nfunc TestIdentity(t *testing.T) { if Add(2, 0) != 2 { t.Fatal("identity regression") } }\n',
}).map(([path, content], index) => ({ path, content, sha: String(index + 1).padStart(40, '0') }));
const issue = { number: 7, title: 'Add returns a-b instead of a+b', body: 'Add(2, 3) should return 5, not -1.',
  state: 'open', created_at: new Date().toISOString(), user: actor };
const pull = (repository: (typeof repositories)[number], number: number, title: string, body: string, ref: string, sha: string) => ({ number, title, body,
  html_url: `https://github.com/${repository.full_name}/pull/${number}`, base: { ref: 'main', sha: baseSha, repo: repository },
  head: { ref, sha, repo: repository }, labels: [], state: 'open', merged: false, changed_files: 1,
  created_at: issue.created_at, user: actor });
export async function startOperationsFixture() {
  const reviews = new Map<string, { id: number; html_url: string; commit_id: string; body: string; user: typeof actor; state: string }>();
  const states = repositories.map(repository => ({ repository, root: `/github/repos/${repository.full_name}`,
    incoming: pull(repository, 8, 'Update documentation', 'Document the return value.', 'docs', incomingHead),
    declinedIssue: { ...issue, number: 10, title: 'Unspecified change request', body: 'No requirement provided.', state_reason: null as string | null,
      html_url: `https://github.com/${repository.full_name}/issues/10` },
    declinedPull: pull(repository, 11, 'Unspecified pull request', 'No requirement provided.', 'declined', 'f'.repeat(40)),
    published: null as ReturnType<typeof pull> | null, branch: null as string | null,
    comment: null as { id: number; html_url: string; body: string; user: typeof actor } | null }));
  const requests: string[] = [], failures: string[] = [];
  const server = createServer(async (request, response) => {
    try {
      const url = new URL(request.url!, 'http://localhost');
      const pathname = decodeURIComponent(url.pathname), method = request.method;
      requests.push(`${method} ${pathname}`);
      const send = (data: unknown, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(data)); };
      const body = async () => {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
      };
      if (pathname === '/typesafe/v1/systemone' && method === 'POST') {
        const input = await body();
        if (input.state?.issue || input.state?.pullRequest) {
          const keys = Object.keys(input.state);
          assert.equal(keys.length, 1);
          assert.deepEqual(Object.keys(input.state[keys[0]!]).sort(), ['body', 'title']);
        }
        const declined = (input.state?.issue ?? input.state?.pullRequest)?.title?.startsWith('Unspecified');
        const answers = Object.fromEntries(Object.keys(input.questions).map(name => [name, name === 'scope'
          ? { type: 'choice', choice: 'sum', probabilities: { sum: 0.99, greet: 0.005, unsupported: 0.005 } }
          : { type: 'noul', noul: ['actionable', 'matches', 'valuable'].includes(name) && !declined ? 0.99 : 0.01 }]));
        return send({ model: input.model, usage: { input_tokens: 120, output_tokens: 0 }, answers });
      }
      if (pathname === '/deepseek/chat/completions' && method === 'POST') {
        const input = await body();
        const system = String(input.messages.find((message: { role: string }) => message.role === 'system')?.content ?? '');
        let content = 'Fixture edit complete.';
        let toolCalls: unknown[] | undefined;
        if (input.tools) {
          const toolResults = input.messages.filter((message: { role: string }) => message.role === 'tool').length;
          const claude = input.tools.some((tool: { function: { name: string } }) => tool.function.name === 'Edit');
          if (claude && toolResults === 0) {
            toolCalls = [{ id: 'call_fixture_read', type: 'function', function: { name: 'Read', arguments: JSON.stringify({ file_path: '/workspace/main.go' }) } }];
          } else if (toolResults === (claude ? 1 : 0)) {
            assert.ok(claude || input.tools.some((tool: { function: { name: string } }) => tool.function.name === 'edit'));
            toolCalls = [{ id: 'call_fixture_edit', type: 'function', function: { name: claude ? 'Edit' : 'edit', arguments: JSON.stringify(claude
              ? { file_path: '/workspace/main.go', old_string: 'a - b', new_string: 'a + b' }
              : { path: 'main.go', oldText: 'a - b', newText: 'a + b' }) } }];
          }
        } else if (system.includes('root cause and approach')) content = JSON.stringify({ plan: 'Replace subtraction with addition in Add, retaining the function interface.', paths: ['main.go'] });
        else if (system.includes('ONE independent Go acceptance')) content = acceptance;
        else if (system.includes('Review only the supplied pull request diff')) content = JSON.stringify({ summary: 'Fixture: reviewed the pinned change.', findings: [] });
        else { assert.match(String(input.messages[0].content), /exactly the word READY/); content = 'READY'; }
        return send({ id: 'fixture-completion', created: 1, model: input.model, object: 'chat.completion',
          usage: { prompt_tokens: 120, completion_tokens: 20, total_tokens: 140 },
          choices: [{ index: 0, finish_reason: toolCalls ? 'tool_calls' : 'stop', message: {
            role: 'assistant', content: toolCalls ? null : content, ...(toolCalls ? { tool_calls: toolCalls } : {}),
          } }] });
      }
      if (method === 'GET' && pathname === '/github/user') return send(actor);
      if (method === 'GET' && pathname === '/github/user/repos') return send(repositories);
      const state = states.find(item => pathname === item.root || pathname.startsWith(`${item.root}/`));
      assert.ok(state, `Unexpected fixture repository: ${pathname}`);
      const { repository, root, incoming, published, branch, comment, declinedIssue, declinedPull } = state;
      if (method === 'GET') {
        if (pathname === root) return send(repository);
        if (pathname === `${root}/git/ref/heads/main`) return send({ object: { type: 'commit', sha: baseSha } });
        if (pathname.startsWith(`${root}/git/ref/heads/autoship/`)) return branch && pathname.endsWith(`/${branch}`)
          ? send({ object: { type: 'commit', sha: prHead } }) : send({ message: 'Not Found' }, 404);
        if (pathname === `${root}/git/commits/${baseSha}`) return send({ sha: baseSha, tree: { sha: treeSha } });
        if (pathname === `${root}/git/trees/${treeSha}`) return send({ truncated: false, tree: files.map(({ path, content, sha }) => ({
          path, sha, size: Buffer.byteLength(content), mode: '100644', type: 'blob',
        })) });
        const blob = files.find(file => pathname === `${root}/git/blobs/${file.sha}`);
        if (blob) return send({ encoding: 'base64', content: Buffer.from(blob.content).toString('base64') });
        if (pathname === `${root}/issues`) return send(declinedIssue.state === 'open' ? [issue, declinedIssue] : [issue]);
        if (pathname === `${root}/issues/7`) return send(issue);
        if (pathname === `${root}/issues/10`) return send(declinedIssue);
        if (pathname === `${root}/issues/7/comments`) return send(comment ? [comment] : []);
        if (pathname === `${root}/pulls`) return send(url.searchParams.has('head') ? published ? [published] : []
          : [incoming, ...(published ? [published] : []), ...(declinedPull.state === 'open' ? [declinedPull] : [])]);
        if (pathname === `${root}/pulls/8`) return send(incoming);
        if (pathname === `${root}/pulls/11`) return send(declinedPull);
        if (pathname === `${root}/pulls/9` && published) return send(published);
        if (pathname === `${root}/pulls/8/files` || pathname === `${root}/pulls/9/files` && published) return send([{
          filename: 'main.go', patch: '@@ -3,1 +3,1 @@\n-func Add(a, b int) int { return a - b }\n+func Add(a, b int) int { return a + b }',
        }]);
        if (pathname === `${root}/commits/${incomingHead}/check-runs` || pathname === `${root}/commits/${prHead}/check-runs`) return send({ total_count: 0, check_runs: [] });
        if (pathname === `${root}/pulls/8/reviews` || pathname === `${root}/pulls/9/reviews`) return send(reviews.has(pathname) ? [reviews.get(pathname)] : []);
      }
      if (method === 'PATCH') {
        const input = await body();
        assert.equal(input.state, 'closed');
        if (pathname === `${root}/issues/10`) {
          assert.equal(input.state_reason, 'not_planned');
          declinedIssue.state = 'closed'; declinedIssue.state_reason = input.state_reason;
          return send(declinedIssue);
        }
        if (pathname === `${root}/pulls/11`) {
          declinedPull.state = 'closed';
          return send(declinedPull);
        }
      }
      if (method === 'POST') {
        const input = await body();
        if (pathname === `${root}/issues/10/comments` || pathname === `${root}/issues/11/comments`) {
          assert.match(input.body, /intake (?:policy|criteria)/);
          const number = pathname === `${root}/issues/10/comments` ? 10 : 11;
          return send({ id: 46, html_url: `https://github.com/${repository.full_name}/issues/${number}#issuecomment-46`, body: input.body, user: actor }, 201);
        }
        if (pathname === `${root}/git/trees`) {
          assert.equal(input.base_tree, treeSha);
          assert.deepEqual(input.tree, [{ path: 'main.go', mode: '100644', type: 'blob', content: candidate }]);
          return send({ sha: 'e'.repeat(40) }, 201);
        }
        if (pathname === `${root}/git/commits`) {
          assert.deepEqual(input.parents, [baseSha]);
          assert.equal(input.tree, 'e'.repeat(40));
          return send({ sha: prHead }, 201);
        }
        if (pathname === `${root}/git/refs`) {
          assert.equal(branch, null);
          assert.equal(input.sha, prHead);
          const nextBranch = String(input.ref).replace(/^refs\/heads\//, '');
          assert.match(nextBranch, /^autoship\/[a-f0-9-]{36}$/);
          state.branch = nextBranch;
          return send({ ref: input.ref, object: { sha: prHead } }, 201);
        }
        if (pathname === `${root}/pulls`) {
          assert.equal(published, null);
          assert.equal(input.base, 'main'); assert.equal(input.head, branch);
          state.published = pull(repository, 9, input.title, input.body, branch!, prHead);
          return send(state.published, 201);
        }
        if (pathname === `${root}/pulls/8/reviews` || pathname === `${root}/pulls/9/reviews` && published) {
          assert.equal(reviews.has(pathname), false);
          const reviewed = pathname === `${root}/pulls/8/reviews` ? incoming : published!;
          assert.equal(input.commit_id, reviewed.head.sha); assert.equal(input.event, 'COMMENT');
          const postedReview = { id: 42, html_url: `${reviewed.html_url}#pullrequestreview-42`, commit_id: reviewed.head.sha,
            body: input.body, user: actor, state: 'COMMENTED' };
          reviews.set(pathname, postedReview);
          return send(postedReview, 200);
        }
        if (pathname === `${root}/issues/7/comments`) {
          assert.equal(comment, null);
          assert.match(input.body, /repository CI not configured/);
          state.comment = { id: 45, html_url: `https://github.com/${repository.full_name}/issues/7#issuecomment-45`, body: input.body, user: actor };
          return send(state.comment, 201);
        }
      }
      throw new Error(`Unexpected fixture request: ${method} ${pathname}`);
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
      response.writeHead(501, { 'content-type': 'application/json' }); response.end(JSON.stringify({ message: failures.at(-1) }));
    }
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  return { origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, failures,
    close: () => { server.closeAllConnections(); server.close(); } };
}
