// Posts or updates the pull request comment that links the Workers Builds branch preview.
// Workers Builds (Cloudflare's Git integration) builds a Preview of the `design-harness` Worker on every push to
// a branch other than main, at https://<preview name>-design-harness.tounsoo.workers.dev, and reports it as the
// check run "Workers Builds: design-harness" from the cloudflare-workers-and-pages app. It posts no comment of
// its own on a pull request. This script waits for that check run on the head commit, then writes one comment
// that starts with MARKER: the preview URL when the build passed, and the build's state when it failed or had
// not reported in time. It uses only Node's built-ins, so the job needs no install.
// Copied from tounsoo/todae's .github/scripts/workers-preview.mjs, with this repository's marker.
import { createHash } from "node:crypto";
import { fileURLToPath } from "node:url";

export const MARKER = "<!-- design-harness-cloudflare-preview -->";
const CHECK_APP = "cloudflare-workers-and-pages";
const MAX_DNS_LABEL = 63;
const HASH_LENGTH = 4;
const ALIAS = /^[a-z](?:[a-z0-9-]*[a-z0-9])?$/;

// Wrangler's rule for a preview name made from a branch (generatePreviewAlias in
// workers-sdk packages/deploy-helpers/src/deploy/helpers/preview-alias.ts, wrangler 4.170.0): every
// character outside a-z, A-Z, 0-9 and - becomes -, runs of - become one, leading and trailing - go, and the
// rest is lowercased. `<name>-<worker>` is one DNS label, so a name longer than 63 - worker - 1 characters
// keeps its first characters and ends in - and the first 4 hex digits of the SHA-256 of the raw branch name.
// A name that does not start with a letter gets no alias, so this returns undefined.
export function previewName(branch, worker) {
  const name = branch
    .replace(/[^a-zA-Z0-9-]/g, "-")
    .replace(/-+/g, "-")
    .replace(/^-+|-+$/g, "")
    .toLowerCase();
  if (!ALIAS.test(name)) return undefined;
  const room = MAX_DNS_LABEL - worker.length - 1;
  if (name.length <= room) return name;
  const suffix = `-${createHash("sha256").update(branch).digest("hex").slice(0, HASH_LENGTH)}`;
  if (room - suffix.length < 1) return undefined;
  return `${name.slice(0, room - suffix.length)}${suffix}`;
}

// The check run's details URL names the Preview Cloudflare built:
// https://dash.cloudflare.com/<account>/workers/services/view/<worker>/production/previews/<name>/builds/<id>
export function previewNameFromDetailsUrl(detailsUrl, worker) {
  const match = /^https:\/\/dash\.cloudflare\.com\/[0-9a-f]+\/workers\/services\/view\/([^/]+)\/[^/]+\/previews\/([^/]+)\/builds\//.exec(
    detailsUrl ?? "",
  );
  if (!match || match[1] !== worker || !ALIAS.test(match[2])) return undefined;
  return match[2];
}

// The newest Workers Builds check run for the Worker, from a list of GitHub check runs.
export function workersBuildsRun(checkRuns, worker) {
  return checkRuns
    .filter((run) => run.app?.slug === CHECK_APP && run.name === `Workers Builds: ${worker}`)
    .sort((a, b) => b.id - a.id)[0];
}

export function previewUrl(name, worker, subdomain) {
  return name ? `https://${name}-${worker}.${subdomain}.workers.dev` : undefined;
}

const ACCESS = "Cloudflare Access gates this Worker's preview URLs, so it asks you to sign in.";

// `run` is the check run, or undefined when none reported in time. `url` is undefined when no preview name
// could be worked out.
export function commentBody({ sha, url, run, worker, waitedMinutes }) {
  const check = `\`Workers Builds: ${worker}\``;
  const log = run?.details_url ? ` [Build log](${run.details_url}).` : "";
  const at = url ? ` at ${url}` : "";
  let text;
  if (run?.status === "completed" && run.conclusion === "success") {
    text = url
      ? `Cloudflare Worker preview for ${sha}: ${url}\n\n${ACCESS}${log}`
      : `Workers Builds built ${sha}, but its preview name could not be worked out from the branch.${log}`;
  } else if (run?.status === "completed") {
    text = `Workers Builds did not deploy ${sha}: ${check} ended \`${run.conclusion}\`. The branch preview${at} does not show this commit.${log}`;
  } else {
    const state = run ? `${check} was still \`${run.status}\`` : `${check} had not reported`;
    text = `${state} for ${sha} after ${waitedMinutes} minutes, so the branch preview${at} may not show this commit yet. Workers Builds updates the preview when the build finishes.${log}`;
  }
  return `${MARKER}\n${text}`;
}

