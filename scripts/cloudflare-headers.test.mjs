import { describe, expect, it } from "vitest";
import { headersFile } from "./cloudflare-headers.mjs";

describe("the Worker's _headers file", () => {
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
});
