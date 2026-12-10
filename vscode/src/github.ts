// GitHub review submission through the `gh` CLI (the user's existing login).
// Comments are added to ONE pending review and submitted together, so the author gets one notification.

import { execFile } from 'node:child_process';
import { toolEnv } from './env';

export interface PendingItem {
  id: string;
  kind: 'comment' | 'reply';
  body: string;
  path: string;
  line: number | null;
  side?: 'LEFT' | 'RIGHT';
  threadId?: string;
  nodeId?: string;
  /** Set once the item is attached to the pending review on GitHub (so a retry skips it). */
  addedTo?: string;
}

export type ReviewEvent = 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES';

function gh(cwd: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { cwd, env: toolEnv(), maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) reject(new Error((stderr || err.message).trim()));
      else resolve(stdout);
    });
  });
}

async function graphql(cwd: string, query: string, vars: Record<string, string>): Promise<any> {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(vars)) args.push('-f', `${k}=${v}`);
  const res = JSON.parse(await gh(cwd, args));
  if (res.errors?.length) throw new Error(res.errors.map((e: any) => e.message).join('; '));
  return res.data;
}

/** The viewer's own pending review on this PR, if one already exists (GitHub allows only one). */
async function existingPendingReview(cwd: string, prNodeId: string): Promise<string | null> {
  const q = `query($pr:ID!){ node(id:$pr){ ... on PullRequest { reviews(states: PENDING, first: 5){ nodes { id viewerDidAuthor } } } } }`;
  const data = await graphql(cwd, q, { pr: prNodeId });
  const mine = (data.node?.reviews?.nodes || []).find((r: any) => r.viewerDidAuthor);
  return mine ? mine.id : null;
}

export interface SubmitResult {
  url: string;
  submitted: number;
}

/**
 * Adds every pending item to one pending review at `headSha`, then submits it.
 * `onProgress` is called after each item is attached, so the caller can persist `addedTo`
 * and a retry after a failure does not post duplicates.
 */
export async function submitReview(
  cwd: string,
  prNodeId: string,
  headSha: string,
  items: PendingItem[],
  event: ReviewEvent,
  body: string,
  onProgress: (items: PendingItem[]) => Promise<void>,
): Promise<SubmitResult> {
  let reviewId = await existingPendingReview(cwd, prNodeId);
  if (!reviewId) {
    const m = `mutation($pr:ID!,$sha:GitObjectID!){ addPullRequestReview(input:{pullRequestId:$pr, commitOID:$sha}){ pullRequestReview { id } } }`;
    reviewId = (await graphql(cwd, m, { pr: prNodeId, sha: headSha })).addPullRequestReview.pullRequestReview.id as string;
  }
  for (const it of items) {
    if (it.addedTo === reviewId) continue;
    try {
      if (it.kind === 'comment') {
        const m = `mutation($r:ID!,$path:String!,$line:Int!,$side:DiffSide!,$body:String!){
          addPullRequestReviewThread(input:{pullRequestReviewId:$r, path:$path, line:$line, side:$side, body:$body}){ thread { id } } }`;
        // -f sends strings; Int args need -F, so pass line through a dedicated call.
        await graphqlTyped(cwd, m, { r: reviewId, path: it.path, side: it.side || 'RIGHT', body: it.body }, { line: String(it.line) });
      } else {
        const m = `mutation($r:ID!,$t:ID!,$body:String!){
          addPullRequestReviewThreadReply(input:{pullRequestReviewId:$r, pullRequestReviewThreadId:$t, body:$body}){ comment { id } } }`;
        await graphql(cwd, m, { r: reviewId, t: it.threadId || '', body: it.body });
      }
    } catch (err: any) {
      const where = it.kind === 'comment' ? `${it.path}:${it.line}` : `reply on ${it.path}${it.line ? ':' + it.line : ''}`;
      throw new Error(`Could not add ${where}: ${err.message}. Fix or remove it, then submit again (comments already added are kept on the pending review).`);
    }
    it.addedTo = reviewId;
    await onProgress(items);
  }
  const s = `mutation($r:ID!,$event:PullRequestReviewEvent!,$body:String){
    submitPullRequestReview(input:{pullRequestReviewId:$r, event:$event, body:$body}){ pullRequestReview { url } } }`;
  const data = await graphql(cwd, s, { r: reviewId, event, body });
  return { url: data.submitPullRequestReview.pullRequestReview.url, submitted: items.length };
}

/** Like `graphql`, plus typed (non-string) variables sent with `-F`. */
async function graphqlTyped(cwd: string, query: string, strVars: Record<string, string>, typedVars: Record<string, string>): Promise<any> {
  const args = ['api', 'graphql', '-f', `query=${query}`];
  for (const [k, v] of Object.entries(strVars)) args.push('-f', `${k}=${v}`);
  for (const [k, v] of Object.entries(typedVars)) args.push('-F', `${k}=${v}`);
  const res = JSON.parse(await gh(cwd, args));
  if (res.errors?.length) throw new Error(res.errors.map((e: any) => e.message).join('; '));
  return res.data;
}

export async function currentBranchPr(cwd: string): Promise<number | null> {
  try {
    const out = JSON.parse(await gh(cwd, ['pr', 'view', '--json', 'number']));
    return typeof out.number === 'number' ? out.number : null;
  } catch {
    return null;
  }
}

export interface PrSummary { number: number; title: string; author: string; branch: string; createdAt: string; isDraft: boolean }

/** Open PRs, newest first (what `gh pr list` returns by default). */
export async function listOpenPrs(cwd: string, limit = 40): Promise<PrSummary[]> {
  const out = JSON.parse(await gh(cwd, ['pr', 'list', '--state', 'open', '--limit', String(limit), '--json', 'number,title,author,headRefName,createdAt,isDraft']));
  return (out as any[])
    .map(p => ({ number: p.number, title: p.title, author: p.author?.login || '', branch: p.headRefName, createdAt: p.createdAt, isDraft: !!p.isDraft }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export async function repoName(cwd: string): Promise<string> {
  return JSON.parse(await gh(cwd, ['repo', 'view', '--json', 'nameWithOwner'])).nameWithOwner;
}
