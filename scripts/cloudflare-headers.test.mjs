import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { HEADER_RULES, headersFile } from "./cloudflare-headers.mjs";

describe("the Worker's _headers file", () => {
  let scratch;
  afterEach(() => scratch && rmSync(scratch, { recursive: true, force: true }));

  it("gives every response the app's security headers and the hashed assets a year's immutable cache", () => {
    expect(headersFile()).toBe(
      [
        "/*",
        "  Content-Security-Policy: connect-src 'self' https://api.anthropic.com; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        "  X-Content-Type-Options: nosniff",
        "  Referrer-Policy: no-referrer",
        "  X-Frame-Options: DENY",
        "",
        "/assets/*",
        "  Cache-Control: public, max-age=31536000, immutable",
        "",
      ].join("\n"),
    );
  });

  it("sets the same headers on the same paths as Vercel's prebuilt output", () => {
    scratch = mkdtempSync(join(tmpdir(), "headers-"));
    const built = join(scratch, "dist");
    mkdirSync(built);
    writeFileSync(join(built, "index.html"), "<!doctype html>");
    execFileSync(process.execPath, [join(import.meta.dirname, "vercel-output.mjs"), built, join(scratch, "vercel")], { stdio: "pipe" });
    const { routes } = JSON.parse(readFileSync(join(scratch, "vercel", "config.json"), "utf8"));

    const vercel = routes.filter((route) => route.headers).map((route) => ({ path: route.src.replace("(.*)", "*"), headers: route.headers }));
    expect(HEADER_RULES).toEqual(vercel);
  });
});
