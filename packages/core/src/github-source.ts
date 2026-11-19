import { createHash } from 'node:crypto';
import { submissionDigest } from './invariants.js';

export function githubContent(title: string, body: string | null) {
  return { title: title.trim() || 'Untitled GitHub item', body: body?.trim() || 'No description provided.' };
}

export function githubSubmission(content: ReturnType<typeof githubContent>) {
  return { title: content.title.slice(0, 160).trimEnd(), body: content.body.slice(0, 16000).trimEnd() };
}

export interface PullRequestIdentity {
  title: string;
  body: string | null;
  headSha: string;
  baseSha: string;
}

export function pullRequestDigest(pull: PullRequestIdentity): string {
  const input = githubContent(pull.title, pull.body);
  const identity = JSON.stringify({ content: submissionDigest(input), headSha: pull.headSha, baseSha: pull.baseSha });
  return createHash('sha256').update(identity).digest('hex');
}
