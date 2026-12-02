// Turns the built app into the static assets the Cloudflare Worker serves (wrangler.jsonc), with
// their headers in a _headers file, so Cloudflare serves what CI built and tested and never builds
// anything itself. The built app is copied, not changed: the end-to-end tests' copy stays as it was.
// Usage: node scripts/cloudflare-output.mjs <built app dir> <output dir>
import { cpSync, existsSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { headersFile } from "./cloudflare-headers.mjs";

const [from, to] = process.argv.slice(2);
if (!from || !to) throw new Error("Usage: node scripts/cloudflare-output.mjs <built app dir> <output dir>");
if (!existsSync(join(from, "index.html"))) throw new Error(`${from} has no index.html: build the app first.`);

rmSync(to, { recursive: true, force: true });
cpSync(from, to, { recursive: true });
writeFileSync(join(to, "_headers"), headersFile());
console.log(`Static assets for the Cloudflare Worker written to ${to}.`);
