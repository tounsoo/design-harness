// The Cloudflare Worker's _headers file: the headers Vercel's routes set (scripts/vercel-output.mjs),
// on the same paths, from scripts/app-headers.mjs.
// https://developers.cloudflare.com/workers/static-assets/headers/
import { APP_HEADERS, ASSET_CACHE_HEADERS } from "./app-headers.mjs";

export const HEADER_RULES = [
  { path: "/*", headers: APP_HEADERS },
  { path: "/assets/*", headers: ASSET_CACHE_HEADERS },
];

// Each rule is its path, then one indented "Name: value" line per header, then a blank line.
export function headersFile() {
  const lines = [];
  for (const { path, headers } of HEADER_RULES) {
    lines.push(path);
    for (const [name, value] of Object.entries(headers)) lines.push(`  ${name}: ${value}`);
    lines.push("");
  }
  return lines.join("\n");
}