async function githubRequest(path, { method = "GET", body } = {}) {
  const response = await fetch(`https://api.github.com/${path}`, {
    method,
    signal: AbortSignal.timeout(30_000),
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${process.env.GH_TOKEN}`,
      "x-github-api-version": "2022-11-28",
      ...(body ? { "content-type": "application/json" } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!response.ok) throw new Error(`GitHub ${method} ${path} answered ${response.status}`);
  return response.json();
}

async function waitForRun({ repository, sha, worker, waitMinutes, pollSeconds }) {
  const deadline = Date.now() + waitMinutes * 60_000;
  const name = encodeURIComponent(`Workers Builds: ${worker}`);
  let run;
  for (;;) {
    // A failed read keeps the last run seen and tries again, so one GitHub error does not end the wait.
    try {
      const { check_runs: runs } = await githubRequest(`repos/${repository}/commits/${sha}/check-runs?check_name=${name}&per_page=100`);
      run = workersBuildsRun(runs, worker) ?? run;
    } catch (error) {
      console.log(`::warning::Reading the check runs failed, retrying: ${error.message}`);
    }
    if (run?.status === "completed" || Date.now() >= deadline) return run;
    await new Promise((resolve) => setTimeout(resolve, pollSeconds * 1000));
  }
}

async function upsertComment({ repository, pr, body }) {
  for (let page = 1; ; page += 1) {
    const comments = await githubRequest(`repos/${repository}/issues/${pr}/comments?per_page=100&page=${page}`);
    const mine = comments.find((comment) => comment.user?.login === "github-actions[bot]" && comment.body?.startsWith(MARKER));
    if (mine) return githubRequest(`repos/${repository}/issues/comments/${mine.id}`, { method: "PATCH", body: { body } });
    if (comments.length < 100) break;
  }
  return githubRequest(`repos/${repository}/issues/${pr}/comments`, { method: "POST", body: { body } });
}

async function main() {
  const missing = ["GH_TOKEN", "REPOSITORY", "PR", "SHA", "BRANCH", "WORKER", "WORKERS_SUBDOMAIN"].filter((key) => !process.env[key]);
  if (missing.length > 0) throw new Error(`${missing.join(", ")} not set`);
  const { REPOSITORY: repository, PR: pr, SHA: sha, BRANCH: branch, WORKER: worker, WORKERS_SUBDOMAIN: subdomain } = process.env;
  const waitMinutes = Number(process.env.WAIT_MINUTES ?? 20);
  const pollSeconds = Number(process.env.POLL_SECONDS ?? 20);
  const run = await waitForRun({ repository, sha, worker, waitMinutes, pollSeconds });
  const fromBranch = previewName(branch, worker);
  const fromCheckRun = previewNameFromDetailsUrl(run?.details_url, worker);
  if (fromCheckRun && fromBranch && fromCheckRun !== fromBranch) {
    console.log(`::warning::Workers Builds named the preview ${fromCheckRun}, not ${fromBranch} as worked out from ${branch}. The comment uses ${fromCheckRun}.`);
  }
  const url = previewUrl(fromCheckRun ?? fromBranch, worker, subdomain);
  if (!run || run.status !== "completed" || run.conclusion !== "success") {
    console.log(`::warning::Workers Builds had no passing ${worker} build for ${sha}: ${run ? `${run.status} ${run.conclusion ?? ""}`.trim() : "no check run"}.`);
  }
  await upsertComment({ repository, pr, body: commentBody({ sha, url, run, worker, waitedMinutes: waitMinutes }) });
  console.log(url ? `Preview comment points at ${url}` : "Preview comment has no URL: no preview name for this branch.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`::error::${error.message}`);
    process.exit(1);
  });
}
