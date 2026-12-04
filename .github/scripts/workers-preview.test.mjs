import { describe, expect, it } from "vitest";
import { commentBody, MARKER, previewName, previewNameFromDetailsUrl, previewUrl, workersBuildsRun } from "./workers-preview.mjs";

const WORKER = "design-harness";
const details = (name, worker = WORKER) =>
  `https://dash.cloudflare.com/39ee26fedb9778c480787cb4e871f0ed/workers/services/view/${worker}/production/previews/${name}/builds/8ebeae50-c719-4aed-92b7-0d84d9b10a9c`;

// Every expected name is what wrangler 4.170.0's generatePreviewAlias returns for the same branch and Worker.
describe("the preview name Workers Builds gives a branch", () => {
  it("turns every character outside a-z, 0-9 and - into one -, trimmed and lowercased", () => {
    expect(previewName("wb-comment-test", WORKER)).toBe("wb-comment-test");
    expect(previewName("claude/workers-builds-migration-0km1ok", WORKER)).toBe("claude-workers-builds-migration-0km1ok");
    expect(previewName("t3/Fix_Thing", WORKER)).toBe("t3-fix-thing");
    expect(previewName("--a//b__c--", WORKER)).toBe("a-b-c");
    expect(previewName("a.b.c", WORKER)).toBe("a-b-c");
  });

  it("is none when the name cannot start with a letter", () => {
    expect(previewName("123-fix", WORKER)).toBeUndefined();
    expect(previewName("/", WORKER)).toBeUndefined();
  });

  it("keeps its start and a hash of the branch when it is too long for one DNS label", () => {
    // 63 - "design-harness".length - 1 = 48 characters fit.
    expect(previewName("a".repeat(48), WORKER)).toBe("a".repeat(48));
    expect(previewName("a".repeat(49), WORKER)).toBe(`${"a".repeat(43)}-8f9b`);
    expect(previewName("dependabot/npm_and_yarn/apps/web/vite-7.3.9-and-more-things", WORKER)).toBe(
      "dependabot-npm-and-yarn-apps-web-vite-7-3-9-adc2",
    );
    expect(`${previewName(`feature/${"x".repeat(80)}`, WORKER)}-${WORKER}`).toHaveLength(63);
  });
});

describe("the Workers Builds check run", () => {
  it("names the preview Workers Builds made in its details URL", () => {
    expect(previewNameFromDetailsUrl(details("claude-workers-builds-migration-0km1ok"), WORKER)).toBe("claude-workers-builds-migration-0km1ok");
    expect(previewNameFromDetailsUrl(details("wb-comment-test", "other"), WORKER)).toBeUndefined();
    expect(previewNameFromDetailsUrl(details("Not_A_Label"), WORKER)).toBeUndefined();
    expect(previewNameFromDetailsUrl("https://example.com/previews/x/builds/1", WORKER)).toBeUndefined();
    expect(previewNameFromDetailsUrl(undefined, WORKER)).toBeUndefined();
  });

  it("is the newest run Cloudflare's app reported for this Worker", () => {
    const runs = [
      { id: 1, name: "Workers Builds: design-harness", app: { slug: "cloudflare-workers-and-pages" } },
      { id: 3, name: "Workers Builds: design-harness", app: { slug: "someone-else" } },
      { id: 2, name: "Workers Builds: design-harness", app: { slug: "cloudflare-workers-and-pages" } },
      { id: 4, name: "Workers Builds: todae", app: { slug: "cloudflare-workers-and-pages" } },
    ];
    expect(workersBuildsRun(runs, WORKER).id).toBe(2);
    expect(workersBuildsRun([], WORKER)).toBeUndefined();
  });
});

describe("the preview URL", () => {
  it("is the preview name, the Worker and the workers.dev subdomain", () => {
    expect(previewUrl("wb-comment-test", WORKER, "tounsoo")).toBe("https://wb-comment-test-design-harness.tounsoo.workers.dev");
    expect(previewUrl(undefined, WORKER, "tounsoo")).toBeUndefined();
  });
});

describe("the preview comment", () => {
  const url = "https://wb-comment-test-design-harness.tounsoo.workers.dev";
  const sha = "012382ba087efbac5fe2df8485cd86f545c0aadd";
  const base = { sha, url, worker: WORKER, waitedMinutes: 20 };

  it("links the preview of a passing build and says Cloudflare Access gates it", () => {
    const body = commentBody({ ...base, run: { status: "completed", conclusion: "success", details_url: details("wb-comment-test") } });
    expect(body.startsWith(`<!-- design-harness-cloudflare-preview -->\n`)).toBe(true);
    expect(body).toContain(`Cloudflare Worker preview for ${sha}: ${url}\n`);
    expect(body).toMatch(/Cloudflare Access gates/);
  });

  it("says a failed build did not deploy instead of offering the URL as live", () => {
    const body = commentBody({ ...base, run: { status: "completed", conclusion: "failure", details_url: details("wb-comment-test") } });
    expect(body.startsWith(`${MARKER}\n`)).toBe(true);
    expect(body).toMatch(/did not deploy/);
    expect(body).toMatch(/ended `failure`/);
    expect(body).toMatch(/does not show this commit/);
    expect(body).not.toMatch(/Cloudflare Worker preview for/);
  });

  it("says how long it waited for a build that had not reported", () => {
    for (const run of [undefined, { status: "in_progress", conclusion: null }]) {
      const body = commentBody({ ...base, run });
      expect(body.startsWith(`${MARKER}\n`)).toBe(true);
      expect(body).toMatch(/after 20 minutes/);
      expect(body).toMatch(/may not show this commit yet/);
      expect(body).not.toMatch(/Cloudflare Worker preview for/);
    }
  });

  it("says so when a passing build's preview name could not be worked out", () => {
    const body = commentBody({ ...base, url: undefined, run: { status: "completed", conclusion: "success" } });
    expect(body).toMatch(/could not be worked out/);
  });
});
