// The Cloudflare Worker's _headers file: the headers Vercel's routes set (scripts/vercel-output.mjs),
// on the same paths, from scripts/app-headers.mjs.
// https://developers.cloudflare.com/workers/static-assets/headers/
import { APP_HEADERS, ASSET_CACHE_HEADERS } from "./app-headers.mjs";

export const HEADER_RULES = [
  { path: "/*", headers: APP_HEADERS },
  { path: "/assets/*", headers: ASSET_CACHE_HEADERS },
];

export function headersFile() {
  return HEADER_RULES.map(({ path, headers }) => [path, ...Object.entries(headers).map(([name, value]) => `  ${name}: ${value}`), ""].join("\n")).join("\n");
}
