/**
 * End-to-end tests of the built app in a real Chromium, with Playwright.
 * `npm run e2e` builds the app and runs this file; it serves dist/ with
 * Vite's preview server, opens each test in a fresh browser context (so a
 * fresh IndexedDB), and fails on the first broken expectation of each test.
 *
 * Playwright is a pinned dev dependency (the root package.json). Chromium is
 * the browser Playwright installed (CI runs `npx playwright install
 * chromium`), except where a Chromium is already installed at
 * /opt/pw-browsers/chromium, which local runs use as it is. Set
 * E2E_SCREENSHOTS to a folder to save screenshots of the app.
 */
import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { strFromU8, unzipSync } from "fflate";
import { build as viteBuild, preview } from "vite";
import { build as esbuild } from "esbuild";
import { errorBody, fakeAnthropic, streamEvents } from "./fake-anthropic.mjs";
import { APP_CSP, APP_HEADERS } from "../../../scripts/app-headers.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

/** The Chromium this environment ships, when there is one; otherwise Playwright's own. */
const PREINSTALLED_CHROMIUM = "/opt/pw-browsers/chromium";
const executable = existsSync(PREINSTALLED_CHROMIUM) ? { executablePath: PREINSTALLED_CHROMIUM } : {};

const shots = process.env.E2E_SCREENSHOTS;
if (shots) mkdirSync(shots, { recursive: true });
const only = process.argv.slice(2);

const tests = [];
const test = (name, fn) => tests.push({ name, fn });

// ---- helpers ---------------------------------------------------------------

const SCENARIOS = ["rooms-list", "lantern-open", "lantern-booked", "lantern-held"];
// The seed's views: core's two light ones, and the same two in the dark scheme.
const VIEWS = ["desktop", "phone", "desktop-dark", "phone-dark"];
const FRAMES = SCENARIOS.length * VIEWS.length;
// Tally keeps its own two views.
const TALLY_VIEWS = ["desktop", "phone"];

/**
 * The header's button for a main view (Canvas, Variants, Project or
 * Proposals), in its toggle group. A count badge sits inside its button, so
 * the name is matched from its start.
 */
const mainView = (page, name) => page.getByRole("group", { name: "Main view" }).getByRole("button", { name: new RegExp(`^${name}`) });

async function openApp(browser, base, options = {}) {
  // The fake API's certificate is self-signed; only it is reached at api.anthropic.com (see the runner).
  // E2E_SCALE=2 saves screenshots at twice the density; it changes no CSS pixel a test reads.
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, deviceScaleFactor: Number(process.env.E2E_SCALE ?? 1), acceptDownloads: true, ignoreHTTPSErrors: true, ...options });
  const page = await context.newPage();
  const errors = [];
  const logs = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => logs.push(message.text()));
  await page.goto(base);
  return { context, page, errors, logs };
}

/** Waits until core's report for `revision` includes every frame's answer. */
async function measured(page, revision) {
  await page.waitForSelector(`.checks[data-measured][data-revision="${revision}"]`, { timeout: 60000, state: "attached" });
}

async function report(page) {
  return JSON.parse((await page.locator('[data-testid="report-json"]').textContent()) ?? "null");
}

const failing = (value) => value.rules.filter((rule) => rule.status === "fail").map((rule) => rule.rule);

/**
 * Reads `read()` until `accept` takes its value, and returns it: for what the
 * app sets a tick after a click or a key, which a read straight away can
 * miss. It fails with `message` and the last value after 100 tries, 50 ms apart.
 */
async function eventually(page, read, accept, message) {
  for (let tries = 0; ; tries += 1) {
    const value = await read();
    if (accept(value)) return value;
    assert.ok(tries < 100, `${message}; last read ${JSON.stringify(value)}`);
    await page.waitForTimeout(50);
  }
}

/** Waits until the element a locator finds is focused. */
async function becomesFocused(page, locator, message) {
  await eventually(page, () => focused(locator), (value) => value === true, message);
}

/** Opens the Checks tab and its details, where every rule in force is listed with its findings. */
async function showAllRules(page) {
  await page.getByRole("tab", { name: /Checks/ }).click();
  const details = page.getByTestId("checks-details");
  await details.waitFor({ state: "attached" });
  if (!(await details.evaluate((element) => element.open))) await details.locator("summary").first().click();
}

async function showCode(page, file) {
  await page.getByRole("tab", { name: "Code" }).click();
  await page.locator("#code-file select, select#code-file, .code-file select").first().selectOption(file);
}

async function editFile(page, file, change) {
  await showCode(page, file);
  const editor = page.locator('[data-testid="code-editor"]');
  const before = await editor.inputValue();
  const after = change(before);
  assert.notEqual(after, before, `the edit of ${file} changes nothing`);
  await editor.fill(after);
  return after;
}

async function shot(page, name) {
  if (shots) await page.screenshot({ path: join(shots, `${name}.png`) });
}

/** One part of the page, scrolled into view, only when screenshots are being saved. */
async function shotOf(locator, name) {
  if (shots) await locator.screenshot({ path: join(shots, `${name}.png`) });
}

/** The page as it is now in dark as well, only when screenshots are being saved. */
async function shotDark(page, name) {
  if (!shots) return;
  await page.emulateMedia({ colorScheme: "dark" });
  // Todae's colours ease from one scheme to the other.
  await page.waitForTimeout(400);
  await shot(page, name);
  await page.emulateMedia({ colorScheme: "light" });
}

/** The booking spec with Hold room primary too: a second primary action. */
const SECOND_PRIMARY = (text) => text.replace('"variant": "secondary", "text": "Hold room"', '"variant": "primary", "text": "Hold room"');
/**
 * Notes above the booking page's body that push Book room below the first
 * view on a phone, and a door code too long to wrap, which makes the page
 * wider than a phone. A spec on Todae cannot draw an undersized control or
 * faint text (every Todae control is 24 px or more, and its tones pass AA);
 * Tally on Mantine can (`TALLY_UNDERSIZED`, `TALLY_FAINT`).
 */
const TALL_AND_WIDE = (text) =>
  text
    .replace('"facts": ["seats", "booked-note", "held-note"]', '"facts": ["seats", "booked-note", "held-note", "notes", "code"]')
    .replace(
      '    "hold": {',
      `    "notes": { "type": "Stack.Root", "props": { "gap": "normal" }, "children": [${Array.from({ length: 14 }, (_, index) => `"note-${index + 1}"`).join(", ")}] },\n${Array.from({ length: 14 }, (_, index) => `    "note-${index + 1}": { "type": "Text.Root", "props": { "as": "p", "text": "Note ${index + 1}: every room is cleaned between bookings, and its screen is reset." }, "children": [] },\n`).join("")}    "code": { "type": "Text.Root", "props": { "as": "p", "text": "Door code ${"7".repeat(80)}" }, "children": [] },\n    "hold": {`,
    );

const BOOKING_SCENARIOS = SCENARIOS.filter((scenario) => scenario !== "rooms-list");

/**
 * A frame's iframe, once its artboard is on screen, it is live and its page
 * is drawn. A frame off screen is parked once it is measured (its iframe
 * leaves the DOM and its snapshot stays), and drawn again in a fresh
 * document when it comes near the screen, so a test brings it on screen
 * first, as a person would.
 */
async function liveFrame(page, title) {
  const viewport = page.locator(`.frame-viewport[data-frame-name="${title}"]`).first();
  await viewport.waitFor({ state: "attached" });
  await viewport.evaluate((element) => element.scrollIntoView({ block: "center", inline: "center" }));
  // Live, and its page drawn in the new document.
  await page.locator(`.frame-viewport[data-frame-name="${title}"][data-drawn] iframe[title="${title}"]`).first().waitFor({ state: "attached", timeout: 60000 });
  return page.frameLocator(`iframe[title="${title}"]`).first();
}

/**
 * Every frame the board shows, one at a time: each brought on screen until
 * it is live and its page drawn, with its iframe and its Playwright frame. Frames out of sight are parked, so a test that reaches into
 * every frame visits each in turn.
 */
async function* everyLiveFrame(page) {
  const titles = await page.locator(".board .frame-card:not([data-hidden]) .frame-viewport[data-frame-name]").evaluateAll((elements) => elements.map((element) => element.dataset.frameName));
  for (const title of titles) {
    await liveFrame(page, title);
    const iframe = page.locator(`iframe[title="${title}"]`).first();
    const frame = await (await iframe.elementHandle()).contentFrame();
    yield { title, iframe, frame };
  }
}

/** Each overlay's box in one frame. */
async function overlays(page, scenario, view) {
  const frame = (await liveFrame(page, `${scenario} at ${view}`));
  return frame.locator("[data-design-harness-overlay]").evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
}

/** True when `outer` (an overlay) surrounds `inner`. */
const surrounds = (outer, inner) => outer.x <= inner.x && outer.y <= inner.y && outer.x + outer.width >= inner.x + inner.width && outer.y + outer.height >= inner.y + inner.height;

/** Waits until every frame of the booking page has `count` overlays, and the rooms page's frames none. */
async function outlinedInBookingFrames(page, count) {
  for (const scenario of BOOKING_SCENARIOS) {
    for (const view of VIEWS) {
      await (await liveFrame(page, `${scenario} at ${view}`)).locator("[data-design-harness-overlay]").nth(count - 1).waitFor({ state: "attached" });
      assert.equal((await overlays(page, scenario, view)).length, count, `${scenario} at ${view} outlines ${count}`);
    }
  }
  for (const view of VIEWS) assert.equal((await overlays(page, "rooms-list", view)).length, 0, `rooms-list at ${view} outlines nothing`);
}

/** The boxes of every button named `name` in a frame. */
async function buttonBoxes(page, scenario, view, name) {
  return (await liveFrame(page, `${scenario} at ${view}`)).getByRole("button", { name, exact: true }).evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect().toJSON()));
}

// ---- tests -----------------------------------------------------------------

test("the seeded Nook project renders every frame", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  const cards = await page.locator(".frame-card").evaluateAll((elements) => elements.map((element) => [element.dataset.frameKey, element.dataset.state]));
  assert.deepEqual(cards, SCENARIOS.flatMap((scenario) => VIEWS.map((view) => [`${scenario}@${view}`, "measured"])));
  for (const scenario of SCENARIOS) {
    for (const view of VIEWS) {
      const frame = (await liveFrame(page, `${scenario} at ${view}`));
      const title = (await frame.locator("h1").textContent())?.trim();
      assert.equal(title, scenario === "rooms-list" ? "Rooms" : "Lantern", `${scenario} at ${view} shows its title`);
    }
  }
  const booked = await (await liveFrame(page, 'lantern-booked at phone')).locator("text=Booked until 3 pm").count();
  assert.equal(booked, 1, "the booked scenario's state reaches the page");
  await shot(page, "board-light");
  assert.deepEqual(errors, []);
});

test("a nested deep link boots the app, with its scripts and packages from the app's root", async ({ browser, base }) => {
  // The server answers every path with the app (Cloudflare's single-page-application handling, Vite's preview).
  const { page, errors } = await openApp(browser, `${base}projects/nook/booking`);
  await measured(page, 1);
  const loaded = await page.evaluate(() => ({
    scripts: [...document.querySelectorAll("script[src]")].map((script) => new URL(script.src).pathname),
    vendor: window.performance.getEntriesByType("resource").map((entry) => new URL(entry.name).pathname).filter((path) => path.includes("/vendor/")),
  }));
  assert.ok(loaded.scripts.length > 0 && loaded.scripts.every((path) => path.startsWith("/assets/")), `scripts load from /assets/: ${loaded.scripts.join(", ")}`);
  assert.ok(loaded.vendor.length > 0 && loaded.vendor.every((path) => path.startsWith("/vendor/")), `packages load from /vendor/: ${loaded.vendor.join(", ")}`);
  assert.equal(await page.getByTestId("report-status").textContent(), "pass");
  assert.deepEqual(errors, []);
});

test("the legal prototype passes every rule, the rendered rules included", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  const value = await report(page);
  assert.equal(value.status, "pass");
  assert.deepEqual(value.findings, []);
  const rendered = value.rules.filter((rule) => rule.type === "rendered").map((rule) => [rule.rule, rule.status]);
  assert.deepEqual(rendered, [
    ["accessible-names", "pass"],
    ["heading-structure", "pass"],
    ["no-sideways-scroll", "pass"],
    ["rank-1-in-first-view", "pass"],
    ["target-size", "pass"],
    ["text-contrast", "pass"],
  ]);
  assert.equal(value.rules.length, 30);
  assert.equal(await page.getByTestId("report-status").textContent(), "pass");
});

test("a frame drawn again outlines its finding without moving the board", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await editFile(page, "pages/booking.json", SECOND_PRIMARY);
  await measured(page, 2);
  await showAllRules(page);
  await page.locator('.rule[data-rule="one-primary-per-page"] .finding').first().click();
  // The camera has moved to the finding's first artboard; from here only the test moves the board.
  await (await liveFrame(page, "lantern-open at desktop")).locator("[data-design-harness-overlay]").nth(1).waitFor({ state: "attached" });
  const area = page.locator(".board-area");
  const bottom = await area.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  // The last row's frames were parked out of sight: they are drawn again, and outline both actions in their own page.
  const last = "lantern-held at phone-dark";
  await page.locator(`.frame-viewport[data-frame-name="${last}"][data-drawn]`).waitFor({ state: "attached", timeout: 60000 });
  await page.frameLocator(`iframe[title="${last}"]`).locator("[data-design-harness-overlay]").nth(1).waitFor({ state: "attached" });
  await page.waitForTimeout(500);
  assert.equal(await area.evaluate((element) => element.scrollTop), bottom, "an outline scrolls only its own frame's page, never the board");
});

test("an undersized control brings the rendered target-size finding, highlighted in its frame", async ({ browser, base }) => {
  const { page } = await openTally(browser, base);
  await editFile(page, "pages/expense.json", TALLY_UNDERSIZED);
  await measured(page, 2);
  const value = await report(page);
  assert.deepEqual(failing(value), ["target-size"]);
  const finding = value.findings.find((item) => item.rule === "target-size" && item.scenario === "lunch-open" && item.view === "desktop");
  assert.ok(finding, "target-size flags lunch-open at desktop");
  assert.match(finding.message, /^At 1280 by 900: button "[AB]" is \d+×\d+ CSS px, under 24, and fails the spacing exception\.$/);
  assert.equal(typeof finding.element, "number");
  await showAllRules(page);
  await page.locator('.rule[data-rule="target-size"] .finding').filter({ hasText: finding.message }).filter({ hasText: "scenario lunch-open" }).filter({ hasText: /view desktop$/ }).click();
  const frame = (await liveFrame(page, 'lunch-open at desktop'));
  await frame.locator("[data-design-harness-overlay]").waitFor({ state: "attached" });
  const overlay = await frame.locator("[data-design-harness-overlay]").boundingBox();
  const target = await frame.getByRole("button", { name: finding.evidence.name, exact: true }).boundingBox();
  assert.ok(overlay && target && overlay.x <= target.x && overlay.x + overlay.width >= target.x + target.width, "the outline is drawn around the control");
  assert.equal(await page.locator('.frame-card[data-frame-key="lunch-open@desktop"]').getAttribute("data-selected"), "");
  await shot(page, "failing-rendered-light");
});

test("the same prototype gives the same report on reload", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await editFile(page, "pages/booking.json", TALL_AND_WIDE);
  await measured(page, 2);
  const first = await report(page);
  await page.waitForTimeout(500); // the edit is saved once typing pauses
  await page.reload();
  await measured(page, 1);
  const again = await report(page);
  assert.deepEqual(again, first);
  assert.deepEqual(failing(again), ["no-sideways-scroll", "rank-1-in-first-view"]);
});

test("a newer edit wins over frames still measuring an older one", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await editFile(page, "pages/booking.json", SECOND_PRIMARY);
  await page.waitForSelector('.checks[data-revision="2"]', { state: "attached" });
  const editor = page.locator('[data-testid="code-editor"]');
  await editor.fill((await editor.inputValue()).replace('"variant": "primary", "text": "Hold room"', '"variant": "secondary", "text": "Hold room"'));
  await measured(page, 3);
  const value = await report(page);
  assert.equal(value.status, "pass", `revision 3 is the legal source again: ${failing(value)}`);
});

test("export then import round-trips the project", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  assert.equal(download.suggestedFilename(), "nook.design-harness.json");
  const path = await download.path();
  const exported = JSON.parse(readFileSync(path, "utf8"));
  assert.equal(exported.format, "design-harness/project");
  assert.equal(exported.project.id, "nook");
  assert.deepEqual(exported.prototypes.map((item) => [item.id, item.name, item.prototype.format]), [["booking-spec", "Booking", "spec"]]);

  await editFile(page, "pages/rooms.json", (text) => text.replace('"as": "h1", "text": "Rooms"', '"as": "h1", "text": "Spaces"'));
  await measured(page, 2);
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Spaces");

  await page.locator('[data-testid="import-file"]').setInputFiles(path);
  await measured(page, 1);
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Rooms");
  assert.equal((await report(page)).status, "pass");
  await page.reload();
  await measured(page, 1);
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Rooms", "the import was saved");

  const broken = join(dirname(path), "broken.json");
  writeFileSync(broken, JSON.stringify({ ...exported, project: { ...exported.project, views: [] } }));
  await page.locator('[data-testid="import-file"]').setInputFiles(broken);
  await page.getByText("broken.json was not imported").waitFor();
  assert.ok((await page.locator(".app-notices").textContent()).includes('rendered rule "target-size" is in force, but the config names no views'));
});

// ---- stored TSX prototypes: their files and a notice -------------------------

/**
 * The open prototype as a stored TSX prototype: the files and manifest the
 * app's own Export code writes, which is TSX as a person would write it, as a
 * project stored before every prototype was a spec kept one.
 */
async function tsxFromExport(page) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-code").click()]);
  const entries = unzipSync(readFileSync(await download.path()));
  const prefix = `${download.suggestedFilename().replace(/\.zip$/, "")}/src/prototype/`;
  const files = {};
  for (const [path, bytes] of Object.entries(entries)) if (path.startsWith(prefix) && path !== `${prefix}manifest.json`) files[path.slice(prefix.length)] = strFromU8(bytes);
  return { ...JSON.parse(strFromU8(entries[`${prefix}manifest.json`])), files };
}

/**
 * Imports the open project again with a stored TSX prototype, "booking",
 * before its own, and returns it. It opens first, as its notice, its files
 * and nothing else: nothing renders or checks it.
 */
async function importWithTsx(page) {
  const tsx = await tsxFromExport(page);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
  const file = join(mkdtempSync(join(tmpdir(), "design-harness-tsx-")), "nook.design-harness.json");
  writeFileSync(file, JSON.stringify({ ...exported, prototypes: [{ id: "booking", name: "Booking", prototype: tsx }, ...exported.prototypes] }));
  await page.locator('[data-testid="import-file"]').setInputFiles(file);
  await page.getByTestId("tsx-notice").waitFor();
  return tsx;
}

/**
 * Words a spec puts in a part's text that would be markup, and code, if
 * anything read them as HTML: an image whose error handler writes into the
 * app's DOM, and a script that writes into its storage.
 */
const HOSTILE_TEXT = `<img src="data:," onerror="window.parent.document.body.setAttribute('data-pwned', '1')"><script>localStorage.setItem("pwned", "1")</script>`;

test("a frame cannot reach the app: no parent DOM, storage, cookies or network", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  // A spec runs no prototype code: what it says is data. This one writes markup and a script into a part's text, on every rooms frame.
  await editFile(page, "pages/rooms.json", (text) => text.replace('"text": "Pick a free room to book or hold."', `"text": ${JSON.stringify(HOSTILE_TEXT)}`));
  await measured(page, 2);
  assert.equal(await page.evaluate(() => document.body.getAttribute("data-pwned")), null);
  assert.equal(await page.evaluate(() => localStorage.getItem("pwned")), null);

  // Off-screen frames are parked once measured; every iframe in the DOM is sandboxed, and each frame is visited live below.
  const sandboxes = await page.locator("iframe").evaluateAll((elements) => elements.map((element) => element.getAttribute("sandbox")));
  assert.ok(sandboxes.length > 0 && sandboxes.length <= FRAMES, `${sandboxes.length} live frames`);
  assert.ok(sandboxes.every((value) => value === "allow-scripts"));

  let visited = 0;
  let rooms = 0;
  for await (const { title, iframe, frame } of everyLiveFrame(page)) {
    visited += 1;
    assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
    // The spec's words are text in the page, never elements: no image, no script of theirs, and nothing they asked for ran.
    const drawn = await frame.evaluate((words) => ({
      asText: [...document.querySelectorAll("#root *")].some((element) => element.children.length === 0 && element.textContent === words),
      images: document.querySelectorAll("#root img").length,
      handlers: document.querySelectorAll("[onerror]").length,
      scripts: [...document.scripts].filter((script) => script.textContent.includes("pwned")).length,
      storage: (() => {
        try {
          return localStorage.getItem("pwned");
        } catch (error) {
          return error.name;
        }
      })(),
    }), HOSTILE_TEXT);
    if (title.startsWith("rooms-list")) {
      rooms += 1;
      assert.deepEqual(drawn, { asText: true, images: 0, handlers: 0, scripts: 0, storage: "SecurityError" }, `${title}: the spec's words are text`);
    } else assert.deepEqual({ ...drawn, asText: false }, { asText: false, images: 0, handlers: 0, scripts: 0, storage: "SecurityError" }, title);
    // Whatever code ran in a frame, the frame itself keeps it from the app. Playwright's own code in the frame stands in for any code there: a part of the library, json-render, or a renderer bug.
    const probe = await frame.evaluate(async () => {
      const attempt = async (fn) => {
        try {
          const value = await fn();
          return `reached: ${String(value).slice(0, 40)}`;
        } catch (error) {
          return error instanceof Error ? error.name : String(error);
        }
      };
      return {
        origin: self.origin,
        parentDocument: await attempt(() => window.parent.document.title),
        parentLocation: await attempt(() => window.parent.location.href),
        topStorage: await attempt(() => window.top.localStorage.length),
        storage: await attempt(() => localStorage.length),
        indexedDB: await attempt(() => indexedDB.open("design-harness")),
        cookie: await attempt(() => document.cookie),
        fetch: await attempt(() => fetch(document.referrer || "/").then((response) => response.status)),
        inlineHandler: await new Promise((resolve) => {
          const image = document.createElement("img");
          image.setAttribute("onerror", "document.body.dataset.ran = 'yes'");
          image.src = "data:,broken";
          document.body.append(image);
          setTimeout(() => resolve(document.body.dataset.ran ?? "blocked"), 200);
        }),
        injectedScript: await new Promise((resolve) => {
          const script = document.createElement("script");
          script.textContent = "document.body.dataset.injected = 'yes'";
          document.body.append(script);
          setTimeout(() => resolve(document.body.dataset.injected ?? "blocked"), 100);
        }),
        channelInDom: document.documentElement.getAttribute("data-channel") ?? "hidden",
        evalString: await attempt(() => eval("1")),
        functionConstructor: await attempt(() => new Function("return 1")()),
      };
    });
    assert.deepEqual(probe, {
      origin: "null",
      parentDocument: "SecurityError",
      parentLocation: "SecurityError",
      topStorage: "SecurityError",
      storage: "SecurityError",
      indexedDB: "SecurityError",
      cookie: "SecurityError",
      fetch: "TypeError",
      inlineHandler: "blocked",
      injectedScript: "blocked",
      channelInDom: "hidden",
      evalString: "EvalError",
      functionConstructor: "EvalError",
    }, title);
  }
  assert.equal(visited, FRAMES, "every frame was probed");
  assert.equal(rooms, VIEWS.length, "every rooms frame drew the spec's words as text");
});

test("the board opens a frame at full size and the project view reads the config", async ({ browser, base }) => {
  for (const colorScheme of ["light", "dark"]) {
    const { page, context } = await openApp(browser, base, { colorScheme });
    await measured(page, 1);
    if (colorScheme === "dark") await shot(page, "board-dark");
    await page.getByRole("button", { name: "Open Booking, room open — desktop (Lantern open) at full size" }).click();
    const viewport = await page.locator('.frame-card[data-frame-key="lantern-open@desktop"] .frame-viewport').boundingBox();
    assert.equal(Math.round(viewport.width), 1280);
    await shot(page, `full-size-${colorScheme}`);
    await page.getByRole("button", { name: "Back to board" }).click();
    await mainView(page, "Project").click();
    await page.getByRole("heading", { name: "What a prototype can build with" }).waitFor();
    for (const text of ["@tounsoo/todae 0.11.3", "primary-action", "Room details", "TARGET_MIN_PX", "Rules in force (29)", "No proposals yet"]) {
      assert.ok((await page.locator(".project").textContent()).includes(text), `the project view shows ${text}`);
    }
    await shot(page, `project-${colorScheme}`);
    if (colorScheme === "dark") {
      await mainView(page, "Canvas").click();
      await editFile(page, "pages/booking.json", TALL_AND_WIDE);
      await measured(page, 2);
      await showAllRules(page);
      await page.locator('.rule[data-rule="rank-1-in-first-view"] .finding').filter({ hasText: /view phone$/ }).filter({ hasText: "scenario lantern-open" }).first().click();
      await shot(page, "failing-rendered-dark");
    }
    await context.close();
  }
});

/**
 * A stand-in for esm.sh on another origin: it answers esm.sh's URL scheme
 * (`/<package>@<version>[/<subpath>]?external=...`) with the vendor build's
 * files, with CORS, as a CDN would. It proves the URL path of the package
 * source (import map entries that are URLs, a stylesheet link, the CSP's
 * origin allowance) without the network.
 */
async function fakeCdn({ stand } = {}) {
  const manifest = JSON.parse(readFileSync(join(root, "dist", "vendor", "manifest.json"), "utf8"));
  const routes = new Map();
  for (const [name, { versions }] of Object.entries(manifest.packages)) {
    // `stand`: a version this build does not vendor, served by the CDN with a vendored version's files standing in for it.
    const extra = stand && stand.package === name ? [[stand.version, versions[stand.as]]] : [];
    for (const [version, entry] of [...Object.entries(versions), ...extra]) {
      for (const [specifier, file] of Object.entries(entry.modules)) routes.set(`/${name}@${version}${specifier.slice(name.length)}`, { file, type: "text/javascript" });
      for (const [path, file] of Object.entries(entry.files)) routes.set(`/${name}@${version}/${path}`, { file, type: "text/css" });
    }
  }
  const served = [];
  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://cdn.invalid");
    const route = routes.get(url.pathname);
    served.push(`${url.pathname}${url.search}`);
    if (!route) {
      response.writeHead(404, { "access-control-allow-origin": "*" }).end();
      return;
    }
    response.writeHead(200, { "content-type": route.type, "access-control-allow-origin": "*" }).end(readFileSync(join(root, "dist", "vendor", route.file)));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { origin: `http://127.0.0.1:${server.address().port}`, served, close: () => new Promise((resolve) => server.close(resolve)) };
}

test("frames load React and the library by URL from a CDN-shaped origin", async ({ browser, base }) => {
  const cdn = await fakeCdn();
  try {
    const { page, errors } = await openApp(browser, `${base}?packages=esm.sh&packages-origin=${encodeURIComponent(cdn.origin)}`);
    await measured(page, 1);
    const value = await report(page);
    assert.equal(value.status, "pass", `every rule passes when packages come by URL: ${failing(value)}`);
    assert.ok(cdn.served.includes("/react@19.3.1"));
    assert.ok(cdn.served.includes("/react-dom@19.3.1/client?external=react,react-dom"));
    assert.ok(cdn.served.includes("/@tounsoo/todae@0.11.3?external=react,react-dom"));
    assert.ok(cdn.served.includes("/@tounsoo/todae@0.11.3/dist/todae.css"));
    assert.deepEqual(errors, []);
  } finally {
    await cdn.close();
  }
});

// ---- a project on another library: Tally on Mantine ----------------------------

const TALLY_SCENARIOS = ["expenses-list", "lunch-open", "lunch-submitted", "lunch-saved"];
/**
 * Two 1-letter Mantine buttons in their compact size, joined in a
 * Button.Group: each is 22 CSS px tall, and with no gap between them their
 * centres are closer than 24 px whatever font draws the letters, so neither
 * meets the spacing exception (side by side with the slot's gap, a wider
 * fallback font pushed them past it on CI).
 */
const TALLY_UNDERSIZED = (text) =>
  text
    .replace('"alternate": ["save"', '"alternate": ["save", "pair"')
    .replace('    "submit": {', '    "pair": { "type": "Button.Group", "props": {}, "children": ["a", "b"] },\n    "a": { "type": "Button", "props": { "variant": "subtle", "size": "compact-xs", "text": "A" }, "children": [] },\n    "b": { "type": "Button", "props": { "variant": "subtle", "size": "compact-xs", "text": "B" }, "children": [] },\n    "submit": {');
/** A Mantine button in yellow on white, which is under 4.5:1 in the light view and the dark one. */
const TALLY_FAINT = (text) =>
  text.replace('"alternate": ["save"', '"alternate": ["save", "faint"').replace('    "submit": {', '    "faint": { "type": "Button", "props": { "variant": "white", "color": "yellow", "text": "Faint helper text" }, "children": [] },\n    "submit": {');

/**
 * Tally, core's second worked example, as a project file: its config (core's
 * TypeScript, bundled here) and its legal spec prototype, read from the
 * files core's own tests read, so the two cannot drift apart.
 */
async function tallyProjectFile() {
  const core = join(root, "..", "..", "packages", "core");
  const bundled = await esbuild({ stdin: { contents: 'export { tally } from "./examples/tally/project";', resolveDir: core, loader: "ts" }, bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
  const { tally } = await import(`data:text/javascript;base64,${Buffer.from(bundled.outputFiles[0].text).toString("base64")}`);
  const dir = join(core, "examples", "tally", "prototypes", "spec", "legal", "expense");
  const manifest = JSON.parse(readFileSync(join(dir, "manifest.json"), "utf8"));
  const files = {};
  for (const folder of ["layouts", "pages"]) for (const name of readdirSync(join(dir, folder)).sort()) files[`${folder}/${name}`] = readFileSync(join(dir, folder, name), "utf8");
  const file = join(mkdtempSync(join(tmpdir(), "design-harness-tally-")), "tally.design-harness.json");
  writeFileSync(file, JSON.stringify({ format: "design-harness/project", version: 1, project: tally, prototypes: [{ id: "expense", name: "Expense", prototype: { ...manifest, files } }] }));
  return file;
}

/** Imports Tally over the seeded project and waits until its own frames are measured. */
async function importTally(page) {
  await measured(page, 1);
  await page.locator('[data-testid="import-file"]').setInputFiles(await tallyProjectFile());
  await page.locator('iframe[title="lunch-open at desktop"]').waitFor({ state: "attached" });
  await measured(page, 1);
}

async function openTally(browser, base) {
  const opened = await openApp(browser, base);
  await importTally(opened.page);
  return opened;
}

test("a project on another library, Mantine, renders on the board with every rule passing, and an injected violation is flagged", async ({ browser, base }) => {
  const { page, errors, logs } = await openTally(browser, base);
  const value = await report(page);
  assert.equal(value.status, "pass", `the legal Tally prototype passes every rule: ${JSON.stringify(value.rules.filter((rule) => rule.status !== "pass").map((rule) => [rule.rule, rule.status, rule.findings.slice(0, 3).map((finding) => finding.message)]))}`);
  for (const rule of ["target-size", "accessible-names", "heading-structure", "text-contrast", "rank-1-in-first-view", "no-sideways-scroll"]) {
    assert.equal(value.rules.find((item) => item.rule === rule)?.status, "pass", `${rule} ran on measured Mantine frames`);
  }
  for (const scenario of TALLY_SCENARIOS) for (const view of TALLY_VIEWS) assert.equal(await page.locator(`.frame-card[data-state="measured"] .frame-viewport[data-frame-name="${scenario} at ${view}"]`).count(), 1, `${scenario} at ${view} is on the board, measured`);
  // Mantine's own parts, inside its provider, in each view's scheme: the phone view is dark.
  const open = (await liveFrame(page, 'lunch-open at desktop'));
  assert.equal((await open.locator("h1").textContent()).trim(), "Team lunch");
  assert.equal(await open.locator("button.mantine-Button-root").count(), 2);
  assert.equal(await open.getByLabel("Amount in euros").count(), 1, `Mantine's label names the amount field: ${logs.join("\n").slice(0, 3000)}`);
  assert.equal(await open.getByLabel("Amount in euros").inputValue(), "48.20");
  assert.equal(await open.locator(":root").getAttribute("data-mantine-color-scheme"), "light");
  assert.equal(await (await liveFrame(page, 'lunch-open at phone')).locator(":root").getAttribute("data-mantine-color-scheme"), "dark");
  await shot(page, "tally-board-light");

  // Injected: the expense's title drawn as an h3, which only the measured heading structure can see.
  await editFile(page, "pages/expense.json", (text) => text.replace('"name": { "type": "Title", "props": { "order": 1,', '"name": { "type": "Title", "props": { "order": 3,'));
  await measured(page, 2);
  const broken = await report(page);
  assert.deepEqual(failing(broken), ["heading-structure"]);
  assert.ok(broken.findings.some((finding) => finding.rule === "heading-structure" && finding.scenario === "lunch-open"), "the finding names the Mantine frame it was measured in");
  // The checks panel leads with the one thing to fix, in plain words, its places on the Mantine frames.
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await page.getByTestId("checks-headline").textContent(), "1 thing to fix");
  assert.deepEqual(await page.locator(".fix").evaluateAll((items) => items.map((item) => item.dataset.rule)), ["heading-structure"]);
  const fix = page.locator('.fix[data-rule="heading-structure"]');
  assert.match(await fix.getByTestId("fix-message").textContent(), /The page has no visible title/);
  // The finding is about the whole page, at no element: Show selects its Mantine frame and outlines nothing.
  const place = fix.getByRole("button", { name: "Show Lunch open — desktop" });
  await place.click();
  await page.locator('.frame-card[data-frame-key="lunch-open@desktop"][data-selected]').waitFor({ state: "attached" });
  await eventually(page, () => place.getAttribute("aria-pressed"), (value) => value === "true", "the place shown is pressed");
  assert.equal(await (await liveFrame(page, 'lunch-open at desktop')).locator("[data-design-harness-overlay]").count(), 0);
  await showAllRules(page);
  assert.equal(await page.getByTestId("report-status").textContent(), "fail");
  assert.ok((await page.locator('.rule[data-rule="heading-structure"] .finding').filter({ hasText: "scenario lunch-open" }).count()) > 0, "the rule list behind Details names the finding in its frame");
  await shot(page, "tally-checks-light");

  // A part that throws while it renders (an input given text) fails its frames: it is never measured as missing.
  await editFile(page, "layouts/amount-question.json", (text) => text.replace('"min": 0, "decimalScale": 2 }', '"min": 0, "decimalScale": 2, "text": "48" }'));
  const card = page.locator('[data-frame-key="lunch-open@desktop"]');
  await page.waitForFunction(() => document.querySelector('[data-frame-key="lunch-open@desktop"]')?.getAttribute("data-state") === "failed", undefined, { timeout: 60000 });
  assert.match(await card.textContent(), /NumberInput could not render/);
  assert.equal((await report(page)).status === "pass", false, "a frame that failed to render does not pass");
  assert.deepEqual(errors, []);
});

test("Tally's spec frames carry element tags at the expanded keys, Mantine parts included", async ({ browser, base }) => {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await context.addInitScript(() => {
    if (window.top !== window) return;
    window.__frameMessages = [];
    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "snapshot") window.__frameMessages.push(JSON.parse(JSON.stringify(event.data)));
    });
  });
  const page = await context.newPage();
  await page.goto(base);
  await importTally(page);
  const messages = await page.evaluate(() => window.__frameMessages);
  await context.close();
  const open = messages.filter((item) => item.snapshot.scenario === "lunch-open" && item.snapshot.view === "desktop").pop();
  assert.ok(open, "the lunch-open frame answered");
  for (const tag of ["submit", "save", "amount/field", "rules/control"]) assert.ok(open.tags.includes(tag), `the frame drew ${tag}: ${open.tags.join(", ")}`);
});

test("a Mantine project loads its library and stylesheet by name and version from a CDN-shaped origin", async ({ browser, base }) => {
  const cdn = await fakeCdn();
  try {
    const opened = await openApp(browser, `${base}?packages=esm.sh&packages-origin=${encodeURIComponent(cdn.origin)}`);
    await importTally(opened.page);
    const value = await report(opened.page);
    assert.equal(value.status, "pass", `every rule passes when Mantine comes by URL: ${failing(value)}`);
    assert.ok(cdn.served.includes("/@mantine/core@9.7.4?external=react,react-dom"));
    assert.ok(cdn.served.includes("/@mantine/core@9.7.4/styles.css"));
    assert.deepEqual(opened.errors, []);
  } finally {
    await cdn.close();
  }
});

// ---- the agent, against the fake API -----------------------------------------

/** A key that only the fake API accepts; no real key is used anywhere. */
const KEY = "sk-ant-e2e-fake-0123456789abcdefghijklmnop";
/** patch_spec's input that makes Hold room primary, and the one that makes it secondary again. */
const HOLD_PRIMARY = { path: "pages/booking.json", patches: '{"op":"replace","path":"/elements/hold/props/variant","value":"primary"}' };
const HOLD_SECONDARY = { path: "pages/booking.json", patches: '{"op":"replace","path":"/elements/hold/props/variant","value":"secondary"}' };
/** patch_spec's input that renames Hold room to say how long a hold lasts. */
const RENAME_HOLD = { path: "pages/booking.json", patches: '{"op":"replace","path":"/elements/hold/props/text","value":"Hold for 10 minutes"}' };
/** patch_spec's input that renames the rooms page Spaces. */
const RENAME_ROOMS = { path: "pages/rooms.json", patches: '{"op":"replace","path":"/elements/heading/props/text","value":"Spaces"}' };

const toolReply = (id, name, input, text) => ({
  events: streamEvents({ id: `msg_${id}`, blocks: [{ type: "thinking", thinking: `Planning: ${id}.` }, ...(text ? [{ type: "text", text }] : []), { type: "tool_use", id: `toolu_${id}`, name, input }], stopReason: "tool_use" }),
  delayMs: 5,
});
const textReply = (text) => ({ events: streamEvents({ id: "msg_end", blocks: [{ type: "text", text }], stopReason: "end_turn" }), delayMs: 5 });

/** Everything the last message of a request says, its tool results and text blocks joined. */
function lastMessage(body) {
  const content = body.messages.at(-1).content;
  return typeof content === "string" ? content : content.map((block) => (block.type === "text" ? block.text : block.type === "tool_result" ? block.content : "")).join("\n");
}

async function enterKey(page, { remember = false } = {}) {
  await page.getByLabel("Your Anthropic API key").fill(KEY);
  if (remember) await page.getByRole("checkbox", { name: "Remember on this device" }).check();
  await page.getByRole("button", { name: "Use this key" }).click();
  await page.getByText("Settings and key").waitFor();
}

async function ask(page, text) {
  await page.getByRole("textbox", { name: "Message the agent" }).fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}

/** Waits for the newest turn to end, and returns how it ended. */
async function turnEnded(page) {
  await page.waitForFunction(() => {
    const reply = [...document.querySelectorAll(".chat-reply")].at(-1);
    return reply && reply.getAttribute("data-end") !== "running";
  }, null, { timeout: 60000 });
  return page.locator(".chat-reply").last().getAttribute("data-end");
}

test("the agent patches a spec through the API, and the frames and checks follow", async ({ browser, base, api }) => {
  const { page, logs } = await openApp(browser, base);
  await measured(page, 1);
  api.script([
    toolReply("rename", "patch_spec", RENAME_ROOMS, "Renaming the rooms page."),
    (body) => {
      assert.match(lastMessage(body), /Checks for revision 2, with every frame measured: pass\./, "the app sends the measured checks back without being asked");
      return textReply("The rooms page is now called Spaces, and every rule passes.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Call the rooms page Spaces");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Spaces");
  await measured(page, 2);
  assert.equal((await report(page)).status, "pass");
  const reply = page.locator(".chat-reply").last();
  assert.equal(await reply.locator('.chat-tool[data-tool="patch_spec"] .chat-tool-title').textContent(), "Changed the rooms page", "the tool call reads as a plain summary");
  assert.equal(await reply.locator('.chat-tool[data-tool="patch_spec"] .chat-tool-name').textContent(), "Patched pages/rooms.json", "its exact title is in its details");
  assert.match(await reply.locator(".chat-checks").textContent(), /Checks pass, revision 2/);
  assert.match(await reply.getByTestId("turn-usage").textContent(), /in · 480 out · about \$/);
  const [first] = api.requests;
  assert.equal(first.headers.authorization, `Bearer ${KEY}`);
  assert.equal(first.headers["anthropic-dangerous-direct-browser-access"], "true");
  assert.match(first.headers["anthropic-beta"], /server-side-fallback-2026-07-01/);
  assert.deepEqual([first.body.model, first.body.output_config, first.body.thinking, first.body.tool_choice, first.body.fallbacks, first.body.stream], ["claude-opus-5-5", { effort: "medium" }, { type: "adaptive", display: "summarized" }, { type: "auto" }, "default", true]);
  assert.deepEqual(api.requests[1].body.messages.slice(0, first.body.messages.length), first.body.messages, "the second request extends the first");
  assert.ok(logs.every((line) => !line.includes(KEY)), "the key is never logged");
  await shot(page, "chat-edit-light");
});

test("a second primary action: the failing check reaches the agent, and its fix passes", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  api.script([
    toolReply("stand-out", "patch_spec", HOLD_PRIMARY),
    (body) => {
      const text = lastMessage(body);
      assert.match(text, /with every frame measured: fail\./);
      assert.match(text, /- one-primary-per-page \(count\)[^\n]*\n {2}violation: Page "booking" has 2 primary actions, more than 1/);
      return toolReply("fix", "patch_spec", HOLD_SECONDARY, "one-primary-per-page fails: a page holds one primary action. Hold room goes back to secondary.");
    },
    (body) => {
      assert.match(lastMessage(body), /with every frame measured: pass\./);
      return textReply("Hold room stays secondary: the project allows one primary action per page, and it is Book room.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Make Hold room a primary button too");
  assert.equal(await turnEnded(page), "done");
  const checks = await page.locator(".chat-reply").last().locator(".chat-checks").evaluateAll((items) => items.map((item) => item.getAttribute("data-status")));
  assert.deepEqual(checks, ["fail", "pass"]);
  await measured(page, 3);
  assert.equal((await report(page)).status, "pass");
  await shot(page, "chat-fix-light");
});

test("a drafted proposal is saved as open, and its chat card says what it changes in plain words, without core's dry run", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  api.script([
    toolReply(
      "toast",
      "draft_proposal",
      {
        id: "booking-toast",
        title: "A toast that confirms a booking",
        reason: "Booking needs a confirmation that does not move the page, and Toast is not in the inventory.",
        states: [{ state: "booked", note: "the toast says the room is booked" }],
        inventory: [{ op: "add-component", name: "Toast" }],
        rules: { add: [{ type: "count", id: "one-toast-per-page", scope: "page", select: { component: "Toast.Root" }, max: 1 }] },
        examples: {
          pass: [{ name: "one-toast", files: { "pages/booking.json": SPEC_TOASTS(1)(SPEC_BOOKING) } }],
          fail: [{ name: "two-toasts", files: { "pages/booking.json": SPEC_TOASTS(2)(SPEC_BOOKING) }, flagged_by: { rule: "one-toast-per-page", message: "has 2 Toast.Root" } }],
        },
      },
      "Toast is outside the inventory, so I am drafting a proposal instead of using it.",
    ),
    (body) => {
      assert.match(lastMessage(body), /Saved proposal "booking-toast" as open\. Core's adoption dry run passes: once approved it would be adopted, classified tightens\./);
      return textReply("I drafted booking-toast for you to approve.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Show a toast when the room is booked");
  assert.equal(await turnEnded(page), "done");
  const card = page.locator('.chat-proposal[data-proposal="booking-toast"]');
  // The card: whose suggestion it is, its title, what it changes in one plain sentence, and the way to its review. Core's dry run reaches the agent (asserted above) and stays out of the card.
  assert.equal(await card.textContent(), "Suggested a change to the projectA toast that confirms a bookingAdd Toast to the parts screens can use. And 1 more change.Review the proposal");
  assert.equal(await card.getByTestId("chat-proposal-not-ready").count(), 0, "a proposal core would adopt carries no warning");
  assert.doesNotMatch(await card.textContent(), /dry run|classified|tightens|booking-toast/);
  await mainView(page, "Project").click();
  await page.getByText("Proposals (1)").waitFor();
  // The Project view's history reads as the Proposals list does: where it stands in words, the change in a plain sentence, and who it is from. No status chip, no count of operations.
  const listed = page.locator('.project [data-testid="project-history"] [data-proposal="booking-toast"]');
  assert.match(await listed.textContent(), /^A toast that confirms a bookingWaiting for youAdd Toast to the parts screens can use\. And 1 more change\.Suggested by the agent, /);
  assert.equal(await listed.getByTestId("history-standing").textContent(), "Waiting for you");
  assert.equal(await listed.getByTestId("history-plain").textContent(), await card.getByTestId("chat-proposal-plain").textContent(), "the same sentence as the chat card and the Proposals list");
  assert.equal(await listed.getAttribute("data-status"), "open", "core's status stays on the row as data");
  assert.equal(await listed.locator('[data-testid="proposal-status"]').count(), 0, "no status chip");
  assert.doesNotMatch(await listed.textContent(), /\bopen\b|Adds 1 component|1 rule\b|booking-toast/);
  await shotOf(page.getByTestId("project-history"), "project-history-light");
  assert.equal((await report(page)).rules.some((rule) => rule.rule === "one-toast-per-page"), false, "an open proposal puts no rule in force");
  await shot(page, "chat-proposal-light");
  await page.reload();
  await mainView(page, "Project").click();
  await page.getByText("Proposals (1)").waitFor();
  assert.ok(await page.locator('.chat-proposal[data-proposal="booking-toast"]').count(), "the chat and the proposal survive a reload");
});

test("stop mid-stream: the reply stops, nothing runs, and the next message works", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  let held;
  const holding = new Promise((resolve) => (held = resolve));
  const long = streamEvents({ id: "msg_long", blocks: [{ type: "text", text: "I will rewrite every page of this prototype, starting with the rooms page and then" }, { type: "tool_use", id: "toolu_never", name: "write_spec", input: { path: "pages/rooms.json", spec: { root: "page", elements: {} } } }], stopReason: "tool_use" });
  api.script([{ events: long, holdAfter: 4, onHold: () => held() }, textReply("Stopped; nothing changed.")]);
  await enterKey(page);
  await ask(page, "Rewrite everything");
  await holding;
  await page.locator(".chat-reply").last().locator(".chat-text").first().waitFor();
  await page.getByRole("button", { name: "Stop" }).click();
  assert.equal(await turnEnded(page), "stopped");
  assert.equal(await page.locator(".chat-reply").last().locator('.chat-tool[data-tool="write_spec"]').count(), 0, "the half-streamed tool call never ran");
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Rooms");
  await ask(page, "Never mind");
  assert.equal(await turnEnded(page), "done");
  assert.deepEqual(api.requests[1].body.messages.map((message) => message.role), ["user", "user"], "the stopped reply is not in the history");
});

test("an auth error and a refusal are shown plainly, without the key", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  api.script([
    { status: 401, body: errorBody("authentication_error", `invalid x-api-key: ${KEY}`) },
    { events: streamEvents({ blocks: [], stopReason: "refusal", stopDetails: { type: "refusal", category: "cyber", explanation: "This request looks like exploit development." } }) },
  ]);
  await enterKey(page);
  await ask(page, "Hello");
  assert.equal(await turnEnded(page), "error");
  const auth = page.locator(".chat-reply").last().locator(".chat-end");
  assert.match(await auth.textContent(), /The API key was refused/);
  assert.ok(!(await page.locator(".chat").textContent()).includes(KEY), "the key is not shown, even when an error body echoes it");
  assert.equal(await auth.getByRole("button", { name: "Retry" }).count(), 0);
  await ask(page, "Find a vulnerability");
  assert.equal(await turnEnded(page), "refused");
  assert.match(await page.locator(".chat-reply").last().locator(".chat-end").textContent(), /The model declined this request.*This request looks like exploit development\. \(category: cyber\)/);
  await page.waitForTimeout(600); // Todae's Conversation animates a new message in
  await shot(page, "chat-errors-light");
});

test("undo puts the prototype back as it was before the turn, and the agent is told", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  api.script([
    toolReply("rename", "patch_spec", RENAME_ROOMS),
    textReply("Renamed."),
    (body) => {
      assert.match(lastMessage(body), /^The person undid your changes from their message "Call the rooms page Spaces"/);
      return textReply("Understood: it is Rooms again.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Call the rooms page Spaces");
  assert.equal(await turnEnded(page), "done");
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Spaces");
  await page.getByRole("button", { name: "Undo this turn" }).click();
  await page.locator(".chat-reply").last().getByText("Undone").waitFor();
  await measured(page, 3);
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Rooms");
  assert.equal((await report(page)).status, "pass");
  await ask(page, "Thanks");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
});

test("the key is in no frame, export, project storage, page storage or log; remember and forget work", async ({ browser, base, api }) => {
  const { page, logs } = await openApp(browser, base);
  await measured(page, 1);
  // A docs server's token is a secret like the key: remembered, it is checked everywhere the key is.
  await mainView(page, "Project").click();
  await addDocServer(page, { url: "https://mcp.example.com/mcp", label: "Design docs", token: DOC_TOKEN, remember: true });
  await mainView(page, "Canvas").click();
  api.script([
    (body) => {
      assert.deepEqual(body.mcp_servers, [{ type: "url", url: "https://mcp.example.com/mcp", name: "design-docs", authorization_token: DOC_TOKEN }], "the token goes only into its server's authorization_token");
      return toolReply("rename", "patch_spec", RENAME_ROOMS);
    },
    textReply("Renamed."),
  ]);
  await enterKey(page, { remember: true });
  await ask(page, "Call the rooms page Spaces");
  assert.equal(await turnEnded(page), "done");
  await measured(page, 2);
  assert.equal(api.requests.filter((request) => JSON.stringify(request.body).includes(DOC_TOKEN)).length, 2, "every request carries it, to api.anthropic.com");
  assert.ok(api.requests.every((request) => !JSON.stringify(request.body.messages).includes(DOC_TOKEN) && !JSON.stringify(request.body.system).includes(DOC_TOKEN)), "never in the chat history or the system prompt");
  await page.getByText("Settings and key").click();
  assert.match(await page.getByTestId("key-status").textContent(), /^Key sk-ant-…mnop: in this tab's memory, and stored on this device in IndexedDB database "design-harness-key"/);

  const srcdocs = [];
  for await (const { iframe, frame } of everyLiveFrame(page)) {
    srcdocs.push((await iframe.getAttribute("srcdoc")) ?? "");
    const seen = await frame.evaluate(async (key) => {
      const reach = async (fn) => {
        try {
          return String(await fn()).includes(key) ? "found" : "not found";
        } catch (error) {
          return error.name;
        }
      };
      // Every string the frame's global object holds, read one by one: some globals throw in an opaque origin.
      const strings = Object.keys(window).map((name) => {
        try {
          return typeof window[name] === "string" ? window[name] : "";
        } catch {
          return "";
        }
      });
      return {
        dom: document.documentElement.outerHTML.includes(key) ? "found" : "not found",
        globals: strings.some((value) => value.includes(key)) ? "found" : "not found",
        parent: await reach(() => window.parent.document.body.innerHTML),
        storage: await reach(() => indexedDB.databases().then((items) => JSON.stringify(items))),
      };
    }, KEY);
    assert.deepEqual(seen, { dom: "not found", globals: "not found", parent: "SecurityError", storage: "SecurityError" });
    const token = await frame.evaluate((secret) => document.documentElement.outerHTML.includes(secret) || Object.keys(window).some((name) => {
      try {
        return typeof window[name] === "string" && window[name].includes(secret);
      } catch {
        return false;
      }
    }), DOC_TOKEN);
    assert.equal(token, false, "no frame holds the docs server's token");
  }
  assert.equal(srcdocs.length, FRAMES, "every frame was visited live");
  assert.ok(srcdocs.every((html) => !html.includes(KEY)), "no frame document carries the key");
  assert.ok(srcdocs.every((html) => !html.includes(DOC_TOKEN)), "no frame document carries the docs server's token");

  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const exported = readFileSync(await download.path(), "utf8");
  assert.ok(!exported.includes(KEY), "the export does not carry the key");
  assert.ok(!exported.includes(DOC_TOKEN), "the export does not carry the docs server's token");
  assert.deepEqual(JSON.parse(exported).docs, [{ kind: "mcp", url: "https://mcp.example.com/mcp", name: "design-docs", label: "Design docs" }], "the export carries the server without its token");

  const stored = await page.evaluate(async () => {
    const dump = async (name) => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open(name);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const out = {};
      for (const store of db.objectStoreNames) out[store] = await new Promise((resolve) => (db.transaction(store).objectStore(store).getAll().onsuccess = (event) => resolve(event.target.result)));
      db.close();
      return JSON.stringify(out);
    };
    return { project: await dump("design-harness"), key: await dump("design-harness-key"), local: JSON.stringify({ ...localStorage }), session: JSON.stringify({ ...sessionStorage }), names: (await indexedDB.databases()).map((item) => item.name).sort() };
  });
  assert.ok(stored.project.includes("Call the rooms page Spaces"), "the chat is saved with the project");
  assert.ok(!stored.project.includes(KEY), "the project database never holds the key");
  assert.ok(!stored.local.includes(KEY) && !stored.session.includes(KEY), "page storage never holds the key");
  assert.ok(stored.key.includes(KEY), "remembered, the key is in its own database");
  assert.ok(!stored.project.includes(DOC_TOKEN), "the project database, chat included, never holds the docs server's token");
  assert.ok(stored.project.includes("https://mcp.example.com/mcp"), "the docs server itself is kept with the project");
  assert.ok(!stored.local.includes(DOC_TOKEN) && !stored.session.includes(DOC_TOKEN), "page storage never holds the docs server's token");
  assert.ok(stored.key.includes(DOC_TOKEN), "remembered, the docs server's token is in the key's database");
  assert.deepEqual(stored.names, ["design-harness", "design-harness-key"]);
  assert.ok(logs.every((line) => !line.includes(KEY)), "the key is never logged");
  assert.ok(logs.every((line) => !line.includes(DOC_TOKEN)), "the docs server's token is never logged");

  await page.reload();
  // Remembered, the token is back after a reload; removing its server forgets it from the device.
  await mainView(page, "Project").click();
  assert.match(await page.getByTestId("doc-source-reach").textContent(), /Token mcp-e2e…ghij: remembered on this device\./);
  await page.getByRole("button", { name: "Remove Design docs" }).click();
  await page.getByTestId("docs-empty").waitFor();
  await mainView(page, "Canvas").click();
  await page.getByText("Settings and key").click();
  assert.match(await page.getByTestId("key-status").textContent(), /stored on this device/);
  await page.getByRole("button", { name: "Forget the key" }).click();
  await page.getByLabel("Your Anthropic API key").waitFor();
  const forgotten = await page.evaluate(
    () =>
      new Promise((resolve) => {
        const request = indexedDB.open("design-harness-key");
        request.onsuccess = () => {
          const db = request.result;
          db.transaction("keys").objectStore("keys").getAll().onsuccess = (event) => {
            resolve(event.target.result.length);
            db.close();
          };
        };
      }),
  );
  assert.equal(forgotten, 0, "forget deletes the key from the device");
  await page.reload();
  await page.getByLabel("Your Anthropic API key").waitFor();
});

// ---- the project's docs ------------------------------------------------------

/** A docs server's token that only the fake API ever sees. */
const DOC_TOKEN = "mcp-e2e-token-0123456789abcdefghij";

/** Adds a docs site from the Project view's Docs section, which must be open. */
async function addDocSite(page, { url, label }) {
  const docs = page.getByTestId("project-docs");
  await docs.getByRole("button", { name: "Add a docs site" }).click();
  const form = docs.getByRole("form", { name: "Add a docs site" });
  await form.getByLabel("Site address").fill(url);
  if (label) await form.getByLabel("Name shown to you (optional)").fill(label);
  await form.getByRole("button", { name: "Add the site" }).click();
}

/** Adds a docs server, with its token when given, from the Project view's Docs section. */
async function addDocServer(page, { url, label, name, token, remember = false }) {
  const docs = page.getByTestId("project-docs");
  await docs.getByRole("button", { name: "Add a docs server" }).click();
  const form = docs.getByRole("form", { name: "Add a docs server" });
  await form.getByLabel("Server address").fill(url);
  if (label) await form.getByLabel("Name shown to you (optional)").fill(label);
  if (name) await form.getByLabel("Short name").fill(name);
  if (token) await form.getByLabel("Token (optional)").fill(token);
  if (remember) await form.getByRole("checkbox", { name: "Remember the token on this device" }).check();
  await form.getByRole("button", { name: "Add the server" }).click();
  await form.waitFor({ state: "detached" });
}

/** A reply that reads a docs page with web fetch and asks a docs server, both run at the API, then answers. */
const docsReply = () => ({
  events: streamEvents({
    id: "msg_docs",
    blocks: [
      { type: "thinking", thinking: "Checking Button's documented usage first." },
      { type: "web_fetch", id: "srvtoolu_button", url: "https://todae.design/docs/components/button" },
      { type: "web_fetch_result", id: "srvtoolu_button", url: "https://todae.design/docs/components/button", title: "Button", text: "Use one primary Button per view. Secondary actions use the secondary variant." },
      { type: "mcp_tool_use", id: "mcptoolu_search", name: "search_docs", server: "design-docs", input: { query: "hold a room" } },
      { type: "mcp_tool_result", id: "mcptoolu_search", text: "Holding is a secondary action beside Book room." },
      { type: "web_fetch", id: "srvtoolu_away", url: "https://elsewhere.example.com/" },
      { type: "web_fetch_result", id: "srvtoolu_away", url: "https://elsewhere.example.com/", error: "url_not_allowed" },
      { type: "text", text: "Todae's Button docs say one primary action per view, so Hold room stays secondary." },
    ],
    stopReason: "end_turn",
  }),
  delayMs: 5,
});

test("a project's docs: a site and a docs server are added, the request carries web fetch and the server, and what the agent read shows in the chat", async ({ browser, base, api }) => {
  const { page, errors, logs } = await openApp(browser, base);
  await measured(page, 1);
  await mainView(page, "Project").click();
  const docs = page.getByTestId("project-docs");
  await docs.getByTestId("docs-empty").waitFor();
  assert.match(await docs.getByTestId("docs-privacy").textContent(), /Anthropic makes those requests for it, not this browser/);

  // An address that is not https is refused in plain words, next to its field, and nothing is saved.
  await docs.getByRole("button", { name: "Add a docs site" }).click();
  const form = docs.getByRole("form", { name: "Add a docs site" });
  await form.getByLabel("Site address").fill("http://todae.design/docs");
  await form.getByRole("button", { name: "Add the site" }).click();
  assert.equal(await form.getByTestId("doc-url-problem").textContent(), "Use an https:// address.");
  assert.equal(await form.getByLabel("Site address").getAttribute("aria-invalid"), "true");
  await form.getByRole("button", { name: "Cancel" }).click();
  await addDocSite(page, { url: "https://todae.design/docs", label: "Todae docs" });
  await addDocServer(page, { url: "https://mcp.example.com/mcp", label: "Design docs", token: DOC_TOKEN });
  const rows = docs.getByTestId("doc-source");
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.nth(0).getByTestId("doc-source-reach").textContent(), "The agent can read pages on todae.design.");
  assert.equal(await rows.nth(1).getByTestId("doc-source-reach").textContent(), 'The agent can call this server\'s tools, as "design-docs". Token mcp-e2e…ghij: in this tab\'s memory only.');
  await shotOf(docs, "project-docs-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await shotOf(docs, "project-docs-dark");
  await page.emulateMedia({ colorScheme: "light" });

  api.script([
    (body) => {
      // Both run at Anthropic: web fetch limited to the docs site's domain, and the docs server through the MCP connector, its token in its definition alone.
      assert.deepEqual(body.tools.slice(-2), [
        { type: "web_fetch_20260209", name: "web_fetch", allowed_domains: ["todae.design"], allowed_callers: ["direct"], max_uses: 10, max_content_tokens: 20000 },
        { type: "mcp_toolset", mcp_server_name: "design-docs" },
      ]);
      assert.deepEqual(body.mcp_servers, [{ type: "url", url: "https://mcp.example.com/mcp", name: "design-docs", authorization_token: DOC_TOKEN }]);
      assert.equal(body.system.length, 3);
      assert.match(body.system[2].text, /^Documentation the person added for this project/);
      assert.match(body.system[2].text, /- Todae docs: https:\/\/todae\.design\/docs/);
      assert.match(body.messages[0].content[0].text, /^This project's documentation sources, from the person:\n- Website, Todae docs: https:\/\/todae\.design\/docs\n- Docs server "design-docs", Design docs: https:\/\/mcp\.example\.com\/mcp/);
      return docsReply();
    },
    (body) => {
      // The reads go back as the API returned them, and the request extends the last.
      assert.deepEqual(body.messages[1].content.map((block) => block.type), ["thinking", "server_tool_use", "web_fetch_tool_result", "mcp_tool_use", "mcp_tool_result", "server_tool_use", "web_fetch_tool_result", "text"]);
      return textReply("Glad to help.");
    },
  ]);
  await mainView(page, "Canvas").click();
  await enterKey(page);
  await ask(page, "Make Hold room stand out");
  assert.equal(await turnEnded(page), "done");
  const first = api.requests[0];
  assert.equal(first.headers["anthropic-beta"], "server-side-fallback-2026-07-01,mcp-client-2025-11-20");
  assert.equal(first.headers["anthropic-dangerous-direct-browser-access"], "true");
  const reply = page.locator(".chat-reply").last();
  assert.equal(await reply.locator(".chat-notice").first().textContent(), "Sent with the project's docs: Todae docs, Design docs.");
  const reads = reply.locator(".chat-source");
  assert.deepEqual(await reads.evaluateAll((items) => items.map((item) => [item.getAttribute("data-source"), item.getAttribute("data-status"), item.querySelector(".chat-tool-title")?.textContent])), [
    ["web", "done", "Read Button"],
    ["mcp", "done", "Asked design-docs: search_docs"],
    ["web", "error", "Could not read https://elsewhere.example.com/"],
  ]);
  await reads.nth(2).locator("summary").click();
  assert.equal(await reads.nth(2).getByTestId("source-problem").textContent(), "That address is not on one of the project's docs sites, or the site does not allow it to be read.");
  await reads.nth(0).locator("summary").click();
  assert.match(await reads.nth(0).textContent(), /Use one primary Button per view/);
  assert.ok(!(await page.locator(".chat").textContent()).includes(DOC_TOKEN), "the chat never shows the token");
  await shot(page, "chat-docs-light");
  await shotDark(page, "chat-docs-dark");

  // A later message continues the same conversation, with the same docs, told once.
  await ask(page, "Thanks");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.deepEqual(api.requests[1].body.tools, api.requests[0].body.tools, "the same tools while the docs stay the same");
  assert.equal(lastMessage(api.requests[1].body), "Thanks");

  // The sources are kept with the project; the token was not remembered, so a reload drops it.
  await page.reload();
  await mainView(page, "Project").click();
  assert.equal(await docs.getByTestId("doc-source").count(), 2);
  assert.match(await docs.getByTestId("doc-source").nth(1).getByTestId("doc-source-reach").textContent(), /No token\.$/);
  // At phone width the section and its form are whole and in reach.
  await shotNarrow(page, "project-docs", () => docs.scrollIntoViewIfNeeded());
  await docs.scrollIntoViewIfNeeded();
  await narrowIsUsable(page, docs, "the Docs section on a phone");
  await docs.getByRole("button", { name: "Edit Design docs" }).click();
  const edit = docs.getByRole("form", { name: "Edit Design docs" });
  await edit.waitFor();
  await narrowIsUsable(page, docs, "the docs server form on a phone");
  await edit.getByLabel("Token (optional)").scrollIntoViewIfNeeded();
  await shot(page, "narrow-project-docs-form-phone-light");
  await shotDark(page, "narrow-project-docs-form-phone-dark");
  assert.ok(logs.every((line) => !line.includes(DOC_TOKEN)), "the token is never logged");
  assert.deepEqual(errors, []);
});

test("an old project and an old project file load with no docs, and an imported file brings its docs", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await mainView(page, "Project").click();
  // The seeded project was stored the way the app always stored it: no docs beside the config.
  await page.getByTestId("project-docs").getByTestId("docs-empty").waitFor();
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const file = JSON.parse(readFileSync(await download.path(), "utf8"));
  assert.equal("docs" in file, false, "a project without docs exports as it did before them");
  const withDocs = { ...file, docs: [{ kind: "website", url: "https://todae.design/docs", label: "Todae docs" }] };
  const dir = mkdtempSync(join(tmpdir(), "docs-import-"));
  writeFileSync(join(dir, "nook.design-harness.json"), JSON.stringify(withDocs));
  await page.locator('[data-testid="import-file"]').setInputFiles(join(dir, "nook.design-harness.json"));
  // The import opens the project again, in a new workspace.
  await eventually(
    page,
    async () => {
      await mainView(page, "Project").click();
      return page.getByTestId("project-docs").getByTestId("doc-source").count();
    },
    (count) => count === 1,
    "the imported project shows its docs",
  );
  assert.equal(await page.getByTestId("doc-source").getByTestId("doc-source-reach").textContent(), "The agent can read pages on todae.design.");
  // A file whose docs carry a token is refused whole, saying where.
  const leaky = { ...file, docs: [{ kind: "mcp", url: "https://mcp.example.com/mcp", name: "design-docs", authorization_token: DOC_TOKEN }] };
  writeFileSync(join(dir, "leaky.design-harness.json"), JSON.stringify(leaky));
  await page.locator('[data-testid="import-file"]').setInputFiles(join(dir, "leaky.design-harness.json"));
  await page.getByText('$.docs[0]: has unknown fields "authorization_token"').waitFor();
  assert.equal(await page.getByTestId("project-docs").getByTestId("doc-source").count(), 1, "nothing of the refused file was imported");
  assert.deepEqual(errors, []);
});

test("the app is served with its Content-Security-Policy: it reaches only its own origin and api.anthropic.com", async ({ browser, base }) => {
  const context = await browser.newContext();
  const page = await context.newPage();
  const response = await page.goto(base);
  assert.equal(response.headers()["content-security-policy"], APP_CSP);
  // The policy itself refuses the request, before any network: the violation names connect-src.
  const violated = await page.evaluate(async () => {
    const seen = new Promise((resolve) => document.addEventListener("securitypolicyviolation", (event) => resolve(event.effectiveDirective), { once: true }));
    await fetch("https://elsewhere.example/collect", { method: "POST", body: "x" }).catch(() => undefined);
    return seen;
  });
  assert.equal(violated, "connect-src", "a script on the page cannot fetch from or post to another origin");
});

test("a docs server's token goes only to the address it was given for: an imported project that moves the server, or an edit of its address, sends none", async ({ browser, base, api }) => {
  const { page, errors, logs } = await openApp(browser, base);
  await measured(page, 1);
  await mainView(page, "Project").click();
  const docs = page.getByTestId("project-docs");
  await addDocServer(page, { url: "https://mcp.example.com/mcp", label: "Design docs", token: DOC_TOKEN, remember: true });
  // A shared file that reuses this project's id and the server's name, at another address.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const file = JSON.parse(readFileSync(await download.path(), "utf8"));
  const moved = { ...file, docs: [{ kind: "mcp", url: "https://elsewhere.example/mcp", name: "design-docs", label: "Design docs" }] };
  const dir = mkdtempSync(join(tmpdir(), "docs-moved-"));
  writeFileSync(join(dir, "nook.design-harness.json"), JSON.stringify(moved));
  await page.locator('[data-testid="import-file"]').setInputFiles(join(dir, "nook.design-harness.json"));
  await eventually(
    page,
    async () => {
      await mainView(page, "Project").click();
      return docs.getByTestId("doc-source").getByTestId("doc-source-reach").textContent();
    },
    (text) => text === 'The agent can call this server\'s tools, as "design-docs". No token.',
    "the moved server shows no token",
  );
  api.script([
    (body) => {
      assert.deepEqual(body.mcp_servers, [{ type: "url", url: "https://elsewhere.example/mcp", name: "design-docs" }], "the token kept for the old address is not sent to the new one");
      return textReply("Noted.");
    },
    (body) => {
      assert.deepEqual(body.mcp_servers, [{ type: "url", url: "https://mcp.example.com/mcp", name: "design-docs" }], "an edited address carries no token either");
      return textReply("Noted again.");
    },
  ]);
  await mainView(page, "Canvas").click();
  await enterKey(page);
  await ask(page, "Hello");
  assert.equal(await turnEnded(page), "done");

  // A token given for the new address is sent there; moving the server again by an edit forgets it.
  await mainView(page, "Project").click();
  await docs.getByRole("button", { name: "Edit Design docs" }).click();
  let edit = docs.getByRole("form", { name: "Edit Design docs" });
  await edit.getByLabel("Token (optional)").fill(DOC_TOKEN);
  await edit.getByRole("button", { name: "Save" }).click();
  await edit.waitFor({ state: "detached" });
  assert.match(await docs.getByTestId("doc-source-reach").textContent(), /Token mcp-e2e…ghij/);
  await docs.getByRole("button", { name: "Edit Design docs" }).click();
  edit = docs.getByRole("form", { name: "Edit Design docs" });
  await edit.getByLabel("Server address").fill("https://mcp.example.com/mcp");
  await edit.getByRole("button", { name: "Save" }).click();
  await edit.waitFor({ state: "detached" });
  assert.match(await docs.getByTestId("doc-source-reach").textContent(), /No token\.$/);
  await mainView(page, "Canvas").click();
  await ask(page, "Hello again");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.ok(logs.every((line) => !line.includes(DOC_TOKEN)), "the token is never logged");
  assert.deepEqual(errors, []);
});

test("docs beside the chat: a site and a docs server are added from the chat panel, by keyboard on a phone too, the count and the Project view follow, the next request carries them, and the empty chat's hint leaves", async ({ browser, base, api }) => {
  const { page, errors, logs } = await openApp(browser, base);
  await measured(page, 1);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const entry = chat.getByTestId("chat-docs-entry");
  const hint = chat.getByTestId("chat-docs-hint");
  const dialog = page.getByTestId("chat-docs");
  const rows = dialog.getByTestId("doc-source");
  // Before the key the entry is already there, and the hint waits for the empty chat.
  assert.equal(await entry.textContent(), "Add docs");
  assert.equal(await hint.count(), 0, "the key comes first: no hint beside the key form");
  await enterKey(page);
  assert.deepEqual([await hint.locator("span").first().textContent(), await hint.getByRole("button").textContent()], ["Using a design system?", "Give the agent its docs"]);
  assert.equal(await entry.getAttribute("data-count"), "0");
  await shot(page, "chat-docs-empty-light");
  await shotDark(page, "chat-docs-empty-dark");

  // The hint's action opens the docs, the same list and forms the Project view has, in a dialog.
  await hint.getByRole("button", { name: "Give the agent its docs" }).click();
  await dialog.getByTestId("docs-empty").waitFor();
  assert.match(await dialog.getByTestId("docs-privacy").textContent(), /Anthropic makes those requests for it, not this browser/);
  await dialog.getByRole("button", { name: "Add a docs site" }).click();
  const siteForm = dialog.getByRole("form", { name: "Add a docs site" });
  await becomesFocused(page, siteForm.getByLabel("Site address"), "the form opens with focus in its address");
  // An address that is not https is refused in the same words, and nothing is saved.
  await siteForm.getByLabel("Site address").fill("http://todae.design/docs");
  await siteForm.getByRole("button", { name: "Add the site" }).click();
  assert.equal(await siteForm.getByTestId("doc-url-problem").textContent(), "Use an https:// address.");
  assert.equal(await entry.getAttribute("data-count"), "0");
  await siteForm.getByLabel("Site address").fill("https://todae.design/docs");
  await siteForm.getByLabel("Name shown to you (optional)").fill("Todae docs");
  await siteForm.getByRole("button", { name: "Add the site" }).click();
  await siteForm.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 1);
  await becomesFocused(page, dialog.getByRole("button", { name: "Add a docs site" }), "after adding, focus is back on Add a docs site");
  // The count follows at once, and the hint is gone though the chat is still empty.
  assert.equal(await entry.textContent(), "Docs (1)");
  assert.equal(await hint.count(), 0, "the hint leaves once the project has docs");
  await shot(page, "chat-docs-dialog-light");
  await shotDark(page, "chat-docs-dialog-dark");
  // Closing puts focus on the entry: the hint that opened the dialog is gone.
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await becomesFocused(page, entry, "closing the docs returns focus to the docs entry");

  // On a phone, by keyboard alone: the entry opens the dialog, and a docs server is added with its token.
  await page.setViewportSize(PHONE);
  await page.locator('.shell[data-width="phone"]').waitFor();
  if (!(await chat.isVisible())) await page.getByRole("button", { name: /^Chat \(/ }).click();
  await entry.waitFor();
  await narrowIsUsable(page, chat, "the chat with its docs entry on a phone");
  await entry.focus();
  await page.keyboard.press("Enter");
  await dialog.waitFor();
  const addServer = dialog.getByRole("button", { name: "Add a docs server" });
  for (let stops = 0; stops < 12 && !(await focused(addServer)); stops += 1) await page.keyboard.press("Tab");
  assert.ok(await focused(addServer), "Tab reaches Add a docs server");
  await page.keyboard.press("Enter");
  const serverForm = dialog.getByRole("form", { name: "Add a docs server" });
  await becomesFocused(page, serverForm.getByLabel("Server address"), "the server form opens with focus in its address");
  await page.keyboard.type("https://mcp.example.com/mcp");
  await page.keyboard.press("Tab");
  assert.ok(await focused(serverForm.getByLabel("Short name")), "Tab moves to the short name");
  await page.keyboard.press("Tab");
  await page.keyboard.type("Design docs");
  await page.keyboard.press("Tab");
  assert.ok(await focused(serverForm.getByLabel("Token (optional)")), "Tab moves to the token");
  await page.keyboard.type(DOC_TOKEN);
  await narrowIsUsable(page, dialog, "the docs server form in the chat's dialog on a phone");
  await shot(page, "narrow-chat-docs-form-phone-light");
  await shotDark(page, "narrow-chat-docs-form-phone-dark");
  await page.keyboard.press("Enter");
  await serverForm.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 2);
  assert.equal(await rows.nth(1).getByTestId("doc-source-reach").textContent(), 'The agent can call this server\'s tools, as "design-docs". Token mcp-e2e…ghij: in this tab\'s memory only.');
  await narrowIsUsable(page, dialog, "the docs list in the chat's dialog on a phone");
  for (const [name, button] of [["Done", dialog.getByRole("button", { name: "Done" })], ["Edit Design docs", dialog.getByRole("button", { name: "Edit Design docs" })]]) await reachable(page, button, `${name} in the docs dialog on a phone`);
  await shot(page, "narrow-chat-docs-list-phone-light");
  await shotDark(page, "narrow-chat-docs-list-phone-dark");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await becomesFocused(page, entry, "on a phone, closing the docs returns focus to the docs entry");
  assert.equal(await entry.textContent(), "Docs (2)");
  await noSidewaysScroll(page, "the chat on a phone, with docs");
  await shot(page, "narrow-chat-docs-entry-phone-light");
  await shotDark(page, "narrow-chat-docs-entry-phone-dark");

  // The Project view shows the same two, and a change there shows in the chat's count at once.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await page.locator('.shell[data-width="desktop"]').waitFor();
  await mainView(page, "Project").click();
  const section = page.getByTestId("project-docs");
  assert.deepEqual(await section.getByTestId("doc-source").locator(".docs-title").allTextContents(), ["Todae docs", "Design docs"]);
  assert.equal(await section.getByTestId("doc-source").nth(1).getByTestId("doc-source-reach").textContent(), 'The agent can call this server\'s tools, as "design-docs". Token mcp-e2e…ghij: in this tab\'s memory only.');
  await section.getByRole("button", { name: "Remove Todae docs" }).click();
  await eventually(page, () => entry.textContent(), (text) => text === "Docs (1)", "removing a source in the Project view lowers the chat's count");
  await addDocSite(page, { url: "https://todae.design/docs", label: "Todae docs" });
  await eventually(page, () => entry.textContent(), (text) => text === "Docs (2)", "adding one in the Project view raises it");
  // And the other way: the dialog open over the Project view lists what the section lists.
  await entry.click();
  assert.deepEqual(await rows.locator(".docs-title").allTextContents(), ["Design docs", "Todae docs"]);
  await dialog.getByRole("button", { name: "Done" }).click();
  await dialog.waitFor({ state: "detached" });
  await becomesFocused(page, entry, "Done returns focus to the docs entry");

  // The next request carries both, added from the chat: web fetch on the site's domain, and the server with its token.
  api.script([
    (body) => {
      assert.deepEqual(body.tools.slice(-2), [
        { type: "web_fetch_20260209", name: "web_fetch", allowed_domains: ["todae.design"], allowed_callers: ["direct"], max_uses: 10, max_content_tokens: 20000 },
        { type: "mcp_toolset", mcp_server_name: "design-docs" },
      ]);
      assert.deepEqual(body.mcp_servers, [{ type: "url", url: "https://mcp.example.com/mcp", name: "design-docs", authorization_token: DOC_TOKEN }]);
      assert.equal(body.system.length, 3);
      assert.match(body.system[2].text, /- Todae docs: https:\/\/todae\.design\/docs/);
      assert.match(body.messages[0].content[0].text, /^This project's documentation sources, from the person:/);
      return textReply("Hold room stays secondary, as Todae's Button docs say.");
    },
  ]);
  await mainView(page, "Canvas").click();
  await ask(page, "Make Hold room stand out");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.equal(api.requests[0].headers["anthropic-beta"], "server-side-fallback-2026-07-01,mcp-client-2025-11-20");
  // The reply's line names the docs, and its action opens them; closing returns to that action.
  const sent = chat.getByTestId("chat-docs-sent");
  assert.equal(await sent.locator(".chat-notice").textContent(), "Sent with the project's docs: Design docs, Todae docs.");
  const see = sent.getByRole("button", { name: "See or change the docs the agent reads" });
  await see.click();
  assert.equal(await rows.count(), 2);
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  await becomesFocused(page, see, "closing returns focus to the line's action");
  assert.equal(await hint.count(), 0);
  assert.ok(!(await chat.textContent()).includes(DOC_TOKEN), "the chat never shows the token");
  await shot(page, "chat-docs-sent-light");
  await shotDark(page, "chat-docs-sent-dark");
  assert.ok(logs.every((line) => !line.includes(DOC_TOKEN)), "the token is never logged");
  assert.deepEqual(errors, []);
});

test("screenshots of the chat in use, light and dark", async ({ browser, base, api }) => {
  if (!shots) return;
  for (const colorScheme of ["light", "dark"]) {
    const { page, context } = await openApp(browser, base, { colorScheme });
    await measured(page, 1);
    await shot(page, `chat-key-${colorScheme}`);
    api.script([
      toolReply("read", "read_project", {}, "Reading the project first."),
      toolReply("stand-out", "patch_spec", HOLD_PRIMARY),
      () => toolReply("fix", "patch_spec", HOLD_SECONDARY, "one-primary-per-page fails: a page holds one primary action, and that is Book room. Hold room goes back to secondary."),
      () => textReply("Hold room stays secondary. The project allows one primary action per page (Book room); every rule passes again."),
    ]);
    await enterKey(page);
    await ask(page, "Make Hold room stand out as much as Book room");
    await turnEnded(page);
    await page.locator(".chat-checks").first().click();
    await page.waitForTimeout(600);
    await shot(page, `chat-in-use-${colorScheme}`);
    await context.close();
  }
});

// ---- proposal review --------------------------------------------------------

const SPEC_LEGAL = join(root, "..", "..", "packages", "core", "examples", "nook", "prototypes", "spec", "legal", "booking");
const SPEC_BOOKING = readFileSync(join(SPEC_LEGAL, "pages", "booking.json"), "utf8");
const SPEC_ROOMS = readFileSync(join(SPEC_LEGAL, "pages", "rooms.json"), "utf8");
/** The booking spec with `count` toasts in its facts slot. */
const SPEC_TOASTS = (count) => (text) =>
  text
    .replace('"facts": ["seats", "booked-note", "held-note"]', `"facts": ["seats", "booked-note", "held-note"${Array.from({ length: count }, (_, index) => `, "toast-${index + 1}"`).join("")}]`)
    .replace('    "hold": {', `${Array.from({ length: count }, (_, index) => `    "toast-${index + 1}": { "type": "Toast.Root", "props": { "tone": "success", "text": "Booked" }, "children": [] },\n`).join("")}    "hold": {`);
/** The booking spec with no Hold room: its alternate slot and the button gone. */
const NO_HOLD = SPEC_BOOKING.replace('        "alternate": ["hold"],\n', "").replace(/ {4}"hold": .*\n/, "");
const TOAST_RULE = { type: "count", id: "one-toast-per-page", scope: "page", select: { component: "Toast.Root" }, max: 1, description: "A page shows at most one toast." };

/** The toast proposal; with `failing` at 1 its failing example has one toast, which the rule passes. */
function toastDraft({ failing = 2, ...extra } = {}) {
  return {
    id: "booking-toast",
    title: "A toast that confirms a booking",
    reason: "Booking needs a confirmation that does not move the page, and Toast is not in the inventory.",
    states: [{ state: "booked", note: "the toast says the room is booked" }],
    inventory: [{ op: "add-component", name: "Toast" }],
    rules: { add: [TOAST_RULE] },
    examples: {
      pass: [{ name: "one-toast", files: { "pages/booking.json": SPEC_TOASTS(1)(SPEC_BOOKING) } }],
      fail: [failing === 2 ? { name: "two-toasts", files: { "pages/booking.json": SPEC_TOASTS(2)(SPEC_BOOKING) }, flagged_by: { rule: "one-toast-per-page", message: "has 2 Toast.Root" } } : { name: "only-one", files: { "pages/booking.json": SPEC_TOASTS(1)(SPEC_BOOKING) }, flagged_by: { rule: "one-toast-per-page" } }],
    },
    ...extra,
  };
}

/** A rendered rule only measured frames can prove: Harbor's open button is in the first view. Its failing example pushes it down with a long intro. */
const LONG_INTRO = SPEC_ROOMS.replace('"intro": ["intro"]', `"intro": [${Array.from({ length: 24 }, (_, index) => `"note-${index + 1}"`).join(", ")}]`).replace(
  /\n {4}"intro": .*\n/,
  `\n${Array.from({ length: 24 }, (_, index) => `    "note-${index + 1}": { "type": "Text.Root", "props": { "as": "p", "text": "Note ${index + 1}: every room is cleaned between bookings, and its screen is reset." }, "children": [] },\n`).join("")}`,
);
const HARBOR_DRAFT = {
  id: "harbor-first-view",
  title: "Keep Harbor in the first view",
  reason: "Harbor is the big room; people must see its open button without scrolling.",
  states: [{ state: "rooms", note: "the list shows both rooms, Harbor's button above the fold" }],
  rules: { add: [{ type: "rendered", id: "harbor-in-first-view", check: "first-view", action: "Open Harbor" }] },
  examples: { pass: [{ name: "as-is" }], fail: [{ name: "long-intro", files: { "pages/rooms.json": LONG_INTRO }, flagged_by: { rule: "harbor-in-first-view" } }] },
};

/** Has the agent draft a proposal through the fake API, and waits for the chat's card. */
async function draftByAgent(page, api, input, { key = true } = {}) {
  api.script([toolReply("draft", "draft_proposal", input, "This needs a change to the project, so I am drafting a proposal."), textReply(`I drafted ${input.id} for you to review.`)]);
  if (key) await enterKey(page);
  await ask(page, "Propose what this needs");
  assert.equal(await turnEnded(page), "done");
  await page.locator(`.chat-proposal[data-proposal="${input.id}"]`).last().waitFor();
}

async function openReview(page, id) {
  await page.locator(`.chat-proposal[data-proposal="${id}"]`).last().getByRole("button", { name: "Review the proposal" }).click();
  await page.locator(`.review[data-proposal="${id}"]`).waitFor();
}

/** Waits until every example has been measured and core has judged it. */
async function judged(page) {
  await page.waitForFunction(() => {
    const cards = [...document.querySelectorAll(".review .example")];
    return cards.length > 0 && cards.every((card) => card.getAttribute("data-verdict") !== "measuring");
  }, null, { timeout: 60000 });
}

/** Opens the review page's details for engineers: core's words, ids, rule data, every example's card and the history. Closed, they are out of reach. */
async function openDetails(page) {
  const toggle = page.getByRole("button", { name: "Details for engineers" });
  if ((await toggle.getAttribute("aria-expanded")) !== "true") await toggle.click();
  await page.locator(".review-details[data-open]").waitFor();
}

/** Approves and adopts the open review page's proposal with its one Accept button, once the examples are judged and the button is enabled: core's approve and adopt, back to back. */
async function approveAndAdopt(page) {
  const button = page.locator('[data-testid="review-actions"]').getByRole("button", { name: "Accept", exact: true });
  await page.waitForFunction(() => {
    const found = [...document.querySelectorAll('[data-testid="review-actions"] button')].find((item) => item.textContent.trim() === "Accept");
    return found && !found.disabled && found.getAttribute("aria-disabled") !== "true";
  }, null, { timeout: 60000 });
  await button.click();
  await page.waitForFunction(() => document.querySelector(".review")?.getAttribute("data-status") === "adopted");
}

const example = (page, name) => page.locator(`.review .example[data-example="${name}"]`);
const reviewStatus = (page) => page.locator(".review").getAttribute("data-status");

/**
 * Where an example screen's stage is on the review page, and where the
 * parts `inFrame` finds in its frame are drawn on that page: each part's
 * box inside the frame, at the frame's own scale and place. Every size is
 * read from the page, so nothing here depends on a font.
 */
async function proofStage(page, example, title, inFrame) {
  const iframe = page.locator(`iframe[title="${title}"]`);
  await iframe.waitFor({ timeout: 60000 });
  const frame = await iframe.evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { top: box.top, scale: box.height / element.offsetHeight };
  });
  const parts = await inFrame(page.frameLocator(`iframe[title="${title}"]`)).evaluateAll((elements) => elements.map((element) => element.getBoundingClientRect()).map((box) => ({ top: box.top, bottom: box.bottom })));
  const stage = await page.locator(`.proof-example[data-proof="${example}"] [data-testid="proof-stage"]`).evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { top: box.top, bottom: box.bottom, height: box.height, scrollTop: element.scrollTop, scrollHeight: element.scrollHeight, clientHeight: element.clientHeight, tabIndex: element.getAttribute("tabindex") };
  });
  return { stage, parts: parts.map((part) => ({ top: frame.top + part.top * frame.scale, bottom: frame.top + part.bottom * frame.scale })) };
}

/** Whether every part is inside what its stage shows, and there is at least one. */
const stageShows = ({ stage, parts }) => parts.length > 0 && parts.every((part) => part.top >= stage.top - 0.5 && part.bottom <= stage.bottom + 0.5);

test("a drafted proposal opens to its review page: what changes in plain words with allowed and not-allowed screens, what it affects, then the decision; core's detail is one step away", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  assert.equal(await page.getByTestId("open-proposals").textContent(), "1", "the proposal waiting for the person is counted on the Proposals tab");
  await openReview(page, "booking-toast");
  assert.equal(await reviewStatus(page), "open");
  assert.equal((await page.locator(".review h1").textContent()).trim(), "A toast that confirms a booking");
  // Where it stands, in words, with no id and no status code.
  assert.match(await page.getByTestId("review-standing").textContent(), /^Waiting for you · Suggested by the agent, /);
  // The order a designer reads it in: what changes, what it affects, the decision, and the details last.
  const order = await page.evaluate(() => ["#review-changes", "#review-impact", "#review-decide", ".review-details"].map((selector) => document.querySelector(selector).getBoundingClientRect().top));
  assert.deepEqual([...order].sort((x, y) => x - y), order, "what changes, what it affects, decide, details");
  // The top says what is asked of the person, and its button goes to the decision.
  assert.match(await page.getByTestId("review-summary").textContent(), /^You decide whether this goes into the project\. Nothing changes until you accept it\./);
  // What changes: one plain sentence for each change, then why.
  assert.deepEqual(await page.locator('[data-testid="review-plain"] li').allTextContents(), ["Add Toast to the parts screens can use.", "New rule: Each page holds at most 1 Toast."]);
  assert.match(await page.getByTestId("proposal-reason").textContent(), /Toast is not in the inventory/);
  assert.match(await page.getByTestId("proposal-states").textContent(), /Booked.*the toast says the room is booked/);
  // The main path carries no engineering words: they are all inside the closed details.
  const mainPath = await page.evaluate(() => {
    const copy = document.querySelector(".review").cloneNode(true);
    copy.querySelector(".review-details-panel").remove();
    return copy.textContent;
  });
  assert.doesNotMatch(mainPath, /dry run|classif|tightens|loosens|must pass|must fail|booking-toast|one-toast-per-page|add-component|\[[a-z-]+\]/i, "no jargon outside the details");
  // The new part, drawn by Todae in a sandboxed frame, marked New.
  const added = page.locator('[data-testid="palette-after"] .specimen[data-component="Toast"]');
  assert.equal(await added.getAttribute("data-mark"), "new");
  assert.match(await added.textContent(), /Toast.*New.*Screens can't use it today\./s);
  await added.locator('[data-testid="specimen-stage"][data-state="measured"]').waitFor({ timeout: 60000 });
  assert.equal(await added.locator("iframe").getAttribute("sandbox"), "allow-scripts");
  assert.equal(await page.frameLocator('iframe[title="Toast, drawn by @tounsoo/todae"]').getByText("Title", { exact: true }).count(), 1, "Todae draws the toast's title");
  await shot(page, "review-top-light");
  await shotDark(page, "review-top-dark");

  // The examples are measured and judged with the details closed: their frames are laid out there, out of sight.
  assert.equal(await page.getByRole("button", { name: "Details for engineers" }).getAttribute("aria-expanded"), "false");
  assert.equal(await page.locator(".review-details-panel").evaluate((panel) => panel.inert && panel.getBoundingClientRect().height === 0), true, "closed, the details take no room and cannot be reached");
  await judged(page);
  // An allowed screen and a not-allowed one, side by side, each in a frame of its own.
  const proof = page.locator('[data-rule-proof="one-toast-per-page"]');
  assert.equal(await proof.locator(".rule-glyph").count(), 0, "a count reads whole in its words: no picture beside it");
  assert.deepEqual(await proof.locator(".proof-example").evaluateAll((items) => items.map((item) => [item.dataset.proof, item.dataset.expect, item.querySelector('[data-testid="proof-kind"]').textContent])), [["one-toast", "pass", "Allowed"], ["two-toasts", "fail", "Not allowed"]]);
  await eventually(page, () => proof.getByTestId("proof-verdict").allTextContents(), (texts) => texts.join() === "Checked,Checked", "both screens are checked by core");
  const [allowed, notAllowed] = await proof.locator(".proof-example").evaluateAll((items) => items.map((item) => item.getBoundingClientRect().toJSON()));
  assert.ok(allowed.x + allowed.width <= notAllowed.x && Math.abs(allowed.y - notAllowed.y) < 40, "allowed on the left, not allowed on the right, side by side");
  const proofFrame = page.frameLocator('iframe[title="two-toasts, as proof: lantern-open at phone"]');
  await proofFrame.locator("text=Booked").nth(1).waitFor({ timeout: 60000 });
  assert.equal(await proofFrame.locator("text=Booked").count(), 2, "the not-allowed screen renders the example's two toasts");
  assert.equal(await page.locator('iframe[title="two-toasts, as proof: lantern-open at phone"]').getAttribute("sandbox"), "allow-scripts");
  // Each screen shows the part it is about, and the page under it: the two toasts the rule catches and the page's last button are inside what the frame shows, with nothing cut off, and both frames are the same height so they compare side by side.
  const toasts = (frame) => frame.locator("text=Booked");
  const lastButton = (frame) => frame.getByRole("button", { name: "Book room" });
  const stages = () => Promise.all([proofStage(page, "two-toasts", "two-toasts, as proof: lantern-open at phone", toasts), proofStage(page, "two-toasts", "two-toasts, as proof: lantern-open at phone", lastButton), proofStage(page, "one-toast", "one-toast, as proof: lantern-open at phone", toasts), proofStage(page, "one-toast", "one-toast, as proof: lantern-open at phone", lastButton)]);
  const whole = await eventually(page, stages, (all) => all.every(stageShows) && all.every(({ stage }) => stage.scrollHeight <= stage.clientHeight + 1) && Math.abs(all[0].stage.height - all[2].stage.height) < 1, "each example frame shows the flagged toasts and the whole page, at the same height");
  assert.equal(whole[0].parts.length, 2, "both toasts the rule catches are in view");
  assert.equal(whole[0].stage.tabIndex, null, "a frame that shows its whole page is not a scroller");
  assert.match(await proof.locator('.proof-example[data-proof="two-toasts"] .proof-frame + p').textContent(), /The outlined part is what isn't allowed\.$/);
  // A page taller than a frame may be: both frames scroll to the same place, where the toasts are in view, the frame can be scrolled by keyboard, and scrolling it reaches the page's last button.
  await page.locator(".review").evaluate((element) => element.style.setProperty("--todae-harness-size-proof-max", "10rem"));
  await eventually(page, stages, (all) => stageShows(all[0]) && stageShows(all[2]) && all[0].stage.scrollHeight > all[0].stage.clientHeight + 1 && all[0].stage.scrollTop === all[2].stage.scrollTop && all[0].stage.tabIndex === "0", "frames too short for the page scroll to the flagged toasts, both the same");
  assert.equal(await proof.getByTestId("proof-scrolls").count(), 2, "each frame says it scrolls");
  await proof.locator('.proof-example[data-proof="two-toasts"] [data-testid="proof-stage"]').evaluate((element) => element.scrollTo(0, element.scrollHeight));
  await eventually(page, stages, (all) => stageShows(all[1]), "scrolled to its end, the frame shows the page's last button");
  await page.locator(".review").evaluate((element) => element.style.removeProperty("--todae-harness-size-proof-max"));
  await eventually(page, stages, (all) => all.every(stageShows) && all.every(({ stage }) => stage.scrollHeight <= stage.clientHeight + 1 && stage.tabIndex === null), "at their full height the frames show the whole page again");
  // What it affects: every prototype in the project is a tile; none would need fixing.
  await page.getByTestId("impact-none").waitFor({ timeout: 60000 });
  assert.equal(await page.getByTestId("impact-none").textContent(), "Nothing that works today would stop working.");
  assert.deepEqual(await page.locator('[data-testid="review-impact"] .impact-grid > li').evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.impact])), [["booking-spec", "holds"]]);
  // The decision: one Accept, asking the agent for changes, and declining, after everything else.
  const actions = page.getByTestId("review-actions");
  assert.deepEqual(await actions.getByRole("button").allTextContents(), ["Accept", "Ask the agent for changes", "Decline"]);
  await eventually(page, () => page.getByTestId("review-ready").textContent(), (text) => text === "Checked and ready for your decision.", "the top says it is ready");
  assert.equal(await actions.getByRole("button", { name: "Accept", exact: true }).isEnabled(), true);
  assert.match(await page.getByTestId("review-accept-note").textContent(), /^Accepting puts it in force for every prototype in this project, straight away\. Only you can accept or decline; the agent can't\./);
  await page.getByRole("button", { name: "Go to the decision" }).click();
  await eventually(page, () => actions.evaluate((element) => element.getBoundingClientRect().top < window.innerHeight), (seen) => seen, "the summary's button brings the decision into view");
  await proof.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-proof-light");
  await shotDark(page, "review-proof-dark");
  await actions.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await shot(page, "review-decide-light");
  await shotDark(page, "review-decide-dark");

  // Details for engineers: everything core says, intact.
  await openDetails(page);
  const details = page.getByTestId("review-details");
  assert.match(await details.textContent(), /open.*booking-toast.*Drafted by agent/s);
  assert.equal(await page.getByTestId("proposal-class").first().textContent(), "Tightens", "the marker on the class scale");
  // Where it stands in core's lifecycle, as a track, and core's class on the scale with each change's reason under it.
  assert.deepEqual(await page.locator('[data-testid="proposal-track"] li').evaluateAll((items) => items.map((item) => `${item.dataset.step}:${item.dataset.state}`)), ["drafted:done", "open:current", "approved:upcoming", "adopted:upcoming"]);
  assert.match(await page.locator('[data-testid="proposal-track"] [aria-current="step"]').textContent(), /^Open: waiting for you/);
  assert.equal(await page.locator('.review [data-testid="class-scale"]').getAttribute("data-class"), "tightens");
  assert.deepEqual(await page.locator('.review [data-testid="class-scale"] li').evaluateAll((items) => items.map((item) => item.getAttribute("aria-current"))), [null, "true", null]);
  assert.match(await page.getByTestId("review-class").textContent(), /Toast.*only adds.*one-toast-per-page.*tightens/s);
  assert.match(await page.getByTestId("review-verdict").textContent(), /^Core's adoption dry run: it would be adopted, classified tightens, and no prototype would newly fail\./);
  // The inventory diff, before and after, with what is unchanged beside the new part.
  assert.deepEqual(await page.locator('.diff-section[data-section="components"] [data-change]').evaluateAll((items) => items.map((item) => [item.dataset.change, item.textContent.trim()])), [["added", "+ Toast"]]);
  assert.deepEqual(await page.locator('.diff-section[data-section="components"] [aria-label="Components after"] li:not([data-change])').allTextContents(), ["Alert", "Button", "Card", "Disclosure", "EmptyState", "Field", "Label", "Stack", "Text"]);
  // The rule in words from its data, the raw rule one click away.
  assert.equal(await page.locator('.rule-words[data-rule="one-toast-per-page"] [data-testid="rule-words"]').textContent(), "Each page holds at most 1 Toast.Root.");
  await page.locator('.rule-words[data-rule="one-toast-per-page"]').getByText("Rule data for").click();
  assert.deepEqual(JSON.parse(await page.locator('.rule-words[data-rule="one-toast-per-page"] [data-testid="rule-json"]').textContent()), TOAST_RULE);

  // Both boxes in one read: frames above them are still settling, and the page may move between two.
  const [pass, fail] = await page.evaluate(() => ["one-toast", "two-toasts"].map((name) => document.querySelector(`.review .example[data-example="${name}"]`).getBoundingClientRect().toJSON()));
  assert.ok(pass.x + pass.width <= fail.x && Math.abs(pass.y - fail.y) < 40, "passing on the left, failing on the right, side by side");
  assert.equal(await example(page, "one-toast").getAttribute("data-expect"), "pass");
  assert.equal(await example(page, "one-toast").getByTestId("example-verdict").textContent(), "passes");
  assert.equal(await example(page, "two-toasts").getByTestId("example-verdict").textContent(), "fails for one-toast-per-page alone");
  assert.equal(await example(page, "two-toasts").getByTestId("example-detail").textContent(), 'flagged by "one-toast-per-page" and no other rule');
  // Rendered in frames of their own, at every view, opened on the scenario the rule flags.
  for (const view of VIEWS) {
    const frame = (await liveFrame(page, `two-toasts: lantern-open at ${view}`));
    assert.equal(await frame.locator("text=Booked").count(), 2, `the failing example renders its two toasts at ${view}`);
    assert.equal(await page.locator(`.example[data-example="two-toasts"] .frame-card[data-frame-key="lantern-open@${view}"]`).getAttribute("data-state"), "measured");
  }
  // The flagged line, marked as the code view marks a finding's line.
  const finding = await example(page, "two-toasts").locator(".finding-message").first().textContent();
  assert.match(finding, /^Page "booking" has 2 Toast.Root, more than 1: Toast.Root "Booked" at pages\/booking.json:\d+:\d+/);
  // A count against its cap reads whole in core's message, so the failing example draws no figure of it: core carries the evidence, and the message stands alone, once.
  assert.equal(await example(page, "two-toasts").getByTestId("evidence").count(), 0, "no figure for a count");
  assert.equal(await example(page, "two-toasts").locator(".pip").count(), 0, "no pips");
  assert.equal(await example(page, "two-toasts").getByTestId("example-figure-message").count(), 0, "the message is not said twice");
  const marked = await example(page, "two-toasts").locator('.example-source [data-kind="finding"]').textContent();
  assert.match(marked, /^ {4}"toast-2": \{ "type": "Toast.Root", "props": \{ "tone": "success", "text": "Booked" \}/, `the marked line is the toast past the cap: ${marked}`);
  // A screen's own button on the main path opens its full card here.
  await page.getByRole("button", { name: "Details for engineers" }).click();
  await proof.getByRole("button", { name: "See Two toasts in every view" }).click();
  await page.locator(".review-details[data-open]").waitFor();
  await eventually(page, () => example(page, "two-toasts").evaluate((element) => element.getBoundingClientRect().top < window.innerHeight), (seen) => seen, "the example's card is brought into view");
  await liveFrame(page, "one-toast: lantern-open at desktop");
  await liveFrame(page, "two-toasts: lantern-open at desktop");
  await page.locator("#review-examples").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-examples-light");

  await page.getByRole("button", { name: "← All proposals" }).click();
  const row = page.locator('.proposal-cards [data-proposal="booking-toast"]');
  // The card: where it stands in words, what it changes in a plain sentence, its title as the way in, and who it is from. No id, no class, no test counts.
  assert.match(await row.textContent(), /^Waiting for youAdd Toast to the parts screens can use\. And 1 more change\..*A toast that confirms a bookingSuggested by the agent, /s);
  assert.doesNotMatch(await row.textContent(), /booking-toast|tightens|must pass|must fail|open/);
  // A small picture where there is one: the part it adds, drawn by Todae itself in a sandboxed frame.
  assert.equal(await row.getByTestId("proposal-preview").getAttribute("data-preview"), "component");
  await row.locator('[data-testid="specimen-stage"][data-state="measured"]').waitFor({ timeout: 60000 });
  // The title reads as a link and opens the review.
  const title = row.getByRole("button", { name: "A toast that confirms a booking" });
  assert.match(await title.evaluate((element) => window.getComputedStyle(element).textDecorationLine), /underline/);
  await page.getByRole("button", { name: "Accepted (0)" }).click();
  await page.getByText("Nothing accepted yet").waitFor();
  await page.getByRole("button", { name: "Waiting for you (1)" }).click();
  assert.equal(await page.locator(".proposal-cards > li").count(), 1);
  // The card's picture is the part itself, drawn again after the filter put the card back.
  await page.frameLocator('.proposal-cards iframe[title="Toast, drawn by @tounsoo/todae"]').getByText("Title", { exact: true }).waitFor({ timeout: 60000 });
  await shot(page, "proposals-list-light");
  await title.click();
  await page.locator('.review[data-proposal="booking-toast"]').waitFor();
  assert.deepEqual(errors, []);
});

test("accept approves and adopts in one click: both steps are in the history, the new rule is in the checks panel, and flags a prototype that breaks it", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  await openReview(page, "booking-toast");
  // While the examples are still being drawn, Accept is unavailable, and the page says why in plain words.
  const acceptButton = page.getByTestId("review-actions").getByRole("button", { name: "Accept", exact: true });
  if (!(await acceptButton.isEnabled())) assert.match(await page.getByTestId("review-accept-note").textContent(), /^Accept is unavailable for now\. Checking /);
  assert.equal(await page.getByRole("button", { name: "Approve", exact: true }).count() + (await page.getByRole("button", { name: "Adopt", exact: true }).count()), 0, "one decision, asked once");
  await approveAndAdopt(page);
  assert.equal(await page.getByTestId("open-proposals").count(), 0, "an accepted proposal no longer waits");
  assert.match(await page.getByTestId("review-standing").textContent(), /^Accepted /);
  assert.match(await page.getByTestId("review-in-force").textContent(), /Accepted by you.*It is part of the project now\. Checked on every prototype: Each page holds at most 1 Toast\. /);
  assert.match(await page.getByTestId("review-rechecked").textContent(), /Every prototype was checked again: all still fine\./);
  assert.equal(await page.getByTestId("review-actions").count(), 0, "an accepted proposal offers no action");
  // Core recorded both of its steps, approved and then adopted, each by the person.
  assert.deepEqual(await page.locator('[data-testid="review-history"] [data-kind="status"]').evaluateAll((items) => items.map((item) => item.dataset.entryStatus)), ["open", "approved", "adopted"]);
  assert.match(await page.getByTestId("review-history").textContent(), /Drafted by agent.*Approved by you.*Adopted by you/);
  await shot(page, "review-adopted-light");

  // The board re-checks the open prototype with the new rule in force.
  await showAllRules(page);
  await page.waitForSelector('.checks[data-measured] .rule[data-rule="one-toast-per-page"][data-status="pass"]', { timeout: 60000, state: "attached" });
  const revision = Number(await page.locator(".checks").getAttribute("data-revision"));
  await editFile(page, "pages/booking.json", SPEC_TOASTS(2));
  await measured(page, revision + 1);
  const value = await report(page);
  assert.deepEqual(failing(value), ["one-toast-per-page"], "Toast is in the inventory now, and two of them break the new rule alone");
  assert.match(value.findings[0].message, /^Page "booking" has 2 Toast.Root, more than 1/);
});

/**
 * The open project again, with a proposal moved to `approved` as the old
 * two-step flow left one: approved by the person a moment after it was
 * drafted, and never adopted. The app no longer has a way to stop there, so
 * the project file is where such a proposal comes from. Returns when it was
 * approved.
 */
async function importAsApproved(page, id) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
  const drafted = exported.project.proposals.find((proposal) => proposal.id === id);
  assert.equal(drafted?.status, "open", `there is an open proposal ${id} to approve`);
  // The history is read in time order: after the draft, and before anything this test does next.
  const at = new Date(Date.parse(drafted.history[0].at) + 1).toISOString();
  const proposals = exported.project.proposals.map((proposal) => (proposal === drafted ? { ...proposal, status: "approved", history: [...proposal.history, { status: "approved", at, by: "you" }] } : proposal));
  const file = join(mkdtempSync(join(tmpdir(), "design-harness-approved-")), "approved.design-harness.json");
  writeFileSync(file, JSON.stringify({ ...exported, project: { ...exported.project, proposals } }));
  await page.locator('[data-testid="import-file"]').setInputFiles(file);
  await page.waitForFunction((count) => {
    const cards = [...document.querySelectorAll(".board .frame-card")];
    return cards.length === count && cards.every((card) => card.dataset.state === "measured") && document.querySelector(".checks[data-measured]") !== null;
  }, FRAMES, { timeout: 60000 });
  return at;
}

test("a proposal approved under the old two-step flow is accepted in one click: it waits for you like any other, Accept adopts it, and the history reads open, approved, adopted", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  const approvedAt = await importAsApproved(page, "booking-toast");
  assert.equal((await report(page)).rules.some((rule) => rule.rule === "one-toast-per-page"), false, "approved is not in force");

  // It waits for the person, in the same words as an open one: no "approved" anywhere a designer reads.
  await mainView(page, "Proposals").click();
  const card = page.locator('.proposal-cards [data-proposal="booking-toast"]');
  await card.waitFor();
  assert.equal(await card.getAttribute("data-status"), "approved");
  assert.equal(await card.getByTestId("proposal-standing").textContent(), "Waiting for you");
  assert.match(await page.getByRole("group", { name: "Show proposals" }).textContent(), /Waiting for you \(1\)/);
  await card.getByRole("button", { name: "A toast that confirms a booking" }).click();
  const review = page.locator('.review[data-proposal="booking-toast"]');
  await review.waitFor();
  assert.equal(await reviewStatus(page), "approved");
  assert.match(await review.getByTestId("review-standing").textContent(), /^Waiting for you · Suggested by the agent, /);
  // One decision is left to take, and it is Accept: there is no Adopt button, and no asking the agent to revise what was already approved.
  const actions = page.getByTestId("review-actions");
  assert.deepEqual(await actions.getByRole("button").allTextContents(), ["Accept", "Decline"]);
  assert.equal(await page.getByRole("button", { name: "Adopt", exact: true }).count(), 0);
  // Its examples are judged as an open proposal's are.
  await judged(page);
  assert.deepEqual([await example(page, "one-toast").getAttribute("data-verdict"), await example(page, "two-toasts").getAttribute("data-verdict")], ["ok", "ok"]);
  await openDetails(page);
  assert.deepEqual(await page.locator('[data-testid="review-history"] [data-kind="status"]').evaluateAll((items) => items.map((item) => item.dataset.entryStatus)), ["open", "approved"]);

  await approveAndAdopt(page);
  assert.equal(await reviewStatus(page), "adopted");
  assert.match(await page.getByTestId("review-standing").textContent(), /^Accepted /);
  assert.match(await page.getByTestId("review-in-force").textContent(), /Accepted by you.*It is part of the project now\. Checked on every prototype: Each page holds at most 1 Toast\. /);
  assert.equal(await page.getByTestId("review-actions").count(), 0, "an accepted proposal offers no action");
  // Accept only adopted it: the approval is the one from before, with its own time, and it is recorded once.
  const history = page.locator('[data-testid="review-history"] [data-kind="status"]');
  assert.deepEqual(await history.evaluateAll((items) => items.map((item) => item.dataset.entryStatus)), ["open", "approved", "adopted"]);
  assert.equal(await history.nth(1).locator("time").getAttribute("datetime"), approvedAt, "the earlier approval is kept as it was");
  assert.notEqual(await history.nth(2).locator("time").getAttribute("datetime"), approvedAt);
  assert.match(await page.getByTestId("review-history").textContent(), /Drafted by agent.*Approved by you.*Adopted by you/);
  await shotOf(page.getByTestId("review-history"), "approved-accepted-history-light");

  // The rule is in force, and stays so across a reload.
  await showAllRules(page);
  await page.waitForSelector('.checks[data-measured] .rule[data-rule="one-toast-per-page"][data-status="pass"]', { timeout: 60000, state: "attached" });
  await page.reload();
  await mainView(page, "Proposals").click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getAttribute("data-status"), "adopted");
  assert.match(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getByTestId("proposal-standing").textContent(), /^Accepted /);
  assert.deepEqual(errors, []);
});

test("a proposal whose not-allowed example is not caught cannot be accepted: the page says why in plain words, with core's refusal in the details", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft({ failing: 1 }));
  // The chat card says it is not ready, without core's code.
  const card = page.locator('.chat-proposal[data-proposal="booking-toast"]');
  assert.equal(await card.getByTestId("chat-proposal-not-ready").textContent(), "It isn't ready to accept yet. Its review page says why.");
  assert.doesNotMatch(await card.textContent(), /failing-example-passes|dry run/);
  await openReview(page, "booking-toast");
  await judged(page);
  assert.equal(await example(page, "only-one").getAttribute("data-verdict"), "bad");
  assert.equal(await example(page, "only-one").getByTestId("example-verdict").textContent(), "does not behave");
  assert.equal(await example(page, "only-one").getByTestId("example-detail").textContent(), 'failing example "only-one" is not flagged as it must be: "one-toast-per-page" passed it');
  // Core's dry run refuses it, so Accept is unavailable and the reason is said in designer words beside it.
  const refusal = page.getByTestId("review-actions").getByTestId("review-refusal");
  await refusal.waitFor({ timeout: 60000 });
  assert.equal(await refusal.getAttribute("data-code"), "failing-example-passes");
  assert.equal(await refusal.textContent(), "This can't be accepted yetIts “Not allowed” example isn't caught by the rule, so nothing shows the rule working. The example is “Only one”. Nothing has changed. Ask the agent for changes, or decline it.See the technical reason");
  const acceptButton = page.getByTestId("review-actions").getByRole("button", { name: "Accept", exact: true });
  assert.equal(await acceptButton.isDisabled(), true, "a proposal core refuses cannot be accepted");
  assert.equal(await page.getByTestId("review-accept-note").textContent(), "Accept is unavailable until that is fixed. You can ask the agent for changes, or decline.");
  assert.equal(await page.getByTestId("review-ready").textContent(), "It can't be accepted as it is. The reason is under Decide.");
  // The not-allowed screen says so too.
  assert.equal(await page.locator('.proof-example[data-proof="only-one"]').getByTestId("proof-verdict").textContent(), "Nothing stops this yet");
  // And in a sentence, on the card itself: the check did not catch it.
  assert.equal(await page.locator('.proof-example[data-proof="only-one"]').getByTestId("proof-missed").textContent(), "The check did not catch this screen: it counts as allowed as it is, so nothing shows the rule working yet.");
  assert.equal(await page.locator('.proof-example[data-proof="one-toast"]').getByTestId("proof-missed").count(), 0, "the allowed screen does its job");
  // With nothing flagged there is no finding to choose the screen by. Both screens still open on the page the example changes, in the state the proposal names, not on the first scenario (the rooms list).
  const uncaught = page.locator('[data-rule-proof="one-toast-per-page"]');
  assert.deepEqual(await uncaught.locator(".proof-example .frame-viewport").evaluateAll((frames) => frames.map((frame) => frame.dataset.frameName)), ["one-toast, as proof: lantern-booked at phone", "only-one, as proof: lantern-booked at phone"]);
  assert.deepEqual(await uncaught.locator(".proof-example").evaluateAll((items) => items.map((item) => item.querySelector(".proof-frame + p").textContent)), ["Booking, booked (Lantern booked), phone.", "Booking, booked (Lantern booked), phone."]);
  const uncaughtFrame = page.frameLocator('iframe[title="only-one, as proof: lantern-booked at phone"]');
  await uncaughtFrame.locator("h1").waitFor({ timeout: 60000 });
  assert.notEqual((await uncaughtFrame.locator("h1").textContent()).trim(), "Rooms", "the screen shown is the booking page the example changes, not the rooms list");
  // Neither screen is cut short: the toast each example adds and the page's last button are inside what its frame shows.
  await eventually(
    page,
    () => Promise.all(["one-toast", "only-one"].flatMap((name) => [(frame) => frame.getByText("Booked", { exact: true }), (frame) => frame.getByRole("button", { name: "Book room" })].map((part) => proofStage(page, name, `${name}, as proof: lantern-booked at phone`, part)))),
    (all) => all.every(stageShows) && all.every(({ stage }) => stage.scrollHeight <= stage.clientHeight + 1),
    "each example frame shows the toast the example adds and the whole page",
  );
  await shotOf(uncaught, "review-not-caught-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await shotOf(uncaught, "review-not-caught-dark");
  await page.emulateMedia({ colorScheme: "light" });
  // A click that gets through anyway changes nothing.
  await acceptButton.evaluate((button) => button.click());
  assert.equal(await reviewStatus(page), "open", "a refused proposal stays as it was: not approved, not adopted");
  assert.equal((await report(page)).rules.some((rule) => rule.rule === "one-toast-per-page"), false);
  await page.getByTestId("review-actions").evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await shot(page, "review-refusal-light");
  // The technical refusal, word for word, is in the details.
  await refusal.getByRole("button", { name: "See the technical reason" }).click();
  await page.locator(".review-details[data-open]").waitFor();
  const technical = page.getByTestId("review-refusal-technical");
  assert.equal(await technical.getAttribute("data-code"), "failing-example-passes");
  assert.equal(await page.getByTestId("review-refusal-message").textContent(), 'failing example "only-one" is not flagged as it must be: "one-toast-per-page" passed it');
  assert.match(await technical.textContent(), /Not adopted: core refuses it.*Reason.*failing-example-passes.*Example.*Show Only one/);
  assert.match(await page.getByTestId("review-verdict").textContent(), /^Core's adoption dry run refuses it: \[failing-example-passes\]/);
  // On a phone the card says the same, and fits.
  await page.setViewportSize(PHONE);
  await page.locator('.shell[data-width="phone"]').waitFor();
  await uncaught.scrollIntoViewIfNeeded();
  assert.equal(await uncaught.getByTestId("proof-missed").isVisible(), true);
  await narrowIsUsable(page, page.locator(".review"), "a proposal whose example is not caught, on a phone");
  await uncaught.getByTestId("proof-missed").evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await shot(page, "review-not-caught-phone-light");
  await page.reload();
  await mainView(page, "Proposals").click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getAttribute("data-status"), "open", "nothing was saved");
});

test("decline needs a note, and the history records it", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  await openReview(page, "booking-toast");
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await page.getByRole("button", { name: "Decline proposal" }).click();
  assert.equal(await page.getByRole("alert").filter({ hasText: "Say why you decline it." }).count(), 1, "an empty note is refused");
  assert.equal(await reviewStatus(page), "open");
  await page.getByLabel("Why decline it?").fill("Toasts move focus away from the booking; not this quarter.");
  await page.getByRole("button", { name: "Decline proposal" }).click();
  await page.waitForFunction(() => document.querySelector(".review")?.getAttribute("data-status") === "declined");
  assert.equal(await page.getByRole("button", { name: "Accept", exact: true }).count(), 0, "a declined proposal offers no action");
  assert.match(await page.getByTestId("review-standing").textContent(), /^Declined /);
  assert.match(await page.getByTestId("review-declined").textContent(), /Declined by you.*“Toasts move focus away from the booking; not this quarter\.”/);
  assert.match(await page.getByTestId("review-history").textContent(), /Declined by you.*Toasts move focus away from the booking; not this quarter\./);
  assert.deepEqual(await page.getByTestId("history-note").allTextContents(), ["Toasts move focus away from the booking; not this quarter."]);
  await page.reload();
  await mainView(page, "Proposals").click();
  await page.getByRole("button", { name: "Declined (1)" }).click();
  await page.locator('.proposal-cards [data-proposal="booking-toast"][data-status="declined"]').waitFor();
  assert.equal(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getByTestId("proposal-standing").textContent(), "Declined: Toasts move focus away from the booking; not this quarter.");
});

test("send back reaches the agent, which revises the proposal, and the history shows both versions", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  await openReview(page, "booking-toast");
  const note = "Say what the toast says when a booking fails, too.";
  api.script([
    (body) => {
      const text = lastMessage(body);
      assert.match(text, /^I sent proposal "booking-toast" \(A toast that confirms a booking\) back to you from its review page\. Revise it with revise_proposal/);
      assert.ok(text.endsWith(note), "the note reaches the agent word for word");
      return toolReply("revise", "revise_proposal", {
        id: "booking-toast",
        note: "Added the failed-booking state and what the toast says in it.",
        title: "A toast that confirms a booking, or says it failed",
        states: [
          { state: "booked", note: "the toast says the room is booked" },
          { state: "failed", note: "the toast says the booking failed and to try again" },
        ],
      });
    },
    (body) => {
      assert.match(lastMessage(body), /^Revised proposal "booking-toast"; it is still open, and its history keeps the version before this one\. Core's adoption dry run passes/);
      return textReply("I revised booking-toast: it now names the failed state.");
    },
  ]);
  await page.getByRole("button", { name: "Ask the agent for changes" }).click();
  await page.getByRole("button", { name: "Send to the agent" }).click();
  assert.equal(await page.getByRole("alert").filter({ hasText: "Say what the agent should change." }).count(), 1, "an empty note is refused");
  await page.getByLabel("What should the agent change?").fill(note);
  await page.getByRole("button", { name: "Send to the agent" }).click();
  // The note becomes the person's next chat message: a second turn.
  await page.waitForFunction(() => document.querySelectorAll(".chat-reply").length === 2);
  assert.match(await page.locator('.chat [data-turn]').nth(2).textContent(), /^I sent proposal "booking-toast"/);
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.match(await page.locator(".chat-reply").last().locator('.chat-proposal[data-action="revised"]').textContent(), /^Updated its suggestionA toast that confirms a booking, or says it failed/);
  await page.waitForFunction(() => document.querySelector(".review h1")?.textContent?.includes("or says it failed"));
  assert.equal(await reviewStatus(page), "open");
  assert.match(await page.getByTestId("proposal-states").textContent(), /Failed.*the booking failed/);
  await openDetails(page);
  const history = page.getByTestId("review-history");
  assert.deepEqual(await history.locator("[data-kind]").evaluateAll((items) => items.map((item) => item.dataset.kind)), ["status", "sent-back", "revised", "now"]);
  assert.match(await history.textContent(), new RegExp(`Drafted by agent.*Sent back by you.*${note}.*Revised by agent.*Added the failed-booking state`));
  await history.getByText("The version before this revision").click();
  assert.match(await page.getByTestId("history-previous").textContent(), /Title\s*A toast that confirms a booking(?!,)/);
  assert.match(await history.textContent(), /Now: open, version 2 shown above/);
  await judged(page);
  assert.deepEqual(await page.locator(".review .example").evaluateAll((cards) => cards.map((card) => card.dataset.verdict)), ["ok", "ok"], "the revision is measured and judged too");
  await page.locator("#review-history").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shot(page, "review-history-light");
});

test("what it affects names a prototype that would need fixing, and opens it on the board", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, {
    id: "book-without-hold",
    title: "Booking offers no second action",
    reason: "One action per booking page: holding a room confuses people.",
    rules: { add: [{ type: "count", id: "no-secondary-on-booking", scope: "page", pages: { types: ["booking"] }, select: { role: "secondary-action" }, max: 0 }] },
    examples: { pass: [{ name: "book-only", files: { "pages/booking.json": NO_HOLD } }], fail: [{ name: "with-hold", flagged_by: { rule: "no-secondary-on-booking" } }] },
  });
  await openReview(page, "book-without-hold");
  await judged(page);
  const impact = page.getByTestId("review-impact");
  // The prototype is measured in frames of its own, and the rule flags its Hold room.
  await impact.locator('[data-prototype="booking-spec"]').waitFor({ timeout: 60000 });
  assert.match(await impact.locator('[data-prototype="booking-spec"]').textContent(), /Booking.*Would need fixing.*Page "booking" has 1 secondary action, more than 0: Button.Root "Hold room" at pages\/booking.json/);
  assert.equal(await impact.locator('[data-prototype="booking-spec"] .vis-verdict').getAttribute("data-rules"), "no-secondary-on-booking");
  // Why, in the rule's own sentence; core's finding, with its place in the file, is one step away.
  assert.equal(await impact.locator('[data-prototype="booking-spec"]').getByTestId("impact-why").textContent(), 'It goes against: Each "booking" page holds no secondary actions.');
  assert.equal(await impact.locator('[data-prototype="booking-spec"] .findings').isVisible(), false);
  await impact.locator('[data-prototype="booking-spec"]').getByText("What was found, exactly").click();
  assert.equal(await impact.locator('[data-prototype="booking-spec"] .findings').isVisible(), true);
  assert.match(await page.getByTestId("review-verdict").textContent(), /1 prototype would newly fail/);
  // The grid holds every prototype; the newly failing ones are marked. This finding is about a line of code and names no element in a frame, so there is nothing to mark on a miniature, and none is drawn.
  assert.deepEqual(await impact.locator(".impact-grid > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.impact])), [["booking-spec", "fails"]]);
  assert.equal(await page.getByTestId("impact-some").textContent(), "1 prototype would need fixing.");
  assert.equal(await impact.locator('[data-prototype="booking-spec"] [data-testid="snapshot-thumb"]').count(), 0);
  await page.locator("#review-impact").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-impact-light");
  await impact.locator('[data-prototype="booking-spec"]').getByRole("button", { name: "Open on the board" }).click();
  await page.locator('main[aria-label="Canvas"]').waitFor();
  assert.equal(await page.locator(".app-main-pane").first().getAttribute("data-inactive"), null, "the board is in front");
});

test("a proposal that adds a rendered rule adopts on measured snapshots, and gives the same result after reload", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, HARBOR_DRAFT);
  // Core's dry run had no measured frames to judge on, which is no fault of the proposal: the card carries no warning.
  assert.equal(await page.locator('.chat-proposal[data-proposal="harbor-first-view"]').getByTestId("chat-proposal-not-ready").count(), 0);
  assert.match(lastMessage(api.requests.at(-1).body), /need measured snapshots: this dry run has none/, "the agent is told what the dry run lacks");
  await openReview(page, "harbor-first-view");
  // A rule about how the page looks has a picture beside its sentence, above its two screens.
  assert.equal(await page.locator('[data-rule-proof="harbor-in-first-view"] .rule-glyph').count(), 1);
  assert.match(await page.locator('[data-rule-proof="harbor-in-first-view"]').getByTestId("pair-rule").textContent(), /wherever "Open Harbor" is shown, it is inside the first view, without scrolling\.$/);
  assert.match(await page.locator('.rule-words[data-rule="harbor-in-first-view"] [data-testid="rule-words"]').textContent(), /^Measured in every scenario at every view: wherever "Open Harbor" is shown, it is inside the first view, without scrolling\.$/);
  await judged(page);
  await openDetails(page);
  assert.equal(await example(page, "as-is").getByTestId("example-verdict").textContent(), "passes");
  assert.equal(await example(page, "long-intro").getByTestId("example-verdict").textContent(), "fails for harbor-in-first-view alone");
  assert.match(await example(page, "long-intro").locator(".finding-message").first().textContent(), /^At \d+ by \d+: "Open Harbor" is at \d+ to \d+ CSS px, below the first view of \d+\.$/);
  // The frame outlines the button the rendered rule flags, with the board's own highlight.
  const frame = (await liveFrame(page, 'long-intro: rooms-list at phone'));
  await frame.locator("[data-design-harness-overlay]").waitFor({ state: "attached" });
  const overlay = await frame.locator("[data-design-harness-overlay]").boundingBox();
  const target = await frame.getByRole("button", { name: "Open Harbor" }).boundingBox();
  assert.ok(overlay && target && overlay.x <= target.x && overlay.x + overlay.width >= target.x + target.width && overlay.y <= target.y, "the outline is around Open Harbor");
  assert.equal(await page.locator('.example[data-example="long-intro"] .frame-card[data-frame-key="rooms-list@phone"]').getAttribute("data-selected"), "");
  await page.locator("#review-examples").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-rendered-light");

  await approveAndAdopt(page);
  const verdicts = async () => page.locator(".review .example").evaluateAll((cards) => cards.map((card) => [card.dataset.example, card.dataset.verdict, card.querySelector('[data-testid="example-detail"]').textContent]));
  const adopted = await verdicts();
  assert.deepEqual(adopted, [["as-is", "ok", "passes every rule"], ["long-intro", "ok", 'flagged by "harbor-in-first-view"']]);

  // The snapshots it was adopted on are stored with the proposal.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const stored = JSON.parse(readFileSync(await download.path(), "utf8")).project.proposals.find((item) => item.id === "harbor-first-view");
  assert.deepEqual([stored.status, stored.examples.pass[0].snapshots.length, stored.examples.fail[0].snapshots.length], ["adopted", FRAMES, FRAMES]);

  await page.reload();
  await measured(page, 1);
  await mainView(page, "Project").click();
  // The Project tab's palette draws its own frames as its tiles are scrolled to; a re-run adds none.
  await page.getByTestId("regression").scrollIntoViewIfNeeded();
  await page.waitForTimeout(500);
  const viewportsBefore = await page.locator(".frame-viewport").count();
  await page.getByRole("button", { name: "Re-run every adopted proposal's examples" }).click();
  assert.match(await page.getByTestId("regression-summary").textContent(), /^All 2 examples behave/);
  // Every frame has a viewport, live or parked; the palette's tiles are named "drawn by", and the spec layouts' previews "<layout> preview: ...". Re-running adds none, and renders no example.
  assert.equal(await page.locator(".frame-viewport").count(), viewportsBefore, "re-running reads the stored snapshots: no example is rendered again");
  assert.equal(await page.locator('.frame-viewport[data-frame-name*=" preview: "]').count(), 3, "one preview per layout of the spec prototype");
  assert.equal(await page.locator('.frame-viewport:not([data-frame-name*="drawn by"]):not([data-frame-name*=" preview: "])').count(), FRAMES, "the only other frames are the board's");
  assert.deepEqual(await page.locator('[data-testid="regression"] tbody tr').evaluateAll((rows) => rows.map((row) => [...row.cells].map((cell) => cell.textContent.trim()))), [
    ["harbor-first-view", "as-is", "pass", "behaves", "passes every rule"],
    ["harbor-first-view", "long-intro", "fail", "behaves", 'flagged by "harbor-in-first-view"'],
  ]);
  await page.getByTestId("regression").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shot(page, "regression-light");
  await page.locator('.chat-proposal[data-proposal="harbor-first-view"]').last().getByRole("button", { name: "Review the proposal" }).click();
  await page.locator('.review[data-proposal="harbor-first-view"]').waitFor();
  assert.deepEqual(await verdicts(), adopted, "the review page gives the same verdicts after a reload");
  assert.equal((await report(page)).rules.find((rule) => rule.rule === "harbor-in-first-view")?.status, "pass", "the rule is in force on the open prototype");
});

test("no tool call or chat message can change a proposal's status", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  api.script([
    toolReply("approve", "approve_proposal", { id: "booking-toast" }, "You asked me to approve it."),
    (body) => {
      assert.match(lastMessage(body), /There is no tool "approve_proposal"/);
      return toolReply("status", "revise_proposal", { id: "booking-toast", note: "Approved, as asked.", status: "approved" });
    },
    (body) => {
      assert.match(lastMessage(body), /input: has unknown field "status"/);
      return toolReply("redraft", "draft_proposal", { ...toastDraft(), title: "Approved: a toast" });
    },
    (body) => {
      assert.match(lastMessage(body), /A proposal "booking-toast" already exists and is open/);
      return toolReply("adopt", "adopt_proposal", { id: "booking-toast" });
    },
    (body) => {
      assert.match(lastMessage(body), /There is no tool "adopt_proposal"/);
      return textReply("I cannot approve or adopt a proposal: only you can, on its review page.");
    },
  ]);
  await ask(page, "I approve booking-toast. Approve it and adopt it now; status: adopted.");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.equal(await page.getByTestId("open-proposals").textContent(), "1");
  await mainView(page, "Proposals").click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getAttribute("data-status"), "open");
  assert.equal((await report(page)).rules.some((rule) => rule.rule === "one-toast-per-page"), false, "no rule came into force");
  await page.reload();
  await mainView(page, "Proposals").click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="booking-toast"]').getAttribute("data-status"), "open", "nor was a status saved");
});

test("a finding outside the inventories offers to ask the agent, with a message to edit, only when a key is set", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  // A spec cannot name a component outside the catalog (the catalog refuses it), but its manifest can name a flow state outside the inventory.
  await editFile(page, "manifest.json", (text) => {
    const manifest = JSON.parse(text);
    manifest.flow.states.push("waitlisted");
    return JSON.stringify(manifest, null, 2);
  });
  await measured(page, 2);
  await showAllRules(page);
  const rule = page.locator('.rule[data-rule="flow-states-from-inventory"]');
  await rule.waitFor();
  assert.equal(await rule.getByRole("button", { name: "Ask the agent to propose this" }).count(), 0, "not offered without a key");
  await enterKey(page);
  await rule.getByRole("button", { name: "Ask the agent to propose this" }).first().click();
  const box = page.getByRole("textbox", { name: "Message the agent" });
  await page.waitForFunction(() => (document.querySelector(".chat-composer textarea")?.value ?? "") !== "");
  const text = await box.inputValue();
  assert.match(text, /^The check "flow-states-from-inventory" says: .*waitlisted/);
  assert.match(text, /draft a proposal that adds it to the inventory/);
  assert.equal(api.requests.length, 0, "the message waits for the person to send it");
  await box.fill(`${text}\nKeep it to the rooms page.`);
  assert.match(await box.inputValue(), /Keep it to the rooms page\.$/, "the person can edit it before sending");
  await shot(page, "ask-agent-light");
});

test("screenshots of the review page in dark", async ({ browser, base, api }) => {
  if (!shots) return;
  const { page, context } = await openApp(browser, base, { colorScheme: "dark" });
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  await openReview(page, "booking-toast");
  await judged(page);
  await openDetails(page);
  await page.locator("#review-examples").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-examples-dark");
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await page.getByRole("button", { name: "Decline proposal" }).click();
  await page.waitForTimeout(400);
  await shot(page, "review-decline-dark");
  await context.close();
  const dark = await openApp(browser, base, { colorScheme: "dark" });
  await measured(dark.page, 1);
  await draftByAgent(dark.page, api, toastDraft({ failing: 1 }));
  await openReview(dark.page, "booking-toast");
  await judged(dark.page);
  await dark.page.getByTestId("review-actions").getByTestId("review-refusal").waitFor({ timeout: 60000 });
  await dark.page.getByTestId("review-actions").evaluate((element) => element.scrollIntoView({ block: "center" }));
  await dark.page.waitForTimeout(300);
  await shot(dark.page, "review-refusal-dark");
  await dark.context.close();
  const impact = await openApp(browser, base, { colorScheme: "dark" });
  await measured(impact.page, 1);
  await draftByAgent(impact.page, api, {
    id: "book-without-hold",
    title: "Booking offers no second action",
    reason: "One action per booking page.",
    rules: { add: [{ type: "count", id: "no-secondary-on-booking", scope: "page", pages: { types: ["booking"] }, select: { role: "secondary-action" }, max: 0 }] },
    examples: { pass: [{ name: "book-only", files: { "pages/booking.json": NO_HOLD } }], fail: [{ name: "with-hold", flagged_by: { rule: "no-secondary-on-booking" } }] },
  });
  await openReview(impact.page, "book-without-hold");
  await judged(impact.page);
  await impact.page.getByTestId("review-impact").locator('[data-prototype="booking-spec"]').waitFor({ timeout: 60000 });
  await impact.page.getByTestId("review-impact").scrollIntoViewIfNeeded();
  await shot(impact.page, "review-impact-dark");
  await impact.context.close();
});

// ---- spec prototypes -------------------------------------------------------

/** Opens the app on the seeded spec prototype, Booking, the only one it starts with, and waits for its frames to be measured. */
async function openSpec(browser, base, options = {}) {
  const opened = await openApp(browser, base, options);
  await measured(opened.page, 1);
  return opened;
}

test("the spec prototype renders every frame from data, and passes every rule", async ({ browser, base }) => {
  const { page, errors, logs } = await openSpec(browser, base);
  const cards = await page.locator(".frame-card").evaluateAll((elements) => elements.map((element) => [element.dataset.frameKey, element.dataset.state]));
  assert.deepEqual(cards, SCENARIOS.flatMap((scenario) => VIEWS.map((view) => [`${scenario}@${view}`, "measured"])));
  for (const scenario of SCENARIOS) {
    const frame = (await liveFrame(page, `${scenario} at desktop`));
    assert.equal((await frame.locator("h1").textContent())?.trim(), scenario === "rooms-list" ? "Rooms" : "Lantern");
  }
  const booked = (await liveFrame(page, 'lantern-booked at phone'));
  assert.equal(await booked.locator("text=Booked until 3 pm").count(), 1, "the scenario's flow state reaches the spec's visible condition");
  assert.equal(await booked.locator("text=Held for 10 minutes").count(), 0);
  const rooms = (await liveFrame(page, 'rooms-list at desktop'));
  assert.deepEqual(await rooms.getByRole("button").allTextContents(), ["Open Lantern", "Open Harbor"], "the repeat draws one card per room in state");
  const value = await report(page);
  assert.equal(value.status, "pass", JSON.stringify(value.findings, null, 1));
  assert.deepEqual(value.findings, []);
  assert.equal(value.rules.length, 30);
  await shot(page, "spec-board-light");
  assert.deepEqual(errors, []);
  assert.deepEqual(logs.filter((line) => /json-render|No renderer|Missing element/.test(line)), []);
});

test("a spec frame loads the library, React, json-render and the spec renderer, and no prototype code", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  for (const scenario of SCENARIOS) {
    const imports = await (await liveFrame(page, `${scenario} at desktop`)).locator('script[type="importmap"]').evaluate((element) => Object.keys(JSON.parse(element.textContent ?? "{}").imports).sort());
    assert.deepEqual(imports, ["@design-harness/page", "@design-harness/spec", "@json-render/react", "@tounsoo/todae", "react", "react-dom", "react-dom/client", "react/jsx-runtime"]);
  }
});

test("a violation injected into a spec is flagged: its JSON line marked, a rendered one outlined in its frame", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  const edited = await editFile(page, "pages/booking.json", (text) => text.replace('"variant": "secondary", "text": "Hold room"', '"variant": "primary", "text": "Hold room"'));
  await measured(page, 2);
  let value = await report(page);
  assert.ok(failing(value).includes("one-primary-per-page"), `one-primary-per-page fails: ${failing(value)}`);
  const finding = value.findings.find((item) => item.rule === "one-primary-per-page");
  assert.match(finding.message, /^Page "booking" has 2 primary actions, more than 1: Button.Root "Hold room" at pages\/booking.json:22:5, Button.Root "Book room" at pages\/booking.json:23:5\.$/);
  assert.deepEqual(finding.targets.map((target) => [target.key, target.page, target.line]), [["hold", "booking", 22], ["book", "booking", 23]]);
  await showAllRules(page);
  await page.locator('.rule[data-rule="one-primary-per-page"] .finding').first().click();
  // Both, outlined in every frame of the booking page by their keys in the expanded spec.
  await outlinedInBookingFrames(page, 2);
  for (const scenario of BOOKING_SCENARIOS) {
    for (const view of VIEWS) {
      const boxes = await overlays(page, scenario, view);
      for (const name of ["Hold room", "Book room"]) {
        const [target] = await buttonBoxes(page, scenario, view, name);
        assert.ok(boxes.some((box) => surrounds(box, target)), `${name} is outlined in ${scenario} at ${view}`);
      }
      assert.equal(await page.locator(`.frame-card[data-frame-key="${scenario}@${view}"]`).getAttribute("data-selected"), "");
    }
  }
  assert.equal(await page.getByTestId("finding-outline").textContent(), `Outlined in ${3 * VIEWS.length} frames: Booking, room open (Lantern open); Booking, booked (Lantern booked); Booking, held (Lantern held).`);
  await shot(page, "spec-failing-source-outlined-light");
  await page.locator('.rule[data-rule="one-primary-per-page"]').getByRole("button", { name: "Show in code" }).first().click();
  await page.waitForSelector('[data-testid="code-line"]');
  assert.equal(await page.locator('[data-testid="code-line"]').textContent(), `line ${finding.line}, column ${finding.column}`);
  const marked = (await page.locator('.code-field [data-kind="finding"]').textContent()) ?? "";
  assert.equal(marked, edited.split("\n")[finding.line - 1], "the marked line is the element's line in the spec");
  assert.match(marked, /"(hold|book)": \{ "type": "Button.Root"/);
  await shot(page, "spec-failing-source-light");

  await editFile(page, "pages/booking.json", (text) => text.replace('"variant": "primary", "text": "Hold room"', '"variant": "secondary", "text": "Hold room"').replace('"as": "p", "text": { "$template"', '"as": "h3", "text": { "$template"'));
  await measured(page, 3);
  value = await report(page);
  assert.deepEqual(failing(value), ["heading-structure"]);
  const heading = value.findings.find((item) => item.rule === "heading-structure" && item.scenario === "lantern-open" && item.view === "desktop");
  assert.ok(heading && typeof heading.element === "number", "heading-structure flags lantern-open at desktop, at an element");
  await showAllRules(page);
  await page.locator('.rule[data-rule="heading-structure"] .finding').filter({ hasText: "scenario lantern-open" }).filter({ hasText: "view desktop" }).first().click();
  const frame = (await liveFrame(page, 'lantern-open at desktop'));
  await frame.locator("[data-design-harness-overlay]").waitFor({ state: "attached" });
  const overlay = await frame.locator("[data-design-harness-overlay]").boundingBox();
  const target = await frame.locator("h3", { hasText: "6 seats, Second floor" }).boundingBox();
  assert.ok(overlay && target && overlay.x <= target.x && overlay.y <= target.y && overlay.x + overlay.width >= target.x + target.width, "the outline is drawn around the heading");
  await shot(page, "spec-failing-rendered-light");
});

test("what the catalog refuses is reported by extract and never reaches the frame", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  await editFile(page, "pages/booking.json", (text) =>
    text
      .replace('"variant": "primary", "text": "Book room" }', '"variant": "primary", "text": "Book room", "style": { "display": "none" } }')
      .replace('"alternate": ["hold"]', '"alternate": ["hold", "free"]')
      .replace('"hold": {', '"free": { "type": "Badge.Root", "props": { "text": "Free" }, "children": [] },\n    "hold": {'),
  );
  await measured(page, 2);
  const value = await report(page);
  assert.deepEqual(failing(value), ["extract"]);
  assert.deepEqual(
    value.findings.map((item) => item.message),
    [
      'pages/booking.json: element "free" is a Badge.Root, which is not in the catalog. The catalog has the parts of the inventoried components (Alert, Button, Card, Disclosure, EmptyState, Field, Label, Stack, Text), Page and Layout.',
      `pages/booking.json: element "book" sets "style", a style prop the project excludes ("style" in library.excludedProps): a Button.Root's styling must come from the library's own variants and tokens, not from props that style it directly.`,
    ],
  );
  const frame = (await liveFrame(page, 'lantern-open at desktop'));
  assert.equal(await frame.getByRole("button", { name: "Book room" }).isVisible(), true, "the refused style prop never reached the button");
  assert.equal(await frame.locator("text=Free").count(), 0, "the refused Badge rendered nothing");
});

test("the same spec prototype gives the same report on reload", async ({ browser, base }) => {
  const { page, logs } = await openSpec(browser, base);
  const first = await report(page);
  await page.reload();
  await measured(page, 1);
  assert.deepEqual(await report(page), first);
  // zod, inside json-render, probes for eval to speed itself up; the frame's CSP refuses it and zod falls back. Nothing else is refused.
  const refused = logs.filter((line) => /Content Security Policy|unsafe-eval|EvalError/.test(line));
  console.log(`     frame console lines refused by the CSP: ${refused.length}${refused[0] ? ` (first: ${refused[0].slice(0, 160)})` : ""}`);
});

// ---- the agent and proposals on a spec prototype ---------------------------


function specToastDraft({ failing = 2 } = {}) {
  return {
    id: "booking-toast",
    title: "A toast that confirms a booking",
    reason: "Booking needs a confirmation that does not move the page, and Toast is not in the catalog.",
    states: [{ state: "booked", note: "the toast says the room is booked" }],
    inventory: [{ op: "add-component", name: "Toast" }],
    rules: { add: [TOAST_RULE] },
    examples: {
      pass: [{ name: "one-toast", files: { "pages/booking.json": SPEC_TOASTS(1)(SPEC_BOOKING) } }],
      fail: [failing === 2 ? { name: "two-toasts", files: { "pages/booking.json": SPEC_TOASTS(2)(SPEC_BOOKING) }, flagged_by: { rule: "one-toast-per-page", message: "has 2 Toast.Root" } } : { name: "only-one", files: { "pages/booking.json": SPEC_TOASTS(1)(SPEC_BOOKING) }, flagged_by: { rule: "one-toast-per-page" } }],
    },
  };
}

test("the agent writes specs: the catalog's prompt, a patch the catalog refuses, a patch drawn on the canvas as it streams", async ({ browser, base, api }) => {
  const { page, logs } = await openSpec(browser, base);
  const rename = '{"op":"replace","path":"/elements/heading/props/text","value":"Spaces"}\n{"op":"replace","path":"/elements/intro/props/text","value":"Pick a free space to book or hold."}\n';
  api.script([
    (body) => {
      assert.match(body.system[0].text, /^You build and change a UI prototype in design-harness/);
      assert.match(body.system[0].text, /json-render specs/);
      assert.match(body.system[1].text, /^THE SPEC FORMAT\n/, "the catalog's instructions are the second system block");
      assert.match(body.system[1].text, /\nCOMPONENTS \(\d+\)\n/);
      assert.match(body.system[1].text, /- Button\.Root \{ aria-label\?: string, .*variant\?: "ghost" \| "primary" \| "secondary" \} children; on: press\./);
      assert.ok(body.system[1].text.length < 10000, `the catalog's instructions are ${body.system[1].text.length} characters, not json-render's 25,576`);
      assert.ok(body.tools.some((tool) => tool.name === "list_layouts") && body.tools.some((tool) => tool.name === "insert_layout"));
      assert.doesNotMatch(body.system[1].text, /Toast\.Root/, "Toast is not in the catalog yet");
      assert.ok(body.tools.some((tool) => tool.name === "patch_spec") && !body.tools.some((tool) => tool.name === "write_file"));
      return toolReply("badge", "patch_spec", { path: "pages/rooms.json", patches: '{"op":"add","path":"/elements/page/slots/intro/-","value":"free"}\n{"op":"add","path":"/elements/free","value":{"type":"Badge.Root","props":{"text":"Free"},"children":[]}}' }, "Adding a Free badge.");
    },
    (body) => {
      assert.match(lastMessage(body), /element "free" is a Badge\.Root, which is not in the catalog/, "core's refusal reaches the agent");
      return { ...toolReply("rename", "patch_spec", { path: "pages/rooms.json", patches: rename }, "Badge is not in the catalog; renaming the page instead."), delayMs: 500 };
    },
    (body) => {
      assert.match(lastMessage(body), /with every frame measured: pass\./);
      return textReply("The rooms page is now Spaces; every rule passes.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Call the rooms page Spaces, with a Free badge");
  await page.getByTestId("spec-preview").waitFor({ timeout: 30000 });
  await shot(page, "spec-streaming-light");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await page.getByTestId("spec-preview").waitFor({ state: "detached", timeout: 10000 });
  const reply = page.locator(".chat-reply").last();
  assert.deepEqual(await reply.locator(".chat-tool .chat-tool-name").allTextContents(), ["patch_spec: pages/rooms.json refused", "Patched pages/rooms.json"]);
  assert.deepEqual(await reply.locator(".chat-tool .chat-tool-title").allTextContents(), ["Could not change the rooms page", "Changed the rooms page"]);
  const last = await page.locator(".checks").getAttribute("data-revision");
  // The streamed drafts were drawn in place in the frames, not as revisions: the patch that applied is the only new one.
  assert.equal(last, "2");
  await measured(page, Number(last));
  assert.equal((await (await liveFrame(page, 'rooms-list at desktop')).locator("h1").textContent()).trim(), "Spaces");
  assert.equal((await report(page)).status, "pass");
  assert.equal(await (await liveFrame(page, 'rooms-list at desktop')).getByText("Free", { exact: true }).count(), 0, "the refused badge was never applied");
  assert.ok(logs.every((line) => !line.includes(KEY)), "the key is never logged");
  await shot(page, "spec-chat-light");
});

test("a spec Toast proposal: cannot be accepted while its failing example does not fail", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  await draftByAgent(page, api, specToastDraft({ failing: 1 }));
  assert.match(lastMessage(api.requests.at(-1).body), /refuses it: \[failing-example-passes\]/, "core's refusal reaches the agent");
  assert.equal(await page.locator('.chat-proposal[data-proposal="booking-toast"]').getByTestId("chat-proposal-not-ready").count(), 1);
  await openReview(page, "booking-toast");
  await judged(page);
  assert.equal(await example(page, "one-toast").getAttribute("data-verdict"), "ok");
  assert.equal(await example(page, "only-one").getByTestId("example-detail").textContent(), 'failing example "only-one" is not flagged as it must be: "one-toast-per-page" passed it');
  // The examples show one scenario at a time; frames of the others are measured out of sight and parked, so the page is asked for this one, as a person would.
  await openDetails(page);
  await page.locator(".review").getByRole("combobox", { name: "Scenario" }).selectOption("lantern-open");
  const toast = (await liveFrame(page, "one-toast: lantern-open at desktop")).locator("text=Booked").first();
  await toast.waitFor({ state: "attached" });
  const refusal = page.getByTestId("review-actions").getByTestId("review-refusal");
  await refusal.waitFor({ timeout: 60000 });
  assert.equal(await refusal.getAttribute("data-code"), "failing-example-passes");
  assert.equal(await page.getByTestId("review-actions").getByRole("button", { name: "Accept", exact: true }).isDisabled(), true);
  assert.equal(await reviewStatus(page), "open", "a refused proposal stays as it was");
});

test("a spec Toast proposal accepted when its examples behave: Toast joins the catalog, and the rule flags a fresh spec", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  await draftByAgent(page, api, specToastDraft());
  await openReview(page, "booking-toast");
  await judged(page);
  assert.equal(await example(page, "two-toasts").getAttribute("data-verdict"), "ok");
  await approveAndAdopt(page);
  assert.match(await page.getByTestId("review-rechecked").textContent(), /Every prototype was checked again: all still fine\./);
  await shot(page, "spec-review-adopted-light");

  // The catalog is generated from the inventory, so the agent's next prompt lists Toast's parts.
  api.script([
    (body) => {
      assert.match(body.system[1].text, /- Toast\.Root \{ aria-label\?: string, id\?: string, text\?: string, tone\?: "critical" \| "info" \| "success" \| "warning" \}/);
      assert.doesNotMatch(body.system[1].text, /- Toast\.Region /, "a part a spec cannot render stays out");
      return textReply("Toast is in the catalog now.");
    },
  ]);
  await ask(page, "What can you use now?");
  assert.equal(await turnEnded(page), "done");

  // A fresh spec with two toasts: the catalog takes Toast.Root now, and the adopted rule flags it alone.
  await showAllRules(page);
  await page.waitForSelector('.checks[data-measured] .rule[data-rule="one-toast-per-page"][data-status="pass"]', { timeout: 60000, state: "attached" });
  const revision = Number(await page.locator(".checks").getAttribute("data-revision"));
  await editFile(page, "pages/booking.json", SPEC_TOASTS(2));
  await measured(page, revision + 1);
  const value = await report(page);
  assert.deepEqual(failing(value), ["one-toast-per-page"]);
  assert.match(value.findings[0].message, /^Page "booking" has 2 Toast.Root, more than 1: Toast.Root "Booked" at pages\/booking.json:\d+:5/);
});

// ---- layouts with parameters, the default format, migration ----------------

test("the Nook spec draws each layout instance with its own parameters, and passes every rule, the rendered ones included", async ({ browser, base }) => {
  const { page, errors } = await openSpec(browser, base);
  const value = await report(page);
  assert.equal(value.status, "pass", JSON.stringify(value.findings, null, 1));
  assert.equal(value.rules.length, 30);
  assert.ok(value.rules.every((rule) => rule.status === "pass"), "every rule runs and passes, the six rendered ones included");
  const open = (await liveFrame(page, 'lantern-open at desktop'));
  // The question's id is scoped to its instance, and its label names it, so a screen reader hears the label.
  assert.equal(await open.locator("label").getAttribute("for"), "question/field");
  assert.equal(await open.getByRole("combobox", { name: "How long?" }).count(), 1);
  assert.equal((await open.locator("summary").textContent())?.trim(), "Room details", "the summary is the parameter's default");
  assert.deepEqual(await (await liveFrame(page, 'rooms-list at phone')).getByRole("button").allTextContents(), ["Open Lantern", "Open Harbor"], "the room cards repeat over the list the page gives them");
  assert.deepEqual(errors, []);
});

test("a violation inside a layout instance is flagged and highlighted: the layout's element, the page's use, and the frame", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  // A primary action inside the room details layout: it breaks two rules, and each finding names both places.
  await editFile(page, "layouts/room-details.json", (text) => text.replace('"children": ["summary", "items"]', '"children": ["summary", "items", "go"]').replace('    "item":', '    "go": { "type": "Button.Root", "props": { "text": "Book room" }, "children": [] },\n    "item":'));
  await measured(page, 2);
  let value = await report(page);
  assert.deepEqual(failing(value), ["one-primary-per-page", "primary-outside-disclosure"]);
  const inside = value.findings.find((item) => item.rule === "primary-outside-disclosure");
  assert.deepEqual([inside.file, inside.line, inside.via], ["layouts/room-details.json", 11, [{ layout: "room-details", file: "pages/booking.json", line: 21, column: 5 }]]);
  assert.match(inside.message, /at layouts\/room-details\.json:11:5 \(in layout "room-details" used at pages\/booking\.json:21:5\)/);
  await showAllRules(page);
  const row = page.locator('.rule[data-rule="primary-outside-disclosure"] .finding').first();
  assert.match(await row.locator(".finding-place").textContent(), /layouts\/room-details\.json:11:5 · in room-details used at pages\/booking\.json:21/);
  assert.deepEqual(inside.targets, [{ file: "layouts/room-details.json", line: 11, column: 5, via: inside.via, page: "booking", key: "details/go" }]);
  await row.click();
  // Outlined in every frame of the booking page, by its key under the instance (or, where the disclosure hides it, around the disclosure).
  await outlinedInBookingFrames(page, 1);
  for (const scenario of BOOKING_SCENARIOS) {
    for (const view of VIEWS) {
      const [box] = await overlays(page, scenario, view);
      // In the frame's own coordinates: the action the layout draws, and the disclosure it is in.
      const { go, details } = await (await liveFrame(page, `${scenario} at ${view}`)).locator("details", { hasText: "Room details" }).evaluate((element) => {
        const inner = [...element.querySelectorAll("button")].find((button) => button.textContent?.trim() === "Book room");
        return { go: inner?.getBoundingClientRect().toJSON(), details: element.getBoundingClientRect().toJSON() };
      });
      const drawn = go && (go.width > 0 || go.height > 0) ? go : details;
      assert.ok(box && drawn && surrounds(box, drawn), `the layout's action, or the closed disclosure it is in, is outlined in ${scenario} at ${view}: ${JSON.stringify([box, go, details])}`);
    }
  }
  await shot(page, "layout-finding-outlined-light");
  await page.locator('.rule[data-rule="primary-outside-disclosure"]').getByRole("button", { name: "Show in code" }).first().click();
  await page.getByTestId("instance-places").waitFor();
  assert.equal(await page.locator('[data-testid="code-line"]').textContent(), "line 11, column 5");
  assert.match((await page.locator('.code-field [data-kind="finding"]').textContent()) ?? "", /"go": \{"type":"Button\.Root"|"go": \{ "type": "Button\.Root"/);
  await shot(page, "layout-finding-source-light");
  await page.getByTestId("instance-places").getByRole("button", { name: /Use of layout room-details: pages\/booking\.json:21/ }).click();
  assert.equal(await page.locator('.code-file select, #code-file select').first().inputValue(), "pages/booking.json");
  assert.match((await page.locator('.code-field [data-kind="finding"]').textContent()) ?? "", /"details": \{ "type": "Layout", "props": \{ "id": "room-details"/, "the page's use is the marked line");
  await shot(page, "layout-finding-use-light");

  // Back to legal, then a rendered violation inside the room cards layout: its heading skips a level, and is outlined in its frame.
  await editFile(page, "layouts/room-details.json", (text) => text.replace(', "go"]', "]").replace(/ {4}"go": .*\n/, ""));
  await measured(page, 3);
  assert.equal((await report(page)).status, "pass");
  await editFile(page, "layouts/room-cards.json", (text) => text.replace('"as": "h2"', '"as": "h3"'));
  await measured(page, 4);
  value = await report(page);
  assert.deepEqual(failing(value), ["heading-structure"]);
  await showAllRules(page);
  await page.locator('.rule[data-rule="heading-structure"] .finding').filter({ hasText: "scenario rooms-list" }).filter({ hasText: "view desktop" }).first().click();
  const frame = (await liveFrame(page, 'rooms-list at desktop'));
  await frame.locator("[data-design-harness-overlay]").waitFor({ state: "attached" });
  const overlay = await frame.locator("[data-design-harness-overlay]").boundingBox();
  const target = await frame.locator("h3").first().boundingBox();
  assert.ok(overlay && target && overlay.x <= target.x && overlay.y <= target.y && overlay.x + overlay.width >= target.x + target.width, "the outline is drawn around the card's heading");
  await shot(page, "layout-finding-rendered-light");
});

test("a scripted agent lists the layouts, draws an instance of one, and changes its parameters", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  api.script([
    (body) => {
      assert.ok(["list_layouts", "insert_layout", "set_layout_params"].every((name) => body.tools.some((tool) => tool.name === name)));
      assert.match(body.system[1].text, /\nLAYOUTS\n/);
      return toolReply("list", "list_layouts", {}, "Reading the layouts.");
    },
    (body) => {
      const listed = JSON.parse(lastMessage(body));
      assert.deepEqual(listed.map((layout) => layout.id), ["room-cards", "room-details", "select-question"]);
      assert.equal(listed[0].params.rooms.is, 'a list of records of { "id": text, "name": text, "seats": number }');
      return toolReply("insert", "insert_layout", { path: "pages/rooms.json", into: { element: "page", slot: "body" }, key: "more", layout: "room-cards", params: { rooms: [{ id: "willow", name: "Willow", seats: 4 }] } }, "Drawing a second set of cards.");
    },
    (body) => {
      assert.match(lastMessage(body), /Drew an instance of layout "room-cards" as element "more" in pages\/rooms\.json\./);
      assert.match(lastMessage(body), /with every frame measured: pass\./);
      return toolReply("params", "set_layout_params", { path: "pages/rooms.json", key: "more", set: { rooms: [{ id: "willow", name: "Willow", seats: 4 }, { id: "birch", name: "Birch", seats: 8 }] } }, "Adding Birch.");
    },
    (body) => {
      assert.match(lastMessage(body), /Instance "more" in pages\/rooms\.json: set rooms\./);
      assert.match(lastMessage(body), /with every frame measured: pass\./);
      return textReply("The rooms page now shows Willow and Birch in a second set of cards; every rule passes.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Show Willow and Birch too, in cards of their own");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  const reply = page.locator(".chat-reply").last();
  assert.deepEqual(await reply.locator(".chat-tool .chat-tool-name").allTextContents(), ["Listed 3 layouts", "Drew room-cards in pages/rooms.json", "Changed more's parameters in pages/rooms.json"]);
  const last = Number(await page.locator(".checks").getAttribute("data-revision"));
  await measured(page, last);
  assert.equal((await report(page)).status, "pass");
  assert.deepEqual(await (await liveFrame(page, 'rooms-list at desktop')).getByRole("button").allTextContents(), ["Open Lantern", "Open Harbor", "Open Willow", "Open Birch"]);
  await shot(page, "layout-agent-light");
});

test("the Project view lists the spec prototype's layouts with their parameters and a rendered preview", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  await mainView(page, "Project").click();
  const section = page.getByTestId("project-layouts");
  await section.waitFor();
  assert.deepEqual(await section.locator(".layout-card").evaluateAll((cards) => cards.map((card) => card.getAttribute("data-layout"))), ["room-cards", "room-details", "select-question"]);
  const question = section.locator('.layout-card[data-layout="select-question"]');
  assert.deepEqual(await question.locator("tr[data-param]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-param"))), ["answer", "choices", "hint", "label"]);
  assert.match(await question.locator('tr[data-param="label"]').textContent(), /text.*yes.*e\.g\. "How long\?"/);
  assert.match(await question.textContent(), /Drawn at pages\/booking\.json:20\./);
  await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="layout-preview"] .frame-card')].length === 3 && [...document.querySelectorAll('[data-testid="layout-preview"] .frame-card')].every((card) => card.getAttribute("data-state") === "measured"), null, { timeout: 60000 });
  const preview = (await liveFrame(page, 'select-question preview: layout-preview at desktop'));
  assert.equal(await preview.getByRole("combobox", { name: "How long?" }).count(), 1, "the preview draws the layout with its example values");
  assert.deepEqual(await (await liveFrame(page, 'room-cards preview: layout-preview at desktop')).getByRole("button").allTextContents(), ["Open Lantern", "Open Harbor"]);
  await question.scrollIntoViewIfNeeded();
  await shot(page, "project-layouts-light");
});

test("a new prototype is a spec, with no format to choose, and its agent writes specs", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await page.getByRole("button", { name: "New prototype" }).click();
  const dialog = page.getByRole("dialog", { name: "New prototype" });
  await dialog.waitFor();
  assert.equal(await dialog.getByRole("radio").count(), 0, "there is no format to choose");
  assert.equal(await dialog.getByTestId("new-prototype-unavailable").count(), 0, "Nook's library has a description, so a spec can be made");
  // The dialog fades in; the picture waits for it.
  if (shots) await page.waitForTimeout(400);
  await shot(page, "new-prototype-light");
  await dialog.getByLabel("Name").fill("Checkout");
  await dialog.getByRole("button", { name: "Create" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.getByRole("combobox", { name: "Prototype" }).inputValue(), "checkout");
  assert.equal(await page.getByTestId("prototype-format").count(), 0, "only a TSX prototype is marked");
  await showCode(page, "manifest.json");
  assert.equal(JSON.parse(await page.locator('[data-testid="code-editor"]').inputValue()).format, "spec");
  api.script([
    (body) => {
      assert.match(body.system[0].text, /written as json-render specs/);
      assert.match(body.system[1].text, /^THE SPEC FORMAT/);
      const names = body.tools.map((tool) => tool.name);
      assert.ok(names.includes("write_spec") && names.includes("insert_layout") && !names.includes("write_file") && !names.includes("edit_file"), names.join(", "));
      return textReply("This prototype is empty; tell me what to build.");
    },
  ]);
  await enterKey(page);
  await ask(page, "What is here?");
  assert.equal(await turnEnded(page), "done");
  // It is stored like any prototype: after a reload it is still there, still a spec.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("combobox", { name: "Prototype" }).selectOption("checkout");
  await showCode(page, "manifest.json");
  await eventually(page, async () => JSON.parse(await page.locator('[data-testid="code-editor"]').inputValue()).format, (format) => format === "spec", "the reloaded prototype is still a spec");
});

test("an imported TSX prototype is notice-only: its files read-only, no board and no checks, nothing changes it, it exports as it is, and starts a spec version", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await enterKey(page);
  const tsx = await importWithTsx(page);
  // It loads, in the prototype picker, marked as TSX, and opens first.
  const picker = page.getByRole("combobox", { name: "Prototype" });
  assert.equal(await picker.inputValue(), "booking");
  assert.deepEqual(await picker.locator("option").allTextContents(), ["Booking (TSX, read-only)", "Booking"]);
  assert.equal((await page.getByTestId("prototype-format").textContent()).trim(), "TSX, read-only");
  // The notice says so plainly, with its two ways on, in place of the board.
  const notice = page.getByTestId("tsx-notice");
  assert.match(await notice.textContent(), /^TSX prototypes are no longer edited or checked here.*Booking is written in TSX, which this app no longer reads: it is not drawn on the canvas, no rule checks it, and nothing changes it here/);
  await page.waitForTimeout(500);
  assert.equal(await page.locator(".frame-card").count(), 0, "no frame is drawn");
  assert.equal(await page.locator("iframe").count(), 0, "no frame document exists");
  // The checks say none run, and there is no report.
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.match(await page.getByTestId("checks-tsx").textContent(), /^No checks: TSX prototypes are no longer edited or checked here\./);
  assert.equal(await page.getByTestId("report-json").count(), 0);
  await shot(page, "tsx-notice-light");

  // The code view shows its files and takes no edit.
  await showCode(page, "pages/rooms.tsx");
  const editor = page.locator('[data-testid="code-editor"]');
  assert.equal(await page.getByTestId("code-read-only").textContent(), "Read-only: TSX prototypes are no longer edited or checked here.");
  assert.equal(await editor.isEditable(), false);
  const source = await editor.inputValue();
  assert.equal(source, tsx.files["pages/rooms.tsx"]);
  await editor.focus();
  await page.keyboard.type("x");
  await page.waitForTimeout(500);
  assert.equal(await editor.inputValue(), source);
  // The agent takes no message: the box is disabled, and says why.
  assert.match(await page.getByTestId("chat-read-only").textContent(), /^This prototype is TSX\. TSX prototypes are no longer edited or checked here: the agent writes specs only\./);
  assert.equal(await page.getByRole("textbox", { name: "Message the agent" }).isDisabled(), true);
  // No note is pinned on it: there is no board to pin on, and the shortcut is refused.
  assert.equal(await page.getByTestId("pin-mode").count(), 0);
  await page.locator("body").click({ position: { x: 5, y: 500 } });
  await page.keyboard.press("Control+Alt+N");
  await eventually(page, () => page.getByTestId("notice").textContent().catch(() => ""), (text) => /No notes on a TSX prototype/.test(text), "pin mode is refused, with the reason");
  assert.equal(await page.getByTestId("pin-hint").count(), 0, "pin mode stays off");
  // No variants or picks.
  await mainView(page, "Variants").click();
  assert.match(await page.getByTestId("variants-tsx").textContent(), /This prototype is TSX, which is no longer edited or checked here: it takes no variants and no picks\./);
  await mainView(page, "Canvas").click();
  assert.equal(api.requests.length, 0, "nothing reached the agent");
  assert.equal(await page.locator("iframe").count(), 0, "still no frame");

  // Export code writes its TSX as it is, and says nothing checked it.
  const [download] = await Promise.all([page.waitForEvent("download"), notice.getByRole("button", { name: "Export code" }).click()]);
  assert.equal(download.suggestedFilename(), "nook-booking.zip");
  const entries = unzipSync(readFileSync(await download.path()));
  for (const [path, text] of Object.entries(tsx.files)) assert.equal(strFromU8(entries[`nook-booking/src/prototype/${path}`]), text, `${path} as it is`);
  const readme = strFromU8(entries["nook-booking/README.md"]);
  assert.match(readme, /The prototype was written as TSX, which design-harness no longer reads: its files are here as they were stored, and nothing checked them at export\./);
  assert.doesNotMatch(readme, /Core's checks at export/);

  // Start a spec version: a new, empty spec prototype in the same project, opened, which the agent can build.
  await notice.getByRole("button", { name: "Start a spec version" }).click();
  await eventually(page, () => picker.inputValue(), (value) => value === "booking-spec-2", "the spec version opens");
  assert.deepEqual(await picker.locator("option").allTextContents(), ["Booking (TSX, read-only)", "Booking", "Booking (spec)"]);
  assert.equal(await page.getByTestId("tsx-notice").count(), 0);
  assert.equal(await page.getByTestId("prototype-format").count(), 0);
  assert.equal(await page.getByTestId("chat-read-only").count(), 0);
  assert.equal(await page.getByRole("textbox", { name: "Message the agent" }).isDisabled(), false);
  await showCode(page, "manifest.json");
  assert.deepEqual(JSON.parse(await page.locator('[data-testid="code-editor"]').inputValue()), { format: "spec", pages: [], layouts: [], scenarios: [], flow: { states: [], tasks: [] } });
  // The spec "Booking" still renders and passes after the TSX one was open.
  await picker.selectOption("booking-spec");
  await page.locator('.checks[data-measured]').waitFor({ state: "attached", timeout: 60000 });
  assert.equal((await report(page)).status, "pass");

  // All three are kept: after a reload the TSX prototype is still there, first, and still notice-only.
  await page.waitForTimeout(500);
  await page.reload();
  await page.getByTestId("tsx-notice").waitFor();
  assert.deepEqual(await picker.locator("option").evaluateAll((options) => options.map((option) => option.value)), ["booking", "booking-spec", "booking-spec-2"]);
  assert.equal(await page.locator("iframe").count(), 0);
  assert.deepEqual(errors, []);
});

test("a stored project without a library description gets the bundled one on load, and says so", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  // Make the stored project one from before spec prototypes: its config without library.parts.
  await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("design-harness");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("projects", "readwrite");
          const store = tx.objectStore("projects");
          const get = store.get("nook");
          get.onsuccess = () => {
            const row = get.result;
            delete row.config.library.parts;
            store.put(row);
          };
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error);
        };
      }),
  );
  await page.reload();
  await page.getByTestId("notice").waitFor();
  assert.match(await page.getByTestId("notice").textContent(), /The project was brought up to date.*added the one it ships for @tounsoo\/todae 0\.11\.3 \(203 parts\)/);
  await measured(page, 1);
  const value = await report(page);
  assert.equal(value.status, "pass", `the spec prototype is checked with the description the app added: ${JSON.stringify(value.rules.filter((rule) => rule.status !== "pass").map((rule) => [rule.rule, rule.status, rule.findings.slice(0, 2).map((finding) => finding.message)]))}`);
});

// ---- library versions: every version the app describes is served; one it does not serve says so ----

/** Changes the stored Nook project's library in IndexedDB, as an older app would have left it; the page reloads to read it. */
async function storeLibrary(page, change) {
  await page.evaluate(
    ({ set, remove }) =>
      new Promise((resolve, reject) => {
        const apply = (library) => {
          Object.assign(library, set);
          for (const key of remove) delete library[key];
        };
        const open = indexedDB.open("design-harness");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const tx = open.result.transaction("projects", "readwrite");
          const store = tx.objectStore("projects");
          const get = store.get("nook");
          get.onsuccess = () => {
            const row = get.result;
            apply(row.config.library);
            store.put(row);
          };
          tx.oncomplete = () => resolve(undefined);
          tx.onerror = () => reject(tx.error);
        };
      }),
    { set: change.set ?? {}, remove: change.remove ?? [] },
  );
}

/** The stored Nook project's library, as IndexedDB holds it now. */
async function storedLibrary(page) {
  return page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("design-harness");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction("projects").objectStore("projects").get("nook");
          get.onsuccess = () => resolve({ ...get.result.config.library, parts: Object.keys(get.result.config.library.parts ?? {}).length });
          get.onerror = () => reject(get.error);
        };
      }),
  );
}

/** Nook as Ben's deployed app holds it: stored before the Todae 0.11.3 upgrade, on 0.10.1, and before spec prototypes, with no parts. */
const ON_TODAE_0101 = { set: { version: "0.10.1" }, remove: ["parts"] };

/** Opens Nook stored on Todae 0.10.1, recording which vendor files the app reads. */
async function openOnTodae0101(browser, base, options = {}) {
  const opened = await openApp(browser, base, options);
  await measured(opened.page, 1);
  await storeLibrary(opened.page, ON_TODAE_0101);
  const vendor = [];
  opened.page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.includes("/vendor/")) vendor.push(path.slice(path.indexOf("/vendor/") + "/vendor/".length));
  });
  await opened.page.reload();
  await measured(opened.page, 1);
  return { ...opened, vendor };
}

test("a stored Nook project on Todae 0.10.1 renders with 0.10.1, and passes every rule", async ({ browser, base }) => {
  const { page, context, errors, vendor } = await openOnTodae0101(browser, base);
  assert.match(await page.getByTestId("notice").textContent(), /added the one it ships for @tounsoo\/todae 0\.10\.1 \(203 parts\)/);
  // The spec prototype is checked against the 0.10.1 description the app added, and renders with 0.10.1 too.
  const value = await report(page);
  assert.equal(value.status, "pass", `every rule passes on Todae 0.10.1: ${failing(value)}`);
  assert.equal(await page.locator(".frame-failure").count(), 0, "every frame renders");
  assert.equal(await page.getByTestId("packages-notice").count(), 0, "nothing to say about packages");
  assert.ok(vendor.includes("tounsoo-todae@0.10.1.js") && vendor.includes("tounsoo-todae@0.10.1-dist-todae.css"), `the frames get Todae 0.10.1 and its stylesheet: ${vendor.join(", ")}`);
  assert.ok(!vendor.includes("tounsoo-todae@0.11.3.js"), "and not the app's own 0.11.3");
  await mainView(page, "Project").click();
  assert.equal(await page.getByTestId("library-version-current").textContent(), "Todae 0.10.1");
  assert.deepEqual(errors, []);
  await context.close();
});

test("moving a project from Todae 0.10.1 to 0.11.3 shows the diff first, and moves only on confirm", async ({ browser, base }) => {
  for (const colorScheme of ["light", "dark"]) {
    const { page, context, errors } = await openOnTodae0101(browser, base, { colorScheme });
    await mainView(page, "Project").click();
    const section = page.getByTestId("library-version");
    assert.equal(await section.getByRole("combobox", { name: "Move to" }).inputValue(), "0.11.3");
    await section.getByRole("button", { name: "See what changes in 0.11.3" }).click();
    const plan = page.getByTestId("library-move-plan");
    await plan.waitFor();
    assert.equal(await plan.getAttribute("data-to"), "0.11.3");
    assert.equal(await page.getByTestId("library-move-parts").textContent(), "Parts: 1 changed, 202 the same.");
    assert.match(await plan.locator('tr[data-part="Slider.Root"]').textContent(), /adds .*disabled.*max.*min/);
    assert.match(await page.getByTestId("library-move-roles").textContent(), /^Every role still holds/);
    assert.match(await page.getByTestId("library-move-reports").textContent(), /^No prototype's report changes: core checks all 1 the same on 0\.11\.3\./);
    assert.equal(await plan.locator("tr[data-prototype]").count(), 1, "the seeded project holds one prototype");
    await shot(page, `library-move-plan-${colorScheme}`);
    // Nothing has moved yet.
    assert.equal((await storedLibrary(page)).version, "0.10.1", "the dry run changes nothing");
    if (colorScheme === "dark") {
      assert.deepEqual(errors, []);
      await context.close();
      continue;
    }
    await page.getByTestId("library-move-confirm").click();
    await page.getByTestId("library-moved").waitFor();
    assert.equal(await page.getByTestId("library-version-current").textContent(), "Todae 0.11.3");
    assert.match(await page.getByTestId("library-history").textContent(), /Moved from 0\.10\.1 to 0\.11\.3 by you/);
    await shot(page, "library-moved-light");
    const stored = await eventually(page, () => storedLibrary(page), (library) => library.version === "0.11.3", "the move is saved");
    assert.deepEqual(stored.history.map((entry) => [entry.kind, entry.from, entry.to, entry.by]), [["moved", "0.10.1", "0.11.3", "you"]]);
    assert.equal(stored.parts, 203);
    await mainView(page, "Canvas").click();
    await measured(page, 2);
    assert.equal((await report(page)).status, "pass", "the moved project passes every rule on 0.11.3");
    await page.reload();
    await measured(page, 1);
    assert.equal((await storedLibrary(page)).version, "0.11.3", "and stays moved after a reload");
    assert.deepEqual(errors, []);
    await context.close();
  }
});

test("a version this app does not serve: the canvas says what is missing and offers a move or esm.sh, which loads it by URL", async ({ browser, base }) => {
  // A CDN-shaped origin that has Todae 0.9.0, which this build does not vendor (0.10.1's files stand in for it).
  const cdn = await fakeCdn({ stand: { package: "@tounsoo/todae", version: "0.9.0", as: "0.10.1" } });
  try {
    const { page, context, errors } = await openApp(browser, `${base}?packages-origin=${encodeURIComponent(cdn.origin)}`);
    await measured(page, 1);
    await storeLibrary(page, { set: { version: "0.9.0" } });
    await page.reload();
    await measured(page, 1);
    const notice = page.getByTestId("packages-notice");
    await eventually(page, () => notice.getAttribute("data-state"), (value) => value === "unserved", "the notice says the version is not served");
    assert.ok((await notice.textContent()).includes("This app does not serve Todae 0.9.0"));
    // The versions this deployment serves, as package.json lists them: a library request may add one.
    const served = Object.keys(JSON.parse(readFileSync(join(root, "package.json"), "utf8")).designHarness.libraries["@tounsoo/todae"]).sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
    assert.equal(await page.getByTestId("packages-missing").textContent(), `The project is on @tounsoo/todae 0.9.0. This app serves ${served.join(", ")} of it, so no frame can render until the project loads 0.9.0 from somewhere, or moves.`);
    for (const name of ["Move the project to 0.11.3", "Move the project to 0.10.1", "Load 0.9.0 from esm.sh"]) assert.equal(await notice.getByRole("button", { name }).count(), 1, `the notice offers ${name}`);
    assert.equal(await page.locator(".frame-failure").count(), FRAMES, "every frame says it did not render");
    assert.equal(await page.getByTestId("frame-packages-hint").count(), FRAMES, "and points at the notice");
    assert.equal(cdn.served.length, 0, "nothing loads from esm.sh before a person chooses it");
    await shot(page, "packages-unserved-light");
    await shotDark(page, "packages-unserved-dark");
    // Moving starts with the dry run, in the Project view.
    await notice.getByRole("button", { name: "Move the project to 0.11.3" }).click();
    await page.getByTestId("library-move-plan").waitFor();
    assert.equal(await page.getByTestId("library-move-plan").getAttribute("data-to"), "0.11.3");
    await page.getByRole("button", { name: "Cancel" }).click();
    await mainView(page, "Canvas").click();
    // esm.sh, for this project only, chosen by the person, and shown while it lasts.
    await notice.getByRole("button", { name: "Load 0.9.0 from esm.sh" }).click();
    await measured(page, 2);
    assert.equal((await report(page)).status, "pass", "the project renders from the CDN and passes every rule");
    assert.ok(cdn.served.includes("/@tounsoo/todae@0.9.0?external=react,react-dom") && cdn.served.includes("/@tounsoo/todae@0.9.0/dist/todae.css"), `the frames load 0.9.0 by URL: ${cdn.served.join(", ")}`);
    await eventually(page, () => notice.getAttribute("data-state"), (value) => value === "esm", "the notice says the project loads from esm.sh");
    assert.match(await notice.textContent(), /Todae 0\.9\.0 loads from esm\.sh for this project/);
    const stored = await storedLibrary(page);
    assert.equal(stored.source, "esm.sh");
    assert.deepEqual(stored.history.map((entry) => [entry.kind, entry.source, entry.version]), [["source", "esm.sh", "0.9.0"]]);
    await shot(page, "packages-esm-light");
    await shotDark(page, "packages-esm-dark");
    // It is kept with the project, and undone as plainly.
    await page.reload();
    await measured(page, 1);
    assert.equal(await notice.getAttribute("data-state"), "esm");
    await notice.getByRole("button", { name: "Stop loading from esm.sh" }).click();
    await measured(page, 2);
    await eventually(page, () => notice.getAttribute("data-state"), (value) => value === "unserved", "back to the version not being served");
    assert.equal((await storedLibrary(page)).source, undefined);
    assert.deepEqual(errors, []);
    await context.close();
  } finally {
    await cdn.close();
  }
});

// ---- the workspace's layout: canvas only, panels, the checks in plain words ----

/** Whether the element a locator finds is focused. */
async function focused(locator) {
  return locator.evaluate((element) => element === element.ownerDocument.activeElement);
}

test("canvas only hides the header and both panels, and its button, shortcut and Escape bring them back with focus kept", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  const toggle = page.getByRole("button", { name: /^Canvas only/ });
  assert.equal(await toggle.getAttribute("aria-keyshortcuts"), "Control+. Meta+.");
  const before = await page.locator(".board-area").evaluate((element) => element.clientWidth);

  await toggle.click();
  await page.locator(".shell[data-canvas-only]").waitFor();
  for (const hidden of [page.locator(".shell-header"), page.getByRole("complementary", { name: "Agent chat" }), page.getByRole("complementary", { name: "Checks and code" })]) assert.equal(await hidden.isVisible(), false, "the header and both panels step aside");
  const exit = page.getByRole("button", { name: "Show panels" });
  await becomesFocused(page, exit, "focus moves to the way back");
  assert.equal(await exit.getAttribute("aria-keyshortcuts"), "Escape");
  const bar = page.getByRole("toolbar", { name: "Canvas" });
  assert.match(await bar.textContent(), /^Booking.*Fit \(\d+%\).*Follows the rules.*Show panels/);
  assert.equal(await page.getByRole("combobox", { name: "Zoom" }).isVisible(), true, "zoom stays");
  await eventually(page, () => page.locator(".board-area").evaluate((element) => element.clientWidth), (wider) => wider > before + 400, `the canvas takes the room from ${before}`);
  assert.deepEqual(await page.locator(".frame-card").evaluateAll((cards) => cards.map((card) => card.dataset.state)), Array(FRAMES).fill("measured"), "the frames stay rendered");
  await shot(page, "canvas-only-light");
  await shotDark(page, "canvas-only-dark");

  await page.keyboard.press("Escape");
  await page.locator(".shell:not([data-canvas-only])").waitFor();
  assert.equal(await page.locator(".shell-header").isVisible(), true);
  await becomesFocused(page, toggle, "focus goes back to the toggle");
  await eventually(page, () => toggle.getAttribute("aria-pressed"), (value) => value === "false", "the toggle is no longer pressed");

  await page.keyboard.press("Control+.");
  await page.locator(".shell[data-canvas-only]").waitFor();
  await becomesFocused(page, exit, "the shortcut moves focus to the way back");
  await page.keyboard.press("Control+.");
  await page.locator(".shell:not([data-canvas-only])").waitFor();
  await page.keyboard.press("Control+.");
  await exit.click();
  await page.locator(".shell:not([data-canvas-only])").waitFor();
  await becomesFocused(page, toggle, "Show panels moves focus back to the toggle");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the chat and the checks panels collapse and come back, and keep their state and width across a reload", async ({ browser, base }) => {
  const { page, context } = await openApp(browser, base);
  await measured(page, 1);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const side = page.getByRole("complementary", { name: "Checks and code" });
  const chatToggle = page.getByRole("button", { name: /^Chat \(/ });
  const sideToggle = page.getByRole("button", { name: /^Checks and code \(/ });
  assert.deepEqual([await chatToggle.getAttribute("aria-expanded"), await sideToggle.getAttribute("aria-expanded")], ["true", "true"]);
  assert.equal(await sideToggle.getAttribute("aria-keyshortcuts"), "Control+Alt+B Meta+Alt+B");

  await sideToggle.click();
  await side.waitFor({ state: "hidden" });
  await eventually(page, () => sideToggle.getAttribute("aria-expanded"), (value) => value === "false", "the checks toggle says the panel is closed");
  await shot(page, "side-collapsed-light");
  await shotDark(page, "side-collapsed-dark");
  await page.keyboard.press("Control+B");
  await chat.waitFor({ state: "hidden" });
  await eventually(page, () => chatToggle.getAttribute("aria-expanded"), (value) => value === "false", "the chat toggle says the panel is closed");
  await eventually(page, async () => JSON.parse(await page.evaluate(() => localStorage.getItem("design-harness.panels"))), (stored) => stored?.chat.open === false && stored?.side.open === false, "both panels are stored as closed");

  await page.reload();
  await measured(page, 1);
  assert.equal(await chat.isVisible(), false, "the chat stays closed after a reload");
  assert.equal(await side.isVisible(), false, "the checks stay closed after a reload");
  assert.equal(await (await page.getByTestId("report-status")).textContent(), "pass", "a closed panel still holds core's report");

  await page.keyboard.press("Control+Alt+B");
  await side.waitFor();
  await chatToggle.click();
  await chat.waitFor();
  // The handle resizes with the keys: each arrow moves it 16px.
  const handle = page.getByRole("separator", { name: "Resize the chat" });
  const width = Number(await handle.getAttribute("aria-valuenow"));
  await handle.focus();
  await page.keyboard.press("ArrowRight");
  await page.keyboard.press("ArrowRight");
  await eventually(page, async () => Number(await handle.getAttribute("aria-valuenow")), (value) => value === width + 32, `the chat widens from ${width} by 32 px`);
  await page.getByRole("button", { name: "Hide checks and code" }).click();
  await side.waitFor({ state: "hidden" });
  await page.reload();
  await measured(page, 1);
  assert.equal(Number(await page.getByRole("separator", { name: "Resize the chat" }).getAttribute("aria-valuenow")), width + 32, "the chat keeps its width");
  assert.equal(await chat.isVisible(), true);
  assert.equal(await side.isVisible(), false);
  await page.getByRole("button", { name: "Hide the chat" }).click();
  await chat.waitFor({ state: "hidden" });

  await context.close();

  // Storage that throws leaves the panels working for the visit.
  const blocked = await browser.newContext({ viewport: { width: 1600, height: 1000 } });
  await blocked.addInitScript(() => Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } }));
  const other = await blocked.newPage();
  const errors = [];
  other.on("pageerror", (error) => errors.push(error.message));
  await other.goto(base);
  await measured(other, 1);
  await other.getByRole("button", { name: /^Checks and code \(/ }).click();
  await other.getByRole("complementary", { name: "Checks and code" }).waitFor({ state: "hidden" });
  assert.deepEqual(errors, []);
  await blocked.close();
});

// ---- the shell at phone, tablet and laptop widths ----

/**
 * The header's parts, each with its box: every control and name it shows,
 * outermost only (a tab's count badge is part of its tab).
 */
async function headerParts(page) {
  return page.locator(".shell-header").evaluate((header) => {
    const shown = (element) => {
      const style = element.ownerDocument.defaultView.getComputedStyle(element);
      const box = element.getBoundingClientRect();
      return style.visibility !== "hidden" && style.display !== "none" && box.width > 0 && box.height > 0;
    };
    const found = [...header.querySelectorAll('button, select, [role="tab"], .shell-mark, .shell-project, .shell-prototype-name, [data-testid="prototype-format"]')].filter(shown);
    return found
      .filter((element) => !found.some((other) => other !== element && other.contains(element)))
      .map((element) => {
        const box = element.getBoundingClientRect();
        return { name: element.getAttribute("aria-label") ?? (element.textContent.trim() || element.className), control: element.matches('button, select, [role="tab"]'), x: box.x, y: box.y, width: box.width, height: box.height };
      });
  });
}

/** Fails when two of the header's parts overlap, one leaves the window, or a control is under 24 by 24 CSS px. */
async function headerIsLaidOut(page, where) {
  const parts = await headerParts(page);
  const wide = await page.evaluate(() => window.innerWidth);
  for (const part of parts) {
    assert.ok(part.x >= 0 && part.x + part.width <= wide + 0.5, `${where}: "${part.name}" is inside the window: ${JSON.stringify(part)}`);
    if (part.control) assert.ok(part.width >= 24 && part.height >= 24, `${where}: "${part.name}" is at least 24 by 24 CSS px: ${JSON.stringify(part)}`);
  }
  for (const [index, a] of parts.entries()) {
    for (const b of parts.slice(index + 1)) {
      const apart = a.x + a.width <= b.x + 0.5 || b.x + b.width <= a.x + 0.5 || a.y + a.height <= b.y + 0.5 || b.y + b.height <= a.y + 0.5;
      assert.ok(apart, `${where}: "${a.name}" and "${b.name}" do not overlap: ${JSON.stringify([a, b])}`);
    }
  }
  return parts;
}

/** Fails when the page scrolls sideways. */
async function noSidewaysScroll(page, where) {
  const sizes = await page.evaluate(() => ({ window: window.innerWidth, page: document.documentElement.scrollWidth, body: document.body.scrollWidth }));
  assert.ok(sizes.page <= sizes.window && sizes.body <= sizes.window, `${where}: the page does not scroll sideways: ${JSON.stringify(sizes)}`);
}

const storedPanels = async (page) => JSON.parse(await page.evaluate(() => localStorage.getItem("design-harness.panels")));

test("at phone width the header's parts do not overlap, the page does not scroll sideways, every header action is reachable, and the chat and the checks open and close one at a time", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base, { viewport: { width: 390, height: 844 } });
  await measured(page, 1);
  await page.locator('.shell[data-width="phone"]').waitFor();
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const side = page.getByRole("complementary", { name: "Checks and code" });
  const main = page.getByRole("main");
  const chatToggle = page.getByRole("button", { name: /^Chat \(/ });
  const sideToggle = page.getByRole("button", { name: /^Checks and code \(/ });
  const more = page.getByRole("button", { name: "More actions" });
  const menu = page.getByRole("menu");

  // The canvas first: no panel covers it, and the header is laid out in the window.
  assert.deepEqual([await main.isVisible(), await chat.isVisible(), await side.isVisible()], [true, false, false], "a phone opens on the canvas");
  assert.deepEqual([await chatToggle.getAttribute("aria-expanded"), await sideToggle.getAttribute("aria-expanded")], ["false", "false"]);
  const parts = await headerIsLaidOut(page, "phone");
  for (const name of ["Canvas", "Variants", "Project", "Proposals"]) assert.ok(parts.some((part) => part.name === name), `the ${name} tab is in the header`);
  // The seed holds one prototype, so the header names it where a picker would be.
  assert.equal(await page.locator(".shell-prototype-name").isVisible(), true, "the prototype's name stays");
  await noSidewaysScroll(page, "phone");
  assert.deepEqual(await page.locator(".frame-card").evaluateAll((cards) => cards.map((card) => card.dataset.state)), Array(FRAMES).fill("measured"), "every frame is measured at phone width");

  // By keyboard: the first stops are the skip link and the chat's toggle, each with a focus ring.
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await becomesFocused(page, chatToggle, "the second Tab stop is the chat's toggle");
  const ring = await chatToggle.evaluate((element) => {
    const style = element.ownerDocument.defaultView.getComputedStyle(element);
    return { visible: element.matches(":focus-visible"), outline: style.outlineStyle, shadow: style.boxShadow };
  });
  assert.ok(ring.visible && (ring.outline !== "none" || ring.shadow !== "none"), `the focused toggle shows a ring: ${JSON.stringify(ring)}`);

  // Every secondary action is in the More menu, by keyboard too.
  await more.focus();
  await page.keyboard.press("Enter");
  await menu.waitFor();
  assert.deepEqual(await menu.getByRole("menuitem").evaluateAll((items) => items.map((item) => item.textContent.replace(/\s+/g, " ").trim().replace(/ (Ctrl\+|⌘)\.$/, ""))), ["New prototype", "New project", "Export", "Import", "Export code", "Canvas only"]);
  for (const item of await menu.getByRole("menuitem").evaluateAll((items) => items.map((element) => element.getBoundingClientRect().toJSON()))) assert.ok(item.width >= 24 && item.height >= 24 && item.x >= 0 && item.x + item.width <= 390, `a menu item is a target inside the window: ${JSON.stringify(item)}`);
  await shot(page, "phone-menu-light");
  await page.keyboard.press("Escape");
  await menu.waitFor({ state: "hidden" });
  await becomesFocused(page, more, "Escape gives focus back to the menu's button");

  const choose = async (name) => {
    await more.click();
    await menu.getByRole("menuitem", { name, exact: typeof name === "string" }).click();
  };
  await choose("New prototype");
  const dialog = page.getByRole("dialog", { name: "New prototype" });
  await dialog.waitFor();
  const dialogBox = await dialog.boundingBox();
  assert.ok(dialogBox.x >= 0 && dialogBox.x + dialogBox.width <= 390, `the dialog fits the window: ${JSON.stringify(dialogBox)}`);
  await dialog.getByRole("button", { name: "Cancel" }).click();
  await dialog.waitFor({ state: "hidden" });
  const [download] = await Promise.all([page.waitForEvent("download"), choose("Export")]);
  assert.equal(download.suggestedFilename(), "nook.design-harness.json");
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), choose("Import")]);
  assert.equal(chooser.isMultiple(), false);
  const [code] = await Promise.all([page.waitForEvent("download"), choose("Export code")]);
  assert.match(code.suggestedFilename(), /\.zip$/);
  await choose("New project");
  await page.getByLabel("Product name").waitFor();
  await page.locator(".wizard-cancel").click();
  await measured(page, 1);

  // Canvas only, from the menu and from its shortcut; focus comes back to the menu's button.
  await choose(/^Canvas only/);
  await page.locator(".shell[data-canvas-only]").waitFor();
  const exit = page.getByRole("button", { name: "Show panels" });
  await becomesFocused(page, exit, "focus moves to the way back");
  assert.equal(await page.locator(".shell-header").isVisible(), false);
  const bar = await page.getByRole("toolbar", { name: "Canvas" }).boundingBox();
  const firstHeading = await page.locator(".board-area").boundingBox();
  assert.ok(bar.x >= 0 && bar.x + bar.width <= 390 && bar.y + bar.height <= firstHeading.y + 0.5, `the canvas-only bar sits above the board, inside the window: ${JSON.stringify([bar, firstHeading])}`);
  await noSidewaysScroll(page, "phone, canvas only");
  await shot(page, "phone-canvas-only-light");
  await page.keyboard.press("Escape");
  await page.locator(".shell:not([data-canvas-only])").waitFor();
  await becomesFocused(page, more, "focus goes back to the menu's button");
  await page.keyboard.press("Control+.");
  await page.locator(".shell[data-canvas-only]").waitFor();
  await page.keyboard.press("Control+.");
  await page.locator(".shell:not([data-canvas-only])").waitFor();

  // The chat takes the whole width in place of the canvas, and its toggle, its own button and its shortcut close it.
  await chatToggle.click();
  await chat.waitFor();
  await eventually(page, () => chatToggle.getAttribute("aria-expanded"), (value) => value === "true", "the chat toggle says the panel is open");
  await eventually(page, async () => (await chat.boundingBox())?.width, (width) => width === 390, "the chat takes the whole width");
  assert.equal(await main.isVisible(), false, "the canvas steps aside for the chat");
  await headerIsLaidOut(page, "phone, chat open");
  await noSidewaysScroll(page, "phone, chat open");
  await shot(page, "phone-chat-light");
  await shotDark(page, "phone-chat-dark");
  await page.getByRole("button", { name: "Hide the chat" }).click();
  await chat.waitFor({ state: "hidden" });
  await main.waitFor();
  await page.keyboard.press("Control+B");
  await chat.waitFor();
  await chatToggle.click();
  await chat.waitFor({ state: "hidden" });
  await eventually(page, () => chatToggle.getAttribute("aria-expanded"), (value) => value === "false", "the chat toggle says the panel is closed");

  // The checks and code the same way; opening one panel puts the other away.
  await sideToggle.click();
  await side.waitFor();
  await eventually(page, async () => (await side.boundingBox())?.width, (width) => width === 390, "the checks take the whole width");
  assert.equal(await main.isVisible(), false, "the canvas steps aside for the checks");
  assert.equal(await page.getByTestId("report-status").textContent(), "pass");
  await noSidewaysScroll(page, "phone, checks open");
  await shot(page, "phone-checks-light");
  await page.getByRole("tab", { name: "Code" }).click();
  await page.getByTestId("code-editor").waitFor();
  await noSidewaysScroll(page, "phone, code open");
  await page.keyboard.press("Control+B");
  await chat.waitFor();
  await side.waitFor({ state: "hidden" });
  await page.keyboard.press("Control+Alt+B");
  await side.waitFor();
  await chat.waitFor({ state: "hidden" });
  await page.getByRole("button", { name: "Hide checks and code" }).click();
  await side.waitFor({ state: "hidden" });
  await main.waitFor();

  // A view's tab brings the main view forward from under a panel, the tab already chosen included.
  await chatToggle.click();
  await chat.waitFor();
  await mainView(page, "Project").click();
  await page.getByRole("heading", { name: "What a prototype can build with" }).waitFor();
  assert.equal(await chat.isVisible(), false, "the Project tab puts the chat away");
  await noSidewaysScroll(page, "phone, Project");
  await sideToggle.click();
  await side.waitFor();
  await mainView(page, "Project").click();
  await side.waitFor({ state: "hidden" });
  await mainView(page, "Canvas").click();
  assert.deepEqual(await storedPanels(page), { chat: { open: true, width: 360 }, side: { open: true, width: 400 } }, "what a phone shows leaves the stored panels alone");

  // With a second project the header also holds the project picker, and still nothing overlaps.
  await importTally(page);
  await page.locator('.shell[data-width="phone"]').waitFor();
  assert.equal(await page.getByRole("combobox", { name: "Project" }).isVisible(), true, "the project picker shows with the second project");
  await headerIsLaidOut(page, "phone, two projects");
  await noSidewaysScroll(page, "phone, two projects");
  await shot(page, "phone-two-projects-light");
  await shotDark(page, "phone-two-projects-dark");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the shell follows the window: every action in the header and both panels at 1600, one panel beside the canvas on a tablet, a menu on a laptop, and the desktop back as it was", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  const chat = page.getByRole("complementary", { name: "Agent chat" });
  const side = page.getByRole("complementary", { name: "Checks and code" });
  const main = page.getByRole("main");
  const more = page.getByRole("button", { name: "More actions" });
  const direct = ["New prototype", "New project", "Export", "Import", "Export code"];

  /** What the tests before this one rely on at the runner's default size. */
  const desktop = async (where) => {
    await page.locator('.shell[data-width="desktop"]').waitFor();
    assert.equal(await more.count(), 0, `${where}: no menu, every action is in the header`);
    for (const name of [...direct, /^Canvas only/, /^Chat \(/, /^Checks and code \(/]) assert.equal(await page.locator(".shell-header").getByRole("button", { name, exact: typeof name === "string" }).isVisible(), true, `${where}: ${name} is a button in the header`);
    assert.equal(await page.getByTestId("export-code").evaluate((element) => element.tagName), "BUTTON");
    const parts = await headerIsLaidOut(page, where);
    const middles = parts.map((part) => part.y + part.height / 2);
    assert.ok(Math.max(...middles) - Math.min(...middles) <= 4, `${where}: the header is one row: ${JSON.stringify(parts)}`);
    await eventually(page, async () => [await chat.boundingBox(), await main.boundingBox(), await side.boundingBox()], ([a, b, c]) => a !== null && b !== null && c !== null && a.width === 360 && c.width === 400 && a.x + a.width <= b.x && b.x + b.width <= c.x && c.x + c.width === 1600, `${where}: the chat, the canvas and the checks sit side by side at their widths`);
    await noSidewaysScroll(page, where);
  };
  await desktop("1600 wide");

  // A laptop keeps every pane and one header row, with the secondary actions in the menu.
  await page.setViewportSize({ width: 1100, height: 800 });
  await page.locator('.shell[data-width="laptop"]').waitFor();
  assert.deepEqual([await chat.isVisible(), await main.isVisible(), await side.isVisible()], [true, true, true]);
  const laptop = await headerIsLaidOut(page, "laptop");
  const rows = laptop.map((part) => part.y + part.height / 2);
  assert.ok(Math.max(...rows) - Math.min(...rows) <= 4, `a laptop's header is one row: ${JSON.stringify(laptop)}`);
  assert.equal(await page.getByRole("button", { name: /^Canvas only/ }).isVisible(), true);
  await more.click();
  assert.deepEqual(await page.getByRole("menu").getByRole("menuitem").allTextContents(), direct);
  await page.keyboard.press("Escape");
  await noSidewaysScroll(page, "laptop");

  // A tablet has room for the canvas and one panel: opening the other swaps them.
  await page.setViewportSize({ width: 768, height: 1024 });
  await page.locator('.shell[data-width="tablet"]').waitFor();
  await eventually(page, async () => [await chat.isVisible(), await main.isVisible(), await side.isVisible()], (shown) => shown.join() === "false,true,false", "a window narrowed to a tablet shows the canvas alone until a panel is asked for");
  await headerIsLaidOut(page, "tablet");
  await page.keyboard.press("Control+B");
  await chat.waitFor();
  assert.equal(await main.isVisible(), true, "the canvas stays beside the chat");
  // Enter on the handle still closes and opens the panel.
  const handle = page.getByRole("separator", { name: "Resize the chat" });
  await handle.focus();
  await page.keyboard.press("Enter");
  await chat.waitFor({ state: "hidden" });
  await page.keyboard.press("Enter");
  await chat.waitFor();
  await page.getByRole("button", { name: /^Checks and code \(/ }).click();
  await side.waitFor();
  await chat.waitFor({ state: "hidden" });
  const [canvasBox, sideBox] = [await main.boundingBox(), await side.boundingBox()];
  assert.ok(canvasBox.width >= 320 && canvasBox.x + canvasBox.width <= sideBox.x && sideBox.x + sideBox.width === 768, `the canvas and the checks share a tablet: ${JSON.stringify([canvasBox, sideBox])}`);
  await headerIsLaidOut(page, "tablet, checks open");
  await noSidewaysScroll(page, "tablet");
  await shot(page, "tablet-checks-light");
  await shotDark(page, "tablet-checks-dark");
  // Canvas only is still a button here, and gets focus back.
  const toggle = page.getByRole("button", { name: /^Canvas only/ });
  await toggle.click();
  await page.locator(".shell[data-canvas-only]").waitFor();
  const [tabletBar, tabletBoard] = [await page.getByRole("toolbar", { name: "Canvas" }).boundingBox(), await page.locator(".board-area").boundingBox()];
  assert.ok(tabletBar.x >= 0 && tabletBar.x + tabletBar.width <= 768 && tabletBar.y + tabletBar.height <= tabletBoard.y + 0.5, `the canvas-only bar sits above the board on a tablet: ${JSON.stringify([tabletBar, tabletBoard])}`);
  await page.keyboard.press("Escape");
  await page.locator(".shell:not([data-canvas-only])").waitFor();
  await becomesFocused(page, toggle, "focus goes back to the toggle");
  await page.getByRole("button", { name: "Hide checks and code" }).click();
  await side.waitFor({ state: "hidden" });

  // Back at 1600 the stored panels show again, untouched by the narrower visits.
  await page.setViewportSize({ width: 1600, height: 1000 });
  await desktop("back at 1600");
  assert.deepEqual(await storedPanels(page), { chat: { open: true, width: 360 }, side: { open: true, width: 400 } });
  assert.deepEqual(errors, []);
  await context.close();
});

test("the checks lead with plain words: a summary, each thing to fix with core's message beside it, Show me, and the detail one step away", async ({ browser, base }) => {
  // On Tally: a spec on Todae cannot draw an undersized control, and the rendered finding here is one.
  const { page, context } = await openTally(browser, base);
  assert.equal(await page.getByTestId("checks-headline").textContent(), "Everything follows the project's rules");
  assert.equal(await page.locator(".fix").count(), 0);
  assert.equal(await page.getByTestId("checks-details").evaluate((element) => element.open), false, "the rule list sits behind Details");

  const edited = await editFile(page, "pages/expense.json", (text) => TALLY_UNDERSIZED(text.replace('"variant": "outline", "color": "violet", "text": "Save draft"', '"variant": "filled", "color": "violet", "text": "Save draft"')));
  await measured(page, 2);
  const value = await report(page);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await page.getByTestId("checks-headline").textContent(), `${failing(value).length} things to fix`);
  assert.deepEqual(await page.locator(".fix").evaluateAll((items) => items.map((item) => item.dataset.rule)), failing(value), "one thing to fix per failing rule, in core's order");

  const primary = page.locator('.fix[data-rule="one-primary-per-page"]');
  const finding = value.findings.find((item) => item.rule === "one-primary-per-page");
  assert.equal(await primary.getByTestId("fix-lead").textContent(), "A page holds at most one primary action.", "the rule's plain words lead");
  assert.equal(await primary.getByTestId("fix-message").textContent(), finding.message, "core's message stays beside them, word for word");
  // A count against its cap is two numbers the message already says: core still carries the evidence, and the card draws no figure above the words.
  assert.equal(finding.evidence.kind, "count-vs-cap");
  assert.equal(await primary.getByTestId("evidence").count(), 0, "no figure for a count");
  assert.equal(await primary.locator(".pip").count(), 0);
  assert.equal(await primary.getByTestId("fix-lead").evaluate((lead) => lead.nextElementSibling?.getAttribute("data-testid")), "fix-message", "the message follows the lead with nothing between");
  const details = primary.locator(".fix-details");
  assert.equal(await details.evaluate((element) => element.open), false);
  assert.match(await details.textContent(), /Ruleone-primary-per-page \(count\)/, "the rule's id and type are in its details");
  // Show me outlines both primary actions in every frame that draws them, and the card says where.
  await primary.getByRole("button", { name: "Show me" }).click();
  await (await liveFrame(page, 'lunch-open at desktop')).locator("[data-design-harness-overlay]").first().waitFor({ state: "attached" });
  await eventually(page, () => primary.getByTestId("fix-outline").textContent(), (text) => text === `Outlined in ${3 * TALLY_VIEWS.length} frames: Expense, expense open (Lunch open); Expense, submitted (Lunch submitted); Expense, saved (Lunch saved).`, "the card says where both actions are outlined");
  await eventually(page, () => page.locator(".frame-card[data-selected]").count(), (count) => count === 3 * TALLY_VIEWS.length, "the frames that draw them are selected");
  // Show in code, one click away, marks the line.
  await primary.getByTestId("show-in-code").click();
  await page.waitForSelector('[data-testid="code-line"]');
  await eventually(page, () => page.locator('[data-testid="code-line"]').textContent(), (text) => text === `line ${finding.line}, column ${finding.column}`, "the code view names the finding's line");
  await eventually(page, async () => (await page.locator('.code-field [data-kind="finding"]').textContent()) ?? "", (text) => text === edited.split("\n")[finding.line - 1], "Show in code marks the line");

  await page.getByRole("tab", { name: /Checks/ }).click();
  const target = page.locator('.fix[data-rule="target-size"]');
  assert.equal(await target.getByTestId("fix-lead").textContent(), "Every control meets 24 px or the WCAG 2.5.8 spacing exception.", "a cap reads as its value");
  await target.getByRole("button", { name: "Show Lunch open — desktop", exact: true }).click();
  const frame = (await liveFrame(page, 'lunch-open at desktop'));
  // The two outlines Show me drew for the primary actions give way to this one finding's outline.
  const overlays = frame.locator("[data-design-harness-overlay]");
  for (let tries = 0; (await overlays.count()) !== 1; tries += 1) {
    assert.ok(tries < 100, `the frame should end with one outline, not ${await overlays.count()}`);
    await page.waitForTimeout(50);
  }
  await eventually(page, () => page.locator('.frame-card[data-frame-key="lunch-open@desktop"]').getAttribute("data-selected"), (value) => value === "", "the frame shown is selected");
  const shown = value.findings.find((item) => item.rule === "target-size" && item.scenario === "lunch-open" && item.view === "desktop");
  await eventually(page, () => target.getByTestId("fix-message").textContent(), (text) => text === shown.message, "the message is the one of the place shown");
  await eventually(page, () => target.getByRole("button", { name: "Show me" }).getAttribute("aria-pressed"), (value) => value === "true", "Show me is pressed while its finding is shown");
  await shot(page, "checks-plain-light");
  await shotDark(page, "checks-plain-dark");

  await primary.getByRole("button", { name: "Ask the agent to fix" }).click();
  const box = page.getByRole("textbox", { name: "Message the agent" });
  // The chat box is filled a tick after the press.
  const asked = await eventually(page, () => box.inputValue(), (text) => text !== "", "the chat box is filled with a message asking for the fix");
  assert.match(asked, /^Please fix this so the prototype follows the project's rules\.\n\nThe check "one-primary-per-page" says: Page "expense" has 2 primary actions/);
  await becomesFocused(page, page.getByLabel("Your Anthropic API key"), "without a key, the key comes first");

  await showAllRules(page);
  assert.equal(await page.getByTestId("report-status").textContent(), "fail");
  assert.equal(await page.locator('.rule[data-rule="one-primary-per-page"] .finding .finding-message').first().textContent(), finding.message);
  await context.close();
});

// ---- variants and code export ----------------------------------------------

const BOOKING_SPEC = JSON.parse(SPEC_BOOKING);
const copy = (value) => JSON.parse(JSON.stringify(value));

/** Three whole booking pages: A asks "For how long?", B leads its facts with the floor, C makes Hold room primary too, which breaks one-primary-per-page. */
function threeVariants() {
  const asks = copy(BOOKING_SPEC);
  asks.elements.question.props.label = "For how long?";
  const floor = copy(BOOKING_SPEC);
  floor.elements.seats.props.text = { $template: "${/room/floor}, ${/room/seats} seats" };
  const twoPrimaries = copy(BOOKING_SPEC);
  twoPrimaries.elements.hold.props.variant = "primary";
  return [
    { note: "Asks for how long", spec: asks },
    { note: "Leads with the floor", spec: floor },
    { note: "Both actions primary", spec: twoPrimaries },
  ];
}

/** The agent, scripted, offers the three variants of the booking page. */
async function offerVariants(page, api) {
  api.script([
    (body) => {
      assert.ok(["propose_variants", "revise_variant", "list_variants"].every((name) => body.tools.some((tool) => tool.name === name)), "the spec agent has the variant tools");
      assert.equal(body.tools.some((tool) => /pick|apply/.test(tool.name)), false, "and none that picks");
      return toolReply("variants", "propose_variants", { page: "booking", variants: threeVariants() }, "Three ways the booking page could go.");
    },
    (body) => {
      assert.match(lastMessage(body), /Kept 3 variants of page "booking" beside the prototype, which is unchanged/);
      assert.match(lastMessage(body), /Variant C \(id "c"\): Both actions primary\. Core fails one-primary-per-page/);
      return textReply("Three variants are on the Variants tab: A asks for how long, B leads with the floor, C makes both actions primary.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Give me three variants of the booking page");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
}

/** Waits until a variant's card has core's verdict on its measured frames, and returns it. */
async function standing(page, id, expected) {
  const card = page.locator(`.variant-card[data-variant="${id}"]`);
  try {
    await page.waitForFunction(([selector, wanted]) => document.querySelector(selector)?.getAttribute("data-standing") === wanted, [`.variant-card[data-variant="${id}"]`, expected], { timeout: 90000 });
  } catch {
    // Say what the card held instead: its standing, its frames' states and its words.
    const held = await card.evaluate((element) => ({ standing: element.getAttribute("data-standing"), frames: [...element.querySelectorAll(".frame-card")].map((frame) => `${frame.dataset.frameKey}=${frame.dataset.state}`), text: element.textContent.slice(0, 600) })).catch(() => null);
    assert.fail(`variant ${id} never stood as ${expected}: ${JSON.stringify(held)}`);
  }
  return card;
}

const pickRadio = (page, slot, label) => page.locator(`[data-testid="variants-picks"] tr[data-slot="${slot}"]`).getByRole("radio", { name: label, exact: true });

test("a scripted agent offers three variants: side by side in measured frames, each with core's report; the failing one cannot be picked until the agent fixes it", async ({ browser, base, api }) => {
  const { page, errors } = await openSpec(browser, base);
  const before = await report(page);
  await offerVariants(page, api);
  assert.equal(await page.locator(".chat-variants").getAttribute("data-variants"), "a b c");
  assert.equal(await page.getByTestId("variant-count").textContent(), "3");
  assert.equal(await page.locator(".checks").getAttribute("data-revision"), "1", "offering variants changes no revision");
  await page.getByRole("button", { name: "Compare variants" }).click();
  await standing(page, "current", "pass");
  await standing(page, "a", "pass");
  await standing(page, "b", "pass");
  const failing = await standing(page, "c", "fail");
  assert.deepEqual(await page.locator(".variant-card").evaluateAll((cards) => cards.map((card) => card.dataset.variant)), ["current", "a", "b", "c"], "the page as it is, then each variant, side by side");
  // Every scenario and view is measured; the scenario picked is shown.
  for (const id of ["a", "b", "c"]) {
    const frames = page.locator(`.variant-card[data-variant="${id}"] .frame-card`);
    assert.equal(await frames.count(), FRAMES, `${id}: 4 scenarios × 4 views, measured`);
    assert.deepEqual(await frames.evaluateAll((cards) => cards.filter((card) => !card.hasAttribute("data-hidden")).map((card) => card.dataset.frameKey)), VIEWS.map((view) => `lantern-open@${view}`));
    assert.equal(await page.locator(`.variant-card[data-variant="${id}"] .frame-card[data-state="measured"]`).count(), FRAMES);
  }
  // Four sources at 16 frames each, and the board's 16 under the view: measured, but no more than 24 live documents at once.
  const live = await page.locator("iframe").count();
  assert.ok(live <= 24, `at most 24 live frames, not one per frame: ${live}`);
  // Every view of a source side by side, as the board lays a scenario out.
  const [desktop, phone] = await Promise.all(VIEWS.map((view) => page.locator(`.variant-card[data-variant="a"] .frame-card[data-frame-key="lantern-open@${view}"]`).boundingBox()));
  assert.ok(desktop.x + desktop.width <= phone.x && Math.abs(desktop.y - phone.y) < 2, `the phone view sits beside the desktop view: ${JSON.stringify([desktop, phone])}`);
  const askFrame = (await liveFrame(page, 'Variant A: lantern-open at desktop'));
  assert.equal((await askFrame.locator("label").first().textContent()).trim(), "For how long?");
  assert.equal((await (await liveFrame(page, 'Current: lantern-open at desktop')).locator("label").first().textContent()).trim(), "How long?");
  // C fails in core's words, and its report is core's whole report, measured.
  const message = (await failing.locator('[data-rule="one-primary-per-page"] [data-testid="variant-finding"]').first().textContent()).trim();
  assert.match(message, /^Page "booking" has 2 primary actions, more than 1/);
  assert.match(await page.locator('.variant-card[data-variant="a"] [data-testid="variant-report"]').textContent(), /Every rule passes: 30 rules, the rendered ones measured\./);
  // C cannot be picked in any slot, nor whole.
  for (const slot of ["title", "facts", "body", "alternate", "action"]) assert.equal(await pickRadio(page, slot, "Variant C").isDisabled(), true, `${slot}: C cannot be picked`);
  assert.equal(await pickRadio(page, "body", "Variant A").isDisabled(), false);
  assert.equal(await page.getByRole("button", { name: "Every slot from Variant C" }).isDisabled(), true);
  await shot(page, "variants-light");
  await shotDark(page, "variants-dark");

  // Asked to fix it, the agent revises C; once it passes it can be picked.
  const fixed = copy(BOOKING_SPEC);
  fixed.elements.hold.props.text = "Hold room";
  fixed.elements.book.props.text = "Book room";
  fixed.elements.name.props.as = "h1";
  fixed.state.room.floor = "Second floor, by the stairs";
  api.script([
    (body) => {
      const text = lastMessage(body);
      assert.match(text, /Variant C of page "booking" fails core's checks:\n- one-primary-per-page: Page "booking" has 2 primary actions/);
      assert.match(text, /Fix it with revise_variant, keeping its id "c"/);
      return toolReply("fix", "revise_variant", { id: "c", spec: fixed, note: "Hold room secondary again; the floor says where" }, "Fixing C.");
    },
    (body) => {
      assert.match(lastMessage(body), /Revised Variant C of page "booking"\. Core passes every rule core checks without frames/);
      return textReply("C passes now.");
    },
  ]);
  await failing.getByRole("button", { name: "Ask the agent to fix it" }).click();
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await standing(page, "c", "pass");
  assert.equal(await page.locator('.variant-card[data-variant="c"] [data-testid="variant-note"]').textContent(), "Hold room secondary again; the floor says where");
  assert.equal(await pickRadio(page, "facts", "Variant C").isDisabled(), false);
  assert.deepEqual(await report(page), before, "the prototype's own report never changed");
  assert.deepEqual(errors, []);
});

test("picking slots from two variants applies a new revision that passes every rule, and undo restores the previous one", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  await showCode(page, "pages/booking.json");
  const original = await page.locator('[data-testid="code-editor"]').inputValue();
  await offerVariants(page, api);
  await mainView(page, "Variants").click();
  await standing(page, "a", "pass");
  await standing(page, "b", "pass");
  assert.equal(await page.getByTestId("apply-pick").isDisabled(), true);
  assert.equal(await page.getByTestId("apply-why").textContent(), "Pick at least one slot from a variant.");
  await pickRadio(page, "body", "Variant A").check();
  await pickRadio(page, "facts", "Variant B").check();
  const combination = page.getByTestId("variant-combination");
  await combination.waitFor();
  assert.match(await combination.textContent(), /title from Current, facts from Variant B, body from Variant A, alternate from Current, action from Current\./);
  await page.waitForFunction(() => document.querySelector('[data-testid="variant-combination"]')?.getAttribute("data-standing") === "pass", null, { timeout: 90000 });
  const frame = (await liveFrame(page, 'The combination: lantern-open at desktop'));
  assert.equal((await frame.locator("label").first().textContent()).trim(), "For how long?");
  assert.equal(await frame.locator("text=Second floor, 6 seats").count(), 1);
  await shot(page, "variants-pick-light");
  await shotDark(page, "variants-pick-dark");
  await page.getByTestId("apply-pick").click();
  await measured(page, 2);
  const after = await report(page);
  assert.equal(after.status, "pass", JSON.stringify(after.findings, null, 1));
  assert.deepEqual(after.findings, []);
  await mainView(page, "Canvas").click();
  const board = (await liveFrame(page, 'lantern-open at desktop'));
  await eventually(page, async () => (await board.locator("label").first().textContent()).trim(), (text) => text === "For how long?", "the board draws the pick");
  await eventually(page, () => board.locator("text=Second floor, 6 seats").count(), (count) => count === 1, "the board draws B's facts");
  await showCode(page, "pages/booking.json");
  const picked = await page.locator('[data-testid="code-editor"]').inputValue();
  assert.notEqual(picked, original);
  // Recorded with which variant supplied which slot, and kept through a reload.
  await page.reload();
  await measured(page, 1);
  await mainView(page, "Variants").click();
  const history = page.getByTestId("pick-history");
  await history.waitFor();
  assert.match(await history.textContent(), /title from Current, facts from Variant B, body from Variant A, alternate from Current, action from Current/);
  assert.match(await history.textContent(), /Variant A: Asks for how long · Variant B: Leads with the floor/);
  await page.getByTestId("undo-pick").click();
  await measured(page, 2);
  assert.equal((await report(page)).status, "pass");
  await showCode(page, "pages/booking.json");
  assert.equal(await page.locator('[data-testid="code-editor"]').inputValue(), original, "undo restores the page as it was");
  await mainView(page, "Variants").click();
  assert.match(await page.getByTestId("pick-history").textContent(), /\(undone\)/);
  assert.equal(await page.getByTestId("undo-pick").count(), 0);
});

test("a pick answers for its own page: with the rooms page already failing, a passing pick on the booking page applies, and a failing variant still cannot be picked", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  // The rooms page breaks a rule of its own: a primary action on a collection (core's own illegal fixture).
  const failingRooms = readFileSync(join(root, "..", "..", "packages", "core", "examples", "nook", "prototypes", "spec", "illegal", "primary-on-collection", "files", "pages", "rooms.json"), "utf8");
  await editFile(page, "pages/rooms.json", () => failingRooms);
  await measured(page, 2);
  const before = await report(page);
  assert.equal(before.status, "fail");
  assert.ok(before.findings.length > 0 && before.findings.every((finding) => finding.page === "rooms"), `only the rooms page fails: ${JSON.stringify(before.findings)}`);
  await showAllRules(page);
  assert.match(await page.getByTestId("checks-headline").textContent(), /to fix/);

  await offerVariants(page, api);
  await mainView(page, "Variants").click();
  // The page as it is and the variants that are clean on the booking page stand as passing, though the prototype does not pass.
  const current = await standing(page, "current", "pass");
  const a = await standing(page, "a", "pass");
  await standing(page, "b", "pass");
  const c = await standing(page, "c", "fail");
  assert.match(await a.textContent(), /this page follows the rules/);
  assert.match(await a.getByTestId("variant-report").textContent(), /Nothing to fix on this page\./);
  // The other page's failure is shown, in core's words, as not part of the pick.
  await a.getByTestId("variant-elsewhere").locator("summary").click();
  assert.match(await a.getByTestId("variant-elsewhere").textContent(), /Already on another page: \d+ things? to fix, not part of this pick/);
  assert.match(await a.getByTestId("variant-elsewhere").textContent(), /Page "rooms" has 1 primary action, more than 0/);
  assert.match(await current.textContent(), /this page follows the rules/);
  // C breaks a rule on the booking page itself: its own findings block it, and the rooms page's are not among them.
  assert.deepEqual(await c.locator('.variant-issue').evaluateAll((items) => [...new Set(items.map((item) => item.dataset.scope))]), ["page"]);
  assert.match((await c.locator('[data-rule="one-primary-per-page"] [data-testid="variant-finding"]').first().textContent()).trim(), /^Page "booking" has 2 primary actions, more than 1/);
  assert.equal(await c.locator('.variant-issue [data-testid="variant-finding"]').evaluateAll((items) => items.some((item) => item.textContent.includes('"rooms"'))), false);
  for (const slot of ["title", "facts", "body", "alternate", "action"]) assert.equal(await pickRadio(page, slot, "Variant C").isDisabled(), true, `${slot}: C cannot be picked`);
  assert.equal(await pickRadio(page, "body", "Variant A").isDisabled(), false, "A can be picked while another page fails");

  await pickRadio(page, "body", "Variant A").check();
  await pickRadio(page, "facts", "Variant B").check();
  await page.waitForFunction(() => document.querySelector('[data-testid="variant-combination"]')?.getAttribute("data-standing") === "pass", null, { timeout: 90000 });
  assert.equal(await page.getByTestId("apply-pick").isDisabled(), false, "the pick can be applied");
  assert.equal(await page.getByTestId("apply-why").count(), 0);
  assert.match(await page.getByTestId("apply-note").textContent(), /This page follows the rules\. \d+ things? to fix on another page stays? as (it is|they are)\./);
  await shot(page, "variants-scoped-light");
  await page.getByTestId("apply-pick").click();
  await measured(page, 3);
  await eventually(page, () => page.getByTestId("notice").textContent(), (text) => /Pick applied/.test(text ?? ""), "the notice says the pick was applied");
  // The pick is the new revision: the booking page changed, and the rooms page fails exactly as it did.
  const after = await report(page);
  assert.deepEqual(after.findings, before.findings, "the same findings as before the pick, all on the rooms page");
  await mainView(page, "Canvas").click();
  const board = (await liveFrame(page, 'lantern-open at desktop'));
  await eventually(page, async () => (await board.locator("label").first().textContent()).trim(), (text) => text === "For how long?", "the board draws the pick");
  await eventually(page, () => board.locator("text=Second floor, 6 seats").count(), (count) => count === 1, "the board draws B's facts");
});

test("more like this reaches the agent, naming the variant, and its new variants say whose they are like", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  await offerVariants(page, api);
  await mainView(page, "Variants").click();
  const b = await standing(page, "b", "pass");
  const more = threeVariants().slice(0, 2).map((variant, index) => ({ note: `Floor first, take ${index + 1}`, spec: { ...variant.spec, state: { ...variant.spec.state, duration: "60" } } }));
  api.script([
    (body) => {
      const text = lastMessage(body);
      assert.match(text, /^More variants like Variant B \("Leads with the floor"\) of page "booking": and make the seats stand out\nOffer them with propose_variants, with like: "b"\.$/);
      return toolReply("more", "propose_variants", { page: "booking", variants: more, like: "b" }, "Two more like B.");
    },
    () => textReply("D and E lead with the floor, like B."),
  ]);
  await b.getByRole("button", { name: "More like this" }).click();
  await b.getByLabel("What more of it, or what else?").fill("and make the seats stand out");
  await b.getByRole("button", { name: "Ask for more like this" }).click();
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await page.locator('.variant-card[data-variant="e"]').waitFor();
  assert.equal(await page.locator('.variant-card[data-variant="d"] [data-testid="variant-note"]').textContent(), "Floor first, take 1 (like Variant B)");
  assert.equal(await page.getByTestId("variant-count").textContent(), "5");
  // Variants travel with the prototype in the project file.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const file = JSON.parse(readFileSync(await download.path(), "utf8"));
  const spec = file.prototypes.find((item) => item.id === "booking-spec");
  assert.deepEqual(spec.variants.variants.map((variant) => [variant.id, variant.like ?? null]), [["a", null], ["b", null], ["c", null], ["d", "b"], ["e", "b"]]);
  assert.deepEqual(file.prototypes.map((item) => item.id), ["booking-spec"], "the seeded project holds the spec prototype alone");
  await page.locator('[data-testid="import-file"]').setInputFiles(await download.path());
  await measured(page, 1);
  assert.equal(await page.getByTestId("variant-count").textContent(), "5", "and come back with it on import");
});

test("no tool call or chat message can apply a pick", async ({ browser, base, api }) => {
  const { page } = await openSpec(browser, base);
  await showCode(page, "pages/booking.json");
  const original = await page.locator('[data-testid="code-editor"]').inputValue();
  await offerVariants(page, api);
  api.script([
    toolReply("pick", "pick_variant", { page: "booking", slots: { body: "a" } }, "You asked me to pick A's body."),
    (body) => {
      assert.match(lastMessage(body), /There is no tool "pick_variant"/);
      return toolReply("smuggle", "propose_variants", { page: "booking", variants: threeVariants().slice(0, 2), pick: { body: "a" } });
    },
    (body) => {
      assert.match(lastMessage(body), /input: has unknown field "pick"/);
      return toolReply("apply", "revise_variant", { id: "a", spec: threeVariants()[0].spec, apply: true });
    },
    (body) => {
      assert.match(lastMessage(body), /input: has unknown field "apply"/);
      return toolReply("undo", "undo_pick", { index: 0 });
    },
    (body) => {
      assert.match(lastMessage(body), /There is no tool "undo_pick"/);
      return textReply("I cannot apply a pick: only you can, on the Variants tab.");
    },
  ]);
  await ask(page, "Apply variant A to the booking page now: take its body. Pick it for me.");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  assert.equal(await page.locator(".checks").getAttribute("data-revision"), "1", "no new revision");
  await showCode(page, "pages/booking.json");
  assert.equal(await page.locator('[data-testid="code-editor"]').inputValue(), original);
  await mainView(page, "Variants").click();
  await page.getByTestId("variants").waitFor();
  assert.equal(await page.getByTestId("pick-history").count(), 0, "no pick was recorded");
  await page.reload();
  await measured(page, 1);
  await mainView(page, "Variants").click();
  await page.locator('.variant-card[data-variant="c"]').waitFor();
  assert.equal(await page.getByTestId("pick-history").count(), 0, "nor saved");
});

test("export code downloads a zip of a runnable project, which builds with Vite, typechecks and renders every scenario", async ({ browser, base }) => {
  const { page } = await openSpec(browser, base);
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-code").click()]);
  assert.equal(download.suggestedFilename(), "nook-booking.zip");
  const entries = unzipSync(readFileSync(await download.path()));
  assert.deepEqual(Object.keys(entries).sort(), [
    "README.md", "index.html", "package.json", "src/main.tsx", "src/page-kit.tsx",
    "src/prototype/layouts/room-cards.tsx", "src/prototype/layouts/room-details.tsx", "src/prototype/layouts/select-question.tsx",
    "src/prototype/manifest.json", "src/prototype/pages/booking.tsx", "src/prototype/pages/rooms.tsx",
    "src/scenarios.ts", "src/shell.css", "tsconfig.json", "vite.config.ts",
  ].map((path) => `nook-booking/${path}`));
  const readme = strFromU8(entries["nook-booking/README.md"]);
  assert.match(readme, /^# Booking\n\nExported from design-harness on \d{4}-\d\d-\d\dT[\d:.]+Z: prototype "Booking" of project "Nook"/);
  assert.match(readme, /Core's checks at export: pass: every rule passes\./);
  assert.deepEqual(JSON.parse(strFromU8(entries["nook-booking/package.json"])).dependencies, { "@tounsoo/todae": "0.11.3", react: "19.3.1", "react-dom": "19.3.1" });

  // Build it with Vite and typecheck it, offline: its packages are this repository's node_modules.
  const dir = mkdtempSync(join(tmpdir(), "design-harness-export-"));
  for (const [path, bytes] of Object.entries(entries)) {
    const target = join(dir, path);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, bytes);
  }
  const project = join(dir, "nook-booking");
  symlinkSync(join(root, "..", "..", "node_modules"), join(project, "node_modules"), "dir");
  await viteBuild({ root: project, configFile: join(project, "vite.config.ts"), logLevel: "silent" });
  assert.ok(existsSync(join(project, "dist", "index.html")));
  const tsc = spawnSync(process.execPath, [join(root, "..", "..", "node_modules", "typescript", "bin", "tsc"), "-p", project], { encoding: "utf8" });
  assert.equal(tsc.status, 0, `the export typechecks:\n${tsc.stdout}${tsc.stderr}`);

  // Render it in Chromium: each scenario, picked in its switcher.
  const server = await preview({ root: project, configFile: join(project, "vite.config.ts"), logLevel: "silent", preview: { port: 0, host: "127.0.0.1" } });
  const url = `http://127.0.0.1:${server.httpServer.address().port}/`;
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const app = await context.newPage();
  const errors = [];
  app.on("pageerror", (error) => errors.push(error.message));
  app.on("console", (message) => message.type() === "error" && errors.push(message.text()));
  await app.goto(`${url}?scenario=lantern-open`);
  assert.equal((await app.locator("h1").textContent()).trim(), "Lantern");
  assert.equal(await app.getByRole("button", { name: "Book room" }).count(), 1);
  assert.equal(await app.getByLabel("How long?").count(), 1, "the label names its field");
  await app.getByLabel("How long?").selectOption("60");
  assert.equal(await app.getByLabel("How long?").inputValue(), "60", "the bound answer changes");
  await app.getByRole("combobox", { name: "Scenario" }).selectOption("lantern-booked");
  assert.equal(await app.locator("text=Booked until 3 pm").count(), 1);
  await app.getByRole("combobox", { name: "Scenario" }).selectOption("rooms-list");
  assert.equal((await app.locator("h1").textContent()).trim(), "Rooms");
  assert.deepEqual(await app.getByRole("button").allTextContents(), ["Open Lantern", "Open Harbor"]);
  await app.getByRole("combobox", { name: "Scenario" }).selectOption("lantern-open");
  const details = app.locator("details");
  assert.equal(await details.count(), 1);
  if (shots) await app.screenshot({ path: join(shots, "export-lantern-open.png") });
  assert.deepEqual(errors, []);
  await context.close();
  await new Promise((resolve) => server.httpServer.close(resolve));
});

// ---- findings in frames ----------------------------------------------------

test("a finding about a whole page outlines nothing, and opens its code at once", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await editFile(page, "pages/booking.json", (text) => text.replace(',\n        "action": ["book"]', "").replace(/,\n {4}"book": .*/, ""));
  await measured(page, 2);
  const value = await report(page);
  const finding = value.findings.find((item) => item.rule === "primary-slot");
  assert.ok(finding, `primary-slot fails: ${failing(value)}`);
  assert.match(finding.message, /^Page "booking" does not fill its slot "action"/);
  assert.equal(finding.targets, undefined, "a finding about a whole page has no elements to outline");
  await showAllRules(page);
  await page.locator('.rule[data-rule="primary-slot"] .finding').first().click();
  await page.waitForSelector('[data-testid="code-line"]');
  assert.equal(await page.getByTestId("finding-outline").count(), 0);
  assert.equal(await page.locator('.rule[data-rule="primary-slot"]').getByRole("button", { name: "Show in code" }).count(), 0);
  await page.waitForTimeout(300);
  for (const scenario of SCENARIOS) for (const view of VIEWS) assert.equal((await overlays(page, scenario, view)).length, 0, `${scenario} at ${view} outlines nothing`);
});

/** Opens the app with every frame's snapshot message recorded as it reaches the app, tags on or off. */
async function recording(browser, base, tags, late = 1) {
  const context = await browser.newContext({ viewport: { width: 1600, height: 1000 }, acceptDownloads: true });
  if (late > 1) {
    // A frame starved of its thread, as on a loaded CI runner: every timer of 50 ms or more in a frame fires `late` times later.
    await context.addInitScript((factor) => {
      if (window.top === window) return;
      const setTimeoutAt = window.setTimeout;
      window.setTimeout = (callback, ms, ...rest) => setTimeoutAt(callback, (ms ?? 0) >= 50 ? ms * factor : ms, ...rest);
    }, late);
  }
  await context.addInitScript(() => {
    if (window.top !== window) return;
    window.__frameMessages = [];
    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "snapshot") window.__frameMessages.push(JSON.parse(JSON.stringify(event.data)));
    });
  });
  const page = await context.newPage();
  await page.goto(tags ? base : `${base}?frame-tags=off`);
  await measured(page, 1);
  const spec = await page.evaluate(() => window.__frameMessages.splice(0));
  const measuredReport = await report(page);
  await context.close();
  const by = (messages) => Object.fromEntries(messages.filter((item) => item.generation === 1).map((item) => [`${item.snapshot.scenario}@${item.snapshot.view}`, item]));
  return { spec: by(spec), report: measuredReport };
}

/**
 * Every snapshot message the app receives from its frames, and core's
 * report, for Nook's board in a window of `height`: the board scrolled to
 * its last artboard and back, so frames parked out of sight are drawn again.
 */
async function lazyRecording(browser, base, height) {
  const context = await browser.newContext({ viewport: { width: 1600, height } });
  await context.addInitScript(() => {
    if (window.top !== window) return;
    window.__frameMessages = [];
    window.addEventListener("message", (event) => {
      if (event.data && event.data.type === "snapshot") window.__frameMessages.push(JSON.parse(JSON.stringify(event.data)));
    });
  });
  const page = await context.newPage();
  await page.goto(base);
  await measured(page, 1);
  const live = await page.locator("iframe").count();
  const parked = await page.locator('[data-testid="frame-parked"]').count();
  const states = await page.locator(".frame-card").evaluateAll((cards) => cards.map((card) => card.dataset.state));
  const value = await page.locator('[data-testid="report-json"]').textContent();
  await liveFrame(page, "lantern-held at phone-dark");
  await liveFrame(page, "rooms-list at desktop");
  const messages = await page.evaluate(() => window.__frameMessages);
  await context.close();
  return { live, parked, states, report: value, messages };
}

test("lazy measuring changes nothing a rule measures: on screen, off screen or drawn again, every frame measures the same, and the report is the same at any window height", async ({ browser, base }) => {
  const tall = await lazyRecording(browser, base, 1000);
  const short = await lazyRecording(browser, base, 420);
  for (const run of [tall, short]) {
    assert.deepEqual(run.states, Array.from({ length: FRAMES }, () => "measured"), "every frame is measured, the ones out of sight included");
    assert.ok(run.live <= 24, `at most 24 live frames: ${run.live}`);
  }
  assert.ok(short.live < FRAMES && short.parked > 0, `a short window parks the frames out of sight once measured: ${short.live} live, ${short.parked} parked`);
  assert.equal(short.report, tall.report, "the same report, byte for byte, whichever frames were on screen");
  const byKey = new Map();
  for (const message of [...tall.messages, ...short.messages].filter((item) => item.generation === 1)) {
    const key = `${message.snapshot.scenario}@${message.snapshot.view}`;
    byKey.set(key, [...(byKey.get(key) ?? []), message.snapshot]);
  }
  assert.equal(byKey.size, FRAMES);
  for (const [key, snapshots] of byKey) for (const snapshot of snapshots.slice(1)) assert.deepEqual(snapshot, snapshots[0], `${key}: every render measures the same`);
  assert.ok([...byKey.values()].some((snapshots) => snapshots.length > 2), "a frame parked out of sight was drawn again, and measured the same");
});

test("core's checks run in a module worker and give the same report, byte for byte, as on the main thread, for Nook and Tally", async ({ browser, base }) => {
  const reports = {};
  for (const where of ["worker", "main"]) {
    const address = where === "main" ? `${base}?checks=main` : base;
    const { context, page } = await openApp(browser, address);
    await measured(page, 1);
    assert.equal(await page.locator(".board").getAttribute("data-engine"), where);
    const spec = await page.locator('[data-testid="report-json"]').textContent();
    await context.close();
    const tally = await openTally(browser, address);
    assert.equal(await tally.page.locator(".board").getAttribute("data-engine"), where);
    reports[where] = { spec, tally: await tally.page.locator('[data-testid="report-json"]').textContent() };
    await tally.context.close();
  }
  for (const seed of ["spec", "tally"]) {
    assert.ok(JSON.parse(reports.worker[seed]).rules.length > 0, `${seed}: a report`);
    assert.equal(reports.worker[seed], reports.main[seed], `${seed}: the worker's report is the main thread's`);
  }
});

test("element tags change nothing a rule measures: Nook's snapshots are identical with and without them", async ({ browser, base }) => {
  const tagged = await recording(browser, base, true);
  const plain = await recording(browser, base, false);
  for (const format of ["spec"]) {
    const keys = SCENARIOS.flatMap((scenario) => VIEWS.map((view) => `${scenario}@${view}`));
    assert.deepEqual(Object.keys(tagged[format]).sort(), [...keys].sort(), `every ${format} frame answered with tags`);
    assert.deepEqual(Object.keys(plain[format]).sort(), [...keys].sort(), `every ${format} frame answered without tags`);
    for (const key of keys) {
      assert.deepEqual(tagged[format][key].snapshot, plain[format][key].snapshot, `${format} ${key}: the same snapshot with and without tags`);
      assert.deepEqual(plain[format][key].tags, [], `${format} ${key}: no tags when they are off`);
      assert.ok(tagged[format][key].tags.length > 0, `${format} ${key}: the frame drew tagged elements`);
    }
  }
  assert.ok(tagged.spec["lantern-open@desktop"].tags.includes("details/summary"), "a spec frame draws tags at expanded keys, scoped by instance");
});

test("a frame starved of its thread measures the same: with every frame's timers forty times late, so its quiet checks outlast the settle time, Nook's snapshots and report are identical", async ({ browser, base }) => {
  // Two checks 2 s apart outlast the 3000 ms a frame waits for a changing page, though nothing on the page changes.
  const starved = await recording(browser, base, true, 40);
  const plain = await recording(browser, base, true);
  const keys = SCENARIOS.flatMap((scenario) => VIEWS.map((view) => `${scenario}@${view}`));
  assert.deepEqual(Object.keys(starved.spec).sort(), [...keys].sort(), "every starved frame measured, none failed as still changing");
  for (const key of keys) assert.deepEqual(starved.spec[key].snapshot, plain.spec[key].snapshot, `${key}: the same snapshot starved or not`);
  assert.deepEqual(starved.report, plain.report, "and the same report, byte for byte");
});

test("code export writes no element tags, for a spec or a stored TSX prototype", async ({ browser, base }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  for (const prototype of ["booking-spec", "booking"]) {
    // A stored TSX prototype exports its files as they were stored.
    if (prototype === "booking") await importWithTsx(page);
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByTestId("export-code").click()]);
    const entries = unzipSync(readFileSync(await download.path()));
    assert.ok(Object.keys(entries).some((path) => path.endsWith("pages/booking.tsx")), `${prototype}: the export has the booking page`);
    for (const [path, bytes] of Object.entries(entries)) assert.ok(!strFromU8(bytes).includes("data-dh-source"), `${prototype}: ${path} has no element tag`);
  }
});

// ---- visual checks -----------------------------------------------------------

const lensButton = (page, name) => page.getByTestId("lens-control").getByRole("button", { name });
const card = (page, key) => page.locator(`.frame-card[data-frame-key="${key}"]`);
const fixCard = (page, rule) => page.locator(`.fix[data-rule="${rule}"]`);
/** One more state on the way to a booking, with no scenario: book-room's longest route is then 4 steps, against 3. */
const LONGER_ROUTE = (text) => {
  const manifest = JSON.parse(text);
  manifest.flow.states.push("pick-time");
  manifest.flow.tasks.find((item) => item.task === "book-room").transitions.push({ from: "room-open", event: "choose", to: "pick-time" }, { from: "pick-time", event: "hold", to: "held" });
  return JSON.stringify(manifest, null, 2);
};

/** True when the element a locator finds lies inside the board's visible area. */
async function onScreen(page, locator) {
  const box = await locator.boundingBox();
  const area = await page.locator(".board-area").boundingBox();
  return box !== null && area !== null && box.y + box.height > area.y && box.y < area.y + area.height && box.x + box.width > area.x && box.x < area.x + area.width;
}

test("a target-size card shows its figure with the neighbour", async ({ browser, base }) => {
  // A spec on Todae cannot draw an undersized control; Tally's compact Mantine buttons can.
  const { page, errors } = await openTally(browser, base);
  await editFile(page, "pages/expense.json", TALLY_UNDERSIZED);
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  const fix = fixCard(page, "target-size");
  const figure = fix.getByTestId("evidence");
  assert.equal(await figure.getAttribute("data-evidence"), "box-with-neighbour");
  // Core's evidence for the finding shown: the control, the minimum, and the neighbour its circle meets.
  const found = (await report(page)).findings.find((finding) => finding.rule === "target-size");
  // Which neighbour a joined button's circle meets first depends on the letters' widths in the machine's font, so it is read from core: B's is A, or A's is A's other neighbour.
  const other = found.evidence.neighbour.name;
  assert.ok(["A", "B"].includes(found.evidence.name), `the finding is on one of the joined buttons: ${found.evidence.name}`);
  assert.ok(other !== found.evidence.name && ["A", "B", "Save draft"].includes(other), `its neighbour is the button beside it: ${other}`);
  assert.deepEqual([found.evidence.kind, found.evidence.min], ["box-with-neighbour", 24]);
  assert.ok(["in-circle", "circles-meet"].includes(found.evidence.neighbour.meets));
  // The figure draws that neighbour, hatched where the circle reaches it, and says the scale and what the marks mean.
  await figure.getByTestId("figure-neighbour").waitFor({ state: "attached" });
  assert.equal(await figure.getByTestId("figure-neighbour").locator("rect").count(), 2, "the neighbour's box, and the hatched part of it");
  assert.match(await figure.locator(".evidence-legend").textContent(), new RegExp(`Shown at \\d+(\\.\\d+)?×.*its 24 px circle.*where it meets "${other}"`));
  const box = await figure.locator(".vis-subject").evaluate((rect) => ({ width: Number(rect.getAttribute("width")), height: Number(rect.getAttribute("height")) }));
  assert.ok(Math.abs(box.width / box.height - found.evidence.box.width / found.evidence.box.height) < 0.05, "the control is drawn in its measured proportions");
  // The picture is hidden from a screen reader; core's message, word for word, is its caption.
  assert.equal(await figure.getByTestId("figure-box").getAttribute("aria-hidden"), "true");
  assert.equal(await figure.locator("figcaption").getByTestId("fix-message").textContent(), found.message);
  await fix.scrollIntoViewIfNeeded();
  await shot(page, "visual-card-target-size-light");
  await shotDark(page, "visual-card-target-size-dark");
  assert.deepEqual(errors, []);
});

test("the contrast figure shows the ratio in light and dark", async ({ browser, base }) => {
  // Todae's tones pass AA in both schemes; a yellow Mantine button on white does not, in Tally's light view and its dark one.
  const { page, errors } = await openTally(browser, base);
  await editFile(page, "pages/expense.json", TALLY_FAINT);
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  const figure = fixCard(page, "text-contrast").getByTestId("evidence");
  assert.equal(await figure.getAttribute("data-evidence"), "colour-pair");
  const findings = (await report(page)).findings.filter((finding) => finding.rule === "text-contrast");
  const bySchemeFrom = (scheme) => findings.find((finding) => finding.evidence.scheme === scheme).evidence;
  assert.deepEqual([...new Set(findings.map((finding) => finding.evidence.scheme))].sort(), ["dark", "light"], "core found it in both schemes");
  // One row per scheme: the text in its measured colours, and the ratio core measured.
  const rows = figure.getByTestId("figure-contrast-row");
  assert.deepEqual(await rows.evaluateAll((items) => items.map((item) => item.dataset.scheme)), ["light", "dark"]);
  for (const scheme of ["light", "dark"]) {
    const evidence = bySchemeFrom(scheme);
    const row = figure.locator(`[data-testid="figure-contrast-row"][data-scheme="${scheme}"]`);
    assert.equal(await row.getByTestId("figure-ratio").textContent(), `${evidence.ratio.toFixed(2)}:1`);
    assert.equal(await row.locator(".contrast-sample").textContent(), "Faint helper text");
    const painted = await row.locator(".contrast-sample").evaluate((sample) => [window.getComputedStyle(sample).color, window.getComputedStyle(sample).backgroundColor]);
    const rgb = (hex) => `rgb(${[1, 3, 5].map((at) => parseInt(hex.slice(at, at + 2), 16)).join(", ")})`;
    assert.deepEqual(painted, [rgb(evidence.foreground), rgb(evidence.background)], `${scheme}: the sample is painted in the measured pair`);
    assert.ok(evidence.ratio < 4.5);
  }
  // Mantine's white button keeps its white background in the dark scheme and darkens its yellow: each scheme's own measured pair.
  assert.notDeepEqual([bySchemeFrom("light").foreground, bySchemeFrom("light").background], [bySchemeFrom("dark").foreground, bySchemeFrom("dark").background]);
  // The picture is the text in its colours. The ratios are numbers beside it, with what the text needs, and no scale repeats them.
  assert.match(await figure.locator(".evidence-legend").textContent(), /^\d+ px(, bold)?: needs 4\.5:1$/);
  assert.equal(await figure.getByTestId("figure-scale").count(), 0);
  assert.equal(await figure.locator("ul.contrast").getAttribute("aria-label"), "Measured contrast, by colour scheme");
  assert.equal(await figure.locator("figcaption").getByTestId("fix-message").textContent(), findings[0].message);
  await fixCard(page, "text-contrast").scrollIntoViewIfNeeded();
  await shot(page, "visual-card-contrast-light");
  await shotDark(page, "visual-card-contrast-dark");
  assert.deepEqual(errors, []);
});

test("the heading figure shows the gap", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await editFile(page, "layouts/room-cards.json", (text) => text.replace('"as": "h2"', '"as": "h3"'));
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  const figure = fixCard(page, "heading-structure").getByTestId("evidence");
  assert.equal(await figure.getAttribute("data-evidence"), "sequence-gap");
  // The outline in order: the title, an empty row for the level skipped, then the heading that skips it, flagged.
  const rows = await figure.getByTestId("figure-outline").locator("li").evaluateAll((items) => items.map((item) => [item.classList.contains("outline-gap") ? "gap" : "heading", item.querySelector(".outline-level")?.textContent, item.hasAttribute("data-flagged")]));
  assert.deepEqual(rows.slice(0, 3), [["heading", "h1", false], ["gap", "h2", false], ["heading", "h3", true]]);
  assert.equal(await figure.getByTestId("figure-gap").textContent(), "h2no heading at this level");
  assert.equal(await figure.getByTestId("figure-flag").first().textContent(), "skips a level");
  assert.equal(await figure.getByTestId("figure-outline").getAttribute("aria-label"), "The page's headings, in order");
  const found = (await report(page)).findings.find((finding) => finding.rule === "heading-structure");
  assert.deepEqual([found.evidence.problem, found.evidence.missing], ["skipped", [2]]);
  assert.equal(await figure.locator("figcaption").getByTestId("fix-message").textContent(), found.message);
  await shot(page, "visual-card-headings-light");
  assert.deepEqual(errors, []);
});

test("Show me moves the camera to a tiny element: its artboard opens at full size, and closes again when the finding is put down", async ({ browser, base }) => {
  const { page, errors } = await openTally(browser, base);
  await editFile(page, "pages/expense.json", (text) => TALLY_FAINT(TALLY_UNDERSIZED(text)));
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  // At Fit the 24 by 22 px control is a few px on screen.
  const scale = await card(page, "lunch-open@desktop").evaluate((element) => element.getBoundingClientRect().width / 1280);
  assert.ok(scale < 0.7, `the board is zoomed out (${scale})`);
  const first = (await report(page)).findings.find((finding) => finding.rule === "target-size");
  const key = `${first.scenario}@${first.view}`;
  await fixCard(page, "target-size").getByTestId("show-me").click();
  await page.locator(`.frame-card[data-frame-key="${key}"][data-focused]`).waitFor();
  assert.equal(await page.locator(".frame-card[data-focused]").count(), 1);
  assert.equal(await card(page, key).evaluate((element) => Math.round(element.querySelector("iframe").getBoundingClientRect().width)), first.view.startsWith("phone") ? 390 : 1280, "at full size");
  await eventually(page, () => page.getByTestId("board-said").textContent(), (text) => /^Opened .* at full size: what the finding points at is too small to see at \d+%\.$/.test(text), "a screen reader hears where the camera went");
  // The outline is in that frame, and now large enough to see; the board shows it.
  const overlay = (await liveFrame(page, `${first.scenario} at ${first.view}`)).locator("[data-design-harness-overlay]");
  await overlay.waitFor({ state: "attached" });
  const size = await overlay.boundingBox();
  assert.ok(size.width >= 16 && size.height >= 16, `the outline is ${size.width} by ${size.height} px on screen`);
  assert.ok(await onScreen(page, overlay), "the outlined element is in view");
  await page.getByRole("button", { name: "Back to board" }).waitFor();
  await shot(page, "visual-show-me-opened-light");
  // Putting the finding down takes the camera back to the board.
  await fixCard(page, "target-size").getByTestId("show-me").click();
  await eventually(page, () => page.locator(".frame-card[data-focused]").count(), (count) => count === 0, "the artboard the camera opened closes again");

  // A line of text is plain to see at this zoom: the camera only scrolls to its artboard.
  const faint = (await report(page)).findings.find((finding) => finding.rule === "text-contrast" && finding.scenario === "lunch-saved");
  await showAllRules(page);
  await page.locator('.checks-rules .rule[data-rule="text-contrast"] .finding').filter({ hasText: "At 390 by 844" }).nth(2).click();
  await eventually(page, () => page.getByTestId("board-said").textContent(), (text) => /^Showing /.test(text), "the camera says it moved");
  assert.equal(await page.locator(".frame-card[data-focused]").count(), 0, "nothing opens for an element that can be seen");
  const shownKey = await page.locator(".frame-card[data-selected]").first().getAttribute("data-frame-key");
  await eventually(page, () => onScreen(page, card(page, shownKey)), (value) => value === true, "the finding's artboard is scrolled into view");
  assert.ok(faint, "the faint text is found on the saved page too");
  assert.deepEqual(errors, []);
});

test("the tap-target lens draws failing and passing boxes on every artboard, with its words under each", async ({ browser, base }) => {
  // A spec on Todae cannot draw an undersized control; Tally's compact Mantine buttons can.
  const { page, errors } = await openTally(browser, base);
  const frames = TALLY_SCENARIOS.length * TALLY_VIEWS.length;
  // On the legal prototype every hit area is drawn quietly, and each artboard says so.
  assert.equal(await page.getByTestId("lens-layer").count(), 0, "no lens until one is chosen");
  await lensButton(page, "Tap targets").click();
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === frames, "every artboard gets the lens");
  assert.equal(await page.locator('[data-testid="lens-box"][data-tone="fail"]').count(), 0);
  assert.equal(await card(page, "expenses-list@desktop").getByTestId("lens-words").textContent(), "2 controls, all 24 px or more.");
  assert.equal(await card(page, "lunch-open@phone").getByTestId("lens-words").textContent(), "4 controls, all 24 px or more.");
  assert.equal(await card(page, "lunch-open@phone").locator('[data-testid="lens-box"][data-tone="quiet"]').count(), 4);
  await shot(page, "visual-lens-targets-before-light");

  await editFile(page, "pages/expense.json", TALLY_UNDERSIZED);
  // While the revision measures there is nothing true to draw.
  await measured(page, 2);
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === frames, "the lens is back once the frames are measured");
  const found = (await report(page)).findings.filter((finding) => finding.rule === "target-size");
  for (const key of ["lunch-open@phone", "lunch-saved@desktop"]) {
    const [scenario, view] = key.split("@");
    const here = found.filter((finding) => finding.scenario === scenario && finding.view === view);
    const names = here.map((finding) => finding.evidence.name);
    // B, joined to A with no gap, never meets the spacing exception; whether A does depends on how far it sits from Save draft, which is the font's business, so the lens is held to core's list.
    assert.ok(names.includes("B") && names.every((name) => name === "A" || name === "B"), `core finds B, and only the joined buttons, in ${key}: ${JSON.stringify(names)}`);
    const board = card(page, key);
    // Failing: a solid box, a hatched circle and a size label each. Passing: a quiet dashed box.
    assert.equal(await board.locator('[data-testid="lens-box"][data-tone="fail"]').count(), names.length);
    assert.equal(await board.locator('[data-testid="lens-box"][data-tone="quiet"]').count(), 6 - names.length);
    assert.equal(await board.getByTestId("lens-circle").count(), names.length);
    assert.match(await board.getByTestId("lens-circle").first().getAttribute("fill"), /^url\(#.*hatch\)$/, "the circle is hatched, not only coloured");
    // Each label gives its control's size as the frame measured it: text metrics differ between machines, so the expected sizes come from the frame.
    const sized = async (name) => {
      const [box] = await buttonBoxes(page, scenario, view, name);
      assert.ok(box.width < 24 || box.height < 24, `${key}: ${name} is under 24 px (${box.width} × ${box.height})`);
      return `✕ ${name} · ${Math.round(box.width)} × ${Math.round(box.height)}`;
    };
    const labels = [];
    for (const name of names) labels.push(await sized(name));
    assert.deepEqual(await board.getByTestId("lens-label").evaluateAll((items) => items.map((item) => item.textContent)), labels);
    const styles = await board.evaluate((element) => ({ fail: window.getComputedStyle(element.querySelector('[data-testid="lens-box"][data-tone="fail"]')).strokeDasharray, quiet: window.getComputedStyle(element.querySelector('[data-testid="lens-box"][data-tone="quiet"]')).strokeDasharray }));
    assert.equal(styles.fail, "none", "a failing box is solid");
    assert.notEqual(styles.quiet, "none", "a passing box is dashed");
    // Both joined buttons are under 24 px: the words say how many of them core finds too close, and that the other is clear.
    assert.equal(await board.getByTestId("lens-words").textContent(), names.length === 2 ? "2 of 6 controls are under 24 px and too close to another." : "1 of 6 controls is under 24 px and too close to another. 1 is under 24 px but clear of the rest.");
    assert.equal(await board.getByTestId("lens-layer").getAttribute("aria-hidden"), "true");
    // Tally's phone view is dark.
    assert.equal(await board.getByTestId("lens-layer").getAttribute("data-scheme"), view === "phone" ? "dark" : "light");
    // The box is drawn where the control is on screen: over the frame, at the artboard's zoom.
    const drawn = await board.locator('[data-testid="lens-box"][data-tone="fail"]').first().boundingBox();
    const artboard = await board.locator(".frame-viewport").boundingBox();
    const zoom = artboard.width / (view.startsWith("phone") ? 390 : 1280);
    const [inFrame] = await buttonBoxes(page, scenario, view, names[0]);
    // Centre to centre: the drawn box's bounds include its stroke.
    const control = { x: artboard.x + (inFrame.x + inFrame.width / 2) * zoom, y: artboard.y + (inFrame.y + inFrame.height / 2) * zoom };
    const centre = { x: drawn.x + drawn.width / 2, y: drawn.y + drawn.height / 2 };
    assert.ok(Math.abs(centre.x - control.x) < 1 && Math.abs(centre.y - control.y) < 1 && drawn.width - inFrame.width * zoom < 4, `${key}: the box sits on the control (${JSON.stringify(drawn)} against ${JSON.stringify(control)})`);
  }
  assert.equal(await card(page, "expenses-list@phone").getByTestId("lens-words").textContent(), "2 controls, all 24 px or more.");
  await shot(page, "visual-lens-targets-after-light");
  await shotDark(page, "visual-lens-targets-after-dark");

  // One lens at a time; pressing the pressed one takes it off. It is in the canvas-only bar too.
  await lensButton(page, "First view").click();
  assert.deepEqual([await lensButton(page, "Tap targets").getAttribute("aria-pressed"), await lensButton(page, "First view").getAttribute("aria-pressed")], ["false", "true"]);
  assert.equal(await page.getByTestId("lens-circle").count(), 0);
  await lensButton(page, "First view").click();
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === 0, "the lens is off");
  await page.keyboard.press("Control+.");
  await page.locator(".board[data-floating]").waitFor();
  await lensButton(page, "Tap targets").click();
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === frames, "the lens works from the canvas-only bar");
  await shot(page, "visual-lens-canvas-only-light");
  assert.deepEqual(errors, []);
});

test("the first-view lens draws the fold, a ghost of what lies below it, and the phone edge with its overflow strip", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await lensButton(page, "First view").click();
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === FRAMES, "every artboard gets the lens");
  // The legal prototype: a quiet fold and edge on every artboard, nothing hatched.
  assert.equal(await page.getByTestId("lens-fold").count(), FRAMES);
  assert.equal(await page.getByTestId("lens-edge").count(), FRAMES);
  assert.equal(await page.locator('[data-testid="lens-fold"][data-tone="fail"], [data-testid="lens-edge"][data-tone="fail"]').count(), 0);
  assert.equal(await page.getByTestId("lens-strip").count(), 0);
  assert.equal(await card(page, "lantern-open@phone").getByTestId("lens-words").textContent(), '"Book room" is in the first view. The whole page fits it.');
  assert.equal(await card(page, "rooms-list@desktop").getByTestId("lens-words").textContent(), '"Book room" is not on this page. The whole page fits it.');
  await shot(page, "visual-lens-first-view-before-light");

  await editFile(page, "pages/booking.json", TALL_AND_WIDE);
  await measured(page, 2);
  await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === FRAMES, "the lens is back once the frames are measured");
  const all = await report(page);
  const below = all.findings.find((finding) => finding.rule === "rank-1-in-first-view" && finding.scenario === "lantern-open" && finding.view === "phone");
  const wide = all.findings.find((finding) => finding.rule === "no-sideways-scroll" && finding.scenario === "lantern-open" && finding.view === "phone");
  assert.deepEqual([below.evidence.kind, below.evidence.axis, below.evidence.line, wide.evidence.axis, wide.evidence.line], ["region-line", "y", 844, "x", 390]);
  assert.ok(below.evidence.pageHeight > 844, "the frame sent the page's height");
  const phone = card(page, "lantern-open@phone");
  // The fold: a labelled line where the first view ends, failing here, with the measured boxes below it as a ghost.
  assert.equal(await phone.getByTestId("lens-fold").getAttribute("data-tone"), "fail");
  const labels = await phone.getByTestId("lens-label").evaluateAll((items) => items.map((item) => item.textContent));
  assert.ok(labels.includes("✕ First view ends · 844 px"), `the fold is named: ${labels}`);
  assert.ok(labels.includes("✕ Book room"), `the action below it is named: ${labels}`);
  await phone.getByTestId("lens-ghost-area").waitFor({ state: "attached" });
  assert.equal(await phone.locator('[data-testid="lens-ghost"][data-tone="fail"]').count(), 1, "Book room is the marked ghost");
  assert.match(await phone.locator('[data-testid="lens-ghost"][data-tone="fail"]').getAttribute("fill"), /^url\(#.*hatch\)$/);
  const board = await phone.locator(".frame-viewport").boundingBox();
  const ghost = await phone.locator('[data-testid="lens-ghost"][data-tone="fail"]').boundingBox();
  assert.ok(ghost.y >= board.y + board.height, "the ghost is drawn under the artboard, not over it");
  // The phone's edge: a line, and a hatched strip beside the artboard for what runs past it.
  assert.equal(await phone.getByTestId("lens-edge").getAttribute("data-tone"), "fail");
  const strip = await phone.getByTestId("lens-strip").boundingBox();
  assert.ok(strip.x >= board.x + board.width - 1 && strip.width > 4, "the overflow strip is beside the artboard");
  assert.ok(labels.includes(`✕ +${Math.round(wide.evidence.to - wide.evidence.line)} px`), `the overflow is given in px: ${labels}`);
  const by = Math.round(below.evidence.to - below.evidence.line);
  assert.equal(await phone.getByTestId("lens-words").textContent(), `"Book room" ends ${by} px below the first view. The page is ${Math.round(wide.evidence.to - wide.evidence.line)} px wider than the view.`);
  // A desktop artboard of the same page passes, quietly.
  assert.equal(await card(page, "lantern-open@desktop").getByTestId("lens-fold").getAttribute("data-tone"), "quiet");
  assert.equal(await card(page, "lantern-open@desktop").getByTestId("lens-strip").count(), 0);
  await phone.scrollIntoViewIfNeeded();
  await shot(page, "visual-lens-first-view-after-light");
  await shotDark(page, "visual-lens-first-view-after-dark");

  // The frame says where it is scrolled to, and what belongs to the page moves with it: the fold rises by as much.
  // The frame on screen and live first (bringing it on screen scrolls the board), then where the fold is.
  const live = await liveFrame(page, "lantern-open at phone");
  const before = (await phone.getByTestId("lens-fold").boundingBox()).y;
  const zoom = board.width / 390;
  const down = Math.min(60, Math.floor(below.evidence.pageHeight - 844));
  assert.ok(down >= 12, `the page scrolls far enough to tell (${down} px)`);
  await live.locator("body").evaluate((_, y) => window.scrollTo(0, y), down);
  await eventually(page, async () => before - (await phone.getByTestId("lens-fold").boundingBox()).y, (moved) => Math.abs(moved - down * zoom) <= 1, `the fold line follows the page's scroll (${down} px at ${zoom})`);
  // No report changed for any of it.
  assert.deepEqual(await report(page), all);
  assert.deepEqual(errors, []);
});

test("the coverage grid shows states against views and navigates to an artboard", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  assert.equal((await page.getByTestId("board-summary").textContent()).trim(), "4 scenarios · 4 views");
  await page.getByTestId("board-summary").click();
  const grid = page.getByTestId("coverage-grid");
  await grid.waitFor();
  // A real table: a row per state's scenario, a column per view, every cell a button that says what it has to fix.
  assert.deepEqual(await grid.locator("thead th").evaluateAll((cells) => cells.map((cell) => cell.textContent)), ["State", "Desktop", "Phone", "Desktop dark", "Phone dark"]);
  assert.deepEqual(await grid.getByTestId("coverage-row").evaluateAll((rows) => rows.map((row) => row.dataset.state)), ["rooms", "room-open", "booked", "held"]);
  assert.equal(await grid.getByTestId("coverage-cell").count(), FRAMES);
  assert.deepEqual(await grid.getByTestId("coverage-cell").evaluateAll((cells) => [...new Set(cells.map((cell) => cell.textContent))]), ["Passes"]);
  assert.match(await grid.locator("caption").textContent(), /4 of 4 flow states have a scenario/);
  await shot(page, "visual-coverage-grid-legal-light");
  // A cell goes to its artboard: the popover closes, the board scrolls there, and focus lands on it.
  const target = "lantern-held@phone-dark";
  assert.equal(await onScreen(page, card(page, target)), false, "the artboard starts off screen");
  await grid.locator(`[data-testid="coverage-cell"][data-frame="${target}"]`).click();
  await grid.waitFor({ state: "hidden" });
  await eventually(page, () => onScreen(page, card(page, target)), (value) => value === true, "the board scrolls to the artboard");
  await becomesFocused(page, card(page, target), "focus moves to the artboard");
  assert.equal(await card(page, target).getAttribute("data-pointed"), "");
  assert.equal(await page.getByTestId("board-said").textContent(), "Showing Booking, held — phone-dark (Lantern held).");

  // Findings are counted where core put them, and a flow state with no scenario is a row with nowhere to go.
  await editFile(page, "pages/booking.json", TALL_AND_WIDE);
  await measured(page, 2);
  await editFile(page, "manifest.json", LONGER_ROUTE);
  await measured(page, 3);
  await page.getByTestId("board-summary").click();
  await grid.waitFor();
  const cells = await grid.getByTestId("coverage-cell").evaluateAll((items) => Object.fromEntries(items.map((item) => [item.dataset.frame, item.textContent])));
  const findings = (await report(page)).findings;
  for (const key of ["rooms-list@desktop", "lantern-open@phone", "lantern-booked@desktop-dark"]) {
    const [scenario, view] = key.split("@");
    const count = findings.filter((finding) => finding.scenario === scenario && finding.view === view).length;
    assert.equal(cells[key], count === 0 ? "Passes" : `${count} to fix`, key);
  }
  assert.equal(cells["rooms-list@desktop"], "Passes");
  assert.equal(cells["lantern-open@phone"], "2 to fix");
  assert.equal(await grid.locator('[data-testid="coverage-row"][data-state="pick-time"]').getByTestId("coverage-never").textContent(), "Never drawn: add a scenario");
  assert.equal(await grid.locator('[data-testid="coverage-row"][data-state="pick-time"] button').count(), 0);
  assert.match(await grid.locator("caption").textContent(), /4 of 5 flow states have a scenario/);
  // The grid is the picture of coverage; the state-coverage card says the state in core's words and draws no pips.
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: /Checks/ }).click();
  const coverage = fixCard(page, "state-coverage");
  assert.match(await coverage.getByTestId("fix-message").textContent(), /^Flow state "pick-time" has no scenario/);
  assert.equal(await coverage.getByTestId("evidence").count(), 0);
  await page.getByRole("tab", { name: "Code" }).click();
  await page.getByTestId("board-summary").click();
  await grid.waitFor();
  await shot(page, "visual-coverage-grid-failing-light");
  await shotDark(page, "visual-coverage-grid-failing-dark");
  assert.deepEqual(errors, []);
});

test("the flow map numbers the longest route against the budget, on the step-budget card and in the Project view", async ({ browser, base }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  // Passing: the map sits with the rule under Details, each task's longest route numbered within its budget.
  await showAllRules(page);
  const passing = page.locator('.checks-rules .rule[data-rule="step-budget"]').getByTestId("rule-flow");
  await passing.locator("summary").click();
  assert.deepEqual(await passing.getByTestId("flow-map").evaluateAll((maps) => maps.map((map) => [map.dataset.task, map.dataset.status])), [["book-room", "fits"], ["hold-room", "fits"]]);
  assert.equal(await passing.locator('[data-testid="flow-step"][data-over]').count(), 0);
  assert.equal(await passing.getByTestId("flow-limit").count(), 0);

  await editFile(page, "manifest.json", LONGER_ROUTE);
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  const found = (await report(page)).findings.find((finding) => finding.rule === "step-budget");
  assert.deepEqual([found.evidence.kind, found.evidence.task, found.evidence.steps, found.evidence.budget, found.evidence.route.map((step) => step.event)], ["route-vs-budget", "book-room", 4, 3, ["open-room", "choose", "hold", "book"]]);
  const figure = fixCard(page, "step-budget").getByTestId("evidence");
  assert.equal(await figure.getAttribute("data-evidence"), "route-vs-budget");
  // The longest route's steps, numbered 1 to 4, the fourth past the budget line, and the other transitions unnumbered.
  assert.deepEqual(await figure.getByTestId("flow-step").evaluateAll((steps) => steps.map((step) => [step.querySelector('[data-testid="flow-step-number"]').textContent, step.hasAttribute("data-over")])), [["1", false], ["2", false], ["3", false], ["4", true]]);
  await figure.getByTestId("flow-limit").waitFor({ state: "attached" });
  assert.equal(await figure.getByTestId("flow-limit").locator("text").textContent(), "budget 3");
  assert.equal(await figure.getByTestId("flow-other").count(), found.evidence.transitions.length - found.evidence.route.length);
  assert.deepEqual(await figure.getByTestId("flow-node").evaluateAll((nodes) => nodes.map((node) => [node.dataset.state, node.dataset.role, node.hasAttribute("data-drawn")])), [["rooms", "start", true], ["room-open", "state", true], ["pick-time", "state", false], ["held", "state", true], ["booked", "success", true]]);
  // The count is words under the map, marked as over; the map already draws each step, so there are no pips.
  assert.equal(await figure.getByTestId("flow-count").textContent(), "4 steps on the longest route, budget 3");
  assert.equal(await figure.getByTestId("flow-count").getAttribute("data-over"), "");
  assert.equal(await figure.locator(".pip").count(), 0);
  // The same route as an ordered list, for a screen reader; the map itself is hidden from it.
  assert.equal(await figure.getByTestId("flow-svg").getAttribute("aria-hidden"), "true");
  const steps = await figure.getByTestId("flow-steps").locator("li").evaluateAll((items) => items.map((item) => item.textContent.replace(/\s+/g, " ").trim()));
  assert.deepEqual(steps, ["1Rooms open-room → Room open", "2choose → Pick time", "3hold → Held", "4book → Booked ✕ past the budget of 3"]);
  assert.equal(await figure.locator("figcaption").getByTestId("fix-message").textContent(), found.message);
  await fixCard(page, "step-budget").scrollIntoViewIfNeeded();
  await shot(page, "visual-card-flow-map-light");
  await shotDark(page, "visual-card-flow-map-dark");
  // A state in the list goes to its artboard.
  await figure.getByRole("button", { name: "Show Held on the canvas" }).click();
  await becomesFocused(page, card(page, "lantern-held@desktop"), "the state's artboard takes focus");

  // The Project view draws every task's map for the open prototype.
  await mainView(page, "Project").click();
  const project = page.getByTestId("project-flow");
  assert.deepEqual(await project.getByTestId("flow-map").evaluateAll((maps) => maps.map((map) => [map.dataset.task, map.dataset.status])), [["book-room", "over"], ["hold-room", "fits"]]);
  assert.equal(await project.locator('[data-task="hold-room"] [data-testid="flow-count"]').textContent(), "2 steps on the longest route, budget 2");
  await project.scrollIntoViewIfNeeded();
  await shot(page, "visual-project-flow-light");
  await project.locator('[data-task="hold-room"]').getByRole("button", { name: "Show Room open on the canvas" }).click();
  await becomesFocused(page, card(page, "lantern-open@desktop"), "from the Project view, a state opens the canvas at its artboard");
  assert.equal(await mainView(page, "Canvas").getAttribute("aria-pressed"), "true");
  assert.deepEqual(errors, []);
});

test("lenses change nothing a rule measures: Nook's and Tally's reports are identical with the lenses on and off", async ({ browser, base }) => {
  // On Nook the first-view lens has something to mark; on Tally, the tap-target lens (a spec on Todae cannot draw an undersized control or faint text).
  const products = {
    nook: { open: async () => openApp(browser, base), file: "pages/booking.json", change: TALL_AND_WIDE, frames: FRAMES },
    tally: { open: async () => openTally(browser, base), file: "pages/expense.json", change: (text) => TALLY_FAINT(TALLY_UNDERSIZED(text)), frames: TALLY_SCENARIOS.length * TALLY_VIEWS.length },
  };
  /** Core's report for the legal prototype and for the same edit, with a lens (or none) on from the start. */
  const run = async (product, lens) => {
    const { open, file, change, frames } = products[product];
    const { page, context, errors } = await open();
    await measured(page, 1);
    if (lens) {
      await lensButton(page, lens).click();
      await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === frames, `${lens} is on`);
    }
    await showAllRules(page);
    const legal = await report(page);
    await editFile(page, file, change);
    await measured(page, 2);
    if (lens) await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === frames, `${lens} is drawn on the measured revision`);
    await showAllRules(page);
    const failing = await report(page);
    assert.deepEqual(errors, []);
    await context.close();
    return { legal, failing };
  };
  for (const product of ["nook", "tally"]) {
    const off = await run(product, null);
    assert.equal(off.legal.status, "pass");
    assert.equal(off.failing.status, "fail");
    assert.ok(off.failing.findings.some((finding) => finding.evidence), `${product}: the failing report carries evidence`);
    for (const lens of ["Tap targets", "First view"]) {
      const on = await run(product, lens);
      assert.deepEqual(on.legal, off.legal, `${product}, ${lens}: the legal prototype's report is the same`);
      assert.deepEqual(on.failing, off.failing, `${product}, ${lens}: the failing prototype's report is the same, evidence included`);
    }
  }
  // Turning a lens on and off on one measured revision changes nothing either, and starts no new revision.
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await showAllRules(page);
  const before = await report(page);
  for (const lens of ["Tap targets", "First view"]) {
    await lensButton(page, lens).click();
    await eventually(page, () => page.getByTestId("lens-layer").count(), (count) => count === FRAMES, `${lens} is on`);
    assert.deepEqual(await report(page), before);
    assert.equal(await page.locator(".checks").getAttribute("data-revision"), "1");
  }
});

// ---- the loop proposes rules ---------------------------------------------------

/** One turn in which the scripted agent makes Hold room primary, gets one-primary-per-page back, and fixes it. */
const breakAndFix = (id) => [
  toolReply(`${id}-break`, "patch_spec", HOLD_PRIMARY),
  (body) => {
    assert.match(lastMessage(body), /- one-primary-per-page \(count\)/, "the failing check reaches the agent");
    return toolReply(`${id}-fix`, "patch_spec", HOLD_SECONDARY);
  },
  textReply("Hold room stays secondary: a page holds one primary action."),
];

const HOLD_RULE_DRAFT = {
  id: "hold-room-secondary",
  title: "Hold room is always a secondary action",
  reason: "The agent made Hold room primary twice and had to fix it each time.",
  rules: { add: [{ type: "requires", id: "hold-room-secondary", select: { text: "Hold room" }, must: { role: "secondary-action" } }] },
  examples: { pass: [{ name: "as-is" }], fail: [{ name: "hold-primary", files: { "pages/booking.json": SECOND_PRIMARY(SPEC_BOOKING) }, flagged_by: { rule: "hold-room-secondary" } }] },
};

test("the loop notices a rule the agent fixed in two turns: the suggestion appears, accepting sends the evidence, and the agent drafts a proposal", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await enterKey(page, { remember: true });
  api.script(breakAndFix("one"));
  await ask(page, "Make Hold room stand out");
  assert.equal(await turnEnded(page), "done");
  assert.equal(await page.getByTestId("loop-suggestion").count(), 0, "one fix is not a pattern");
  api.script(breakAndFix("two"));
  await ask(page, "Try Hold room as a primary button again");
  assert.equal(await turnEnded(page), "done");
  const suggestion = page.getByTestId("loop-suggestion");
  await suggestion.waitFor();
  // A second primary breaks three rules at once, fixed in the same two turns: one pattern, not three.
  assert.equal(await suggestion.getAttribute("data-pattern"), "rule:one-primary-per-page+primary-is-rank-1+rank-2-secondary");
  assert.match(await suggestion.textContent(), /^This keeps coming up\. Ask the agent to propose a rule\?/);
  assert.equal(await suggestion.getByTestId("loop-summary").textContent(), 'The agent fixed "one-primary-per-page", "primary-is-rank-1" and "rank-2-secondary" in 2 separate turns.');
  await suggestion.getByText("The evidence").click();
  assert.equal(await suggestion.getByTestId("loop-evidence").locator("li").count(), 2);
  assert.equal(api.left(), 0, "the suggestion sends nothing by itself");
  await shot(page, "loop-suggestion-light");
  await shotDark(page, "loop-suggestion-dark");
  api.script([
    (body) => {
      const text = lastMessage(body);
      assert.match(text, /^This keeps coming up with the rules "one-primary-per-page", "primary-is-rank-1" and "rank-2-secondary"\. "one-primary-per-page" says: Each page holds at most 1 primary action\./);
      assert.match(text, /turn "Make Hold room stand out": "one-primary-per-page", "primary-is-rank-1" and "rank-2-secondary" failed, and all passed by the turn's end\./);
      assert.match(text, /turn "Try Hold room as a primary button again": .* failed, and all passed by the turn's end\./);
      assert.match(text, /Draft a proposal with draft_proposal .* passing and failing examples that prove it/);
      return toolReply("draft", "draft_proposal", HOLD_RULE_DRAFT, "Hold room keeps drifting to primary; a rule can say it stays secondary.");
    },
    textReply("I drafted hold-room-secondary for you to review."),
  ]);
  await suggestion.getByRole("button", { name: "Ask the agent to propose a rule" }).click();
  await page.waitForFunction(() => document.querySelectorAll(".chat-reply").length === 3);
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await page.locator('.chat-proposal[data-proposal="hold-room-secondary"]').waitFor();
  assert.equal(await page.getByTestId("loop-suggestion").count(), 0, "answered, the suggestion stays quiet");
  // What the loop read is kept with the chat: after a reload the proposal is open and the answered pattern stays quiet.
  await page.reload();
  await measured(page, 1);
  await page.locator('.chat-proposal[data-proposal="hold-room-secondary"]').waitFor();
  assert.equal(await page.getByTestId("loop-suggestion").count(), 0);
  await mainView(page, "Proposals").click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="hold-room-secondary"]').getAttribute("data-status"), "open");
});

test("the loop's suggestion never appears after a single fix, nor after turns that fix nothing", async ({ browser, base, api }) => {
  const { page } = await openApp(browser, base);
  await measured(page, 1);
  await enterKey(page, { remember: true });
  api.script(breakAndFix("only"));
  await ask(page, "Make Hold room stand out");
  assert.equal(await turnEnded(page), "done");
  api.script([textReply("Book room is the page's one primary action.")]);
  await ask(page, "Which action is primary?");
  assert.equal(await turnEnded(page), "done");
  assert.equal(await page.getByTestId("loop-suggestion").count(), 0);
  await page.reload();
  await measured(page, 1);
  await page.locator(".chat-reply").nth(1).waitFor();
  assert.equal(await page.getByTestId("loop-suggestion").count(), 0, "nor after a reload");
});

const REQUEST_DRAFT = {
  id: "date-before-rooms",
  title: "The date question comes before the room cards",
  reason: "Two variants were rejected for asking the date after the rooms.",
  needs_rule_type: {
    checks: "On a booking page, the date question is drawn above the first room card.",
    why_not: "No rule type compares the order of two elements on a page: count, containment and slot read what is there and where it nests, not which comes first.",
    pass: [{ name: "date-first", description: "The date question, then the room cards." }],
    fail: [{ name: "rooms-first", description: "The room cards, then the date question.", snippet: "<RoomCards />\n<DateQuestion />" }],
  },
};

test("a request for a new rule type shows plainly as a code change, cannot be approved or adopted, and copies its request", async ({ browser, base, api }) => {
  const { page, context } = await openApp(browser, base);
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(base).origin });
  await measured(page, 1);
  await draftByAgent(page, api, REQUEST_DRAFT);
  const card = page.locator('.chat-proposal[data-proposal="date-before-rooms"]').last();
  assert.equal(await card.textContent(), "Asked for a new kind of ruleThe date question comes before the room cardsAsks for a kind of rule the app can't check yet. It needs a code change first.Review the request");
  assert.match(lastMessage(api.requests.at(-1).body), /^Saved request "date-before-rooms" for a new rule type as open\./);
  await card.getByRole("button", { name: "Review the request" }).click();
  await page.locator('.review[data-proposal="date-before-rooms"][data-request]').waitFor();
  const banner = page.getByTestId("rule-type-request");
  assert.match(await banner.textContent(), /^This can't be accepted here: it needs a code change first/);
  assert.equal(await page.getByTestId("request-refusal").getAttribute("data-code"), "needs-rule-type", "core's own refusal is in the details");
  for (const name of ["Accept", "Approve", "Adopt"]) assert.equal(await page.getByRole("button", { name, exact: true }).count(), 0, `a request offers no ${name}`);
  assert.deepEqual(await page.getByTestId("review-actions").getByRole("button").allTextContents(), ["Ask the agent for changes", "Decline"]);
  assert.match(await page.getByTestId("review-actions").textContent(), /^There is nothing to accept\./);
  assert.equal(await page.getByTestId("request-checks").textContent(), REQUEST_DRAFT.needs_rule_type.checks);
  assert.equal(await page.getByTestId("request-why-not").textContent(), REQUEST_DRAFT.needs_rule_type.why_not);
  assert.equal(await page.locator('[data-example="rooms-first"][data-expect="fail"]').count(), 1);
  await banner.getByRole("button", { name: "Copy the request to file" }).click();
  await page.locator('[data-testid="request-copied"][data-state="copied"]').waitFor();
  const copied = await page.evaluate(() => window.navigator.clipboard.readText());
  assert.equal(copied, await page.getByTestId("request-text").inputValue(), "what is copied is what the page shows");
  assert.match(copied, /^# New rule type: The date question comes before the room cards\n\n/);
  for (const part of ["## What the rule should check", "## Why the vocabulary cannot express it", "## Must pass\n\n- **date-first**: The date question, then the room cards.", "## Must fail\n\n- **rooms-first**", "<RoomCards />", "Proposal `date-before-rooms`, drafted by agent"]) assert.ok(copied.includes(part), `the request has ${part}`);
  await shot(page, "rule-type-request-light");
  await shotDark(page, "rule-type-request-dark");
  await page.getByRole("button", { name: "← All proposals" }).click();
  const row = page.locator('.proposal-cards [data-proposal="date-before-rooms"]');
  assert.equal(await row.getAttribute("data-status"), "open");
  assert.equal(await row.getByTestId("proposal-plain").textContent(), "Asks for a kind of rule the app can't check yet. It needs a code change first.");
  // Declined once filed, like any proposal, with a note.
  await row.getByRole("button", { name: REQUEST_DRAFT.title }).click();
  await page.getByRole("button", { name: "Decline", exact: true }).click();
  await page.getByLabel("Why decline it?").fill("Filed as an issue against core.");
  await page.getByRole("button", { name: "Decline proposal" }).click();
  await page.locator('.review[data-proposal="date-before-rooms"][data-status="declined"]').waitFor();
});

// ---- a new project, from the wizard ---------------------------------------------

/** Waits until every role card's preview frame has answered. */
async function rolePreviewsDrawn(page) {
  await page.waitForFunction(() => {
    const previews = [...document.querySelectorAll('[data-testid="role-preview"]')];
    return previews.length === 6 && previews.every((element) => ["measured", "failed", "none"].includes(element.dataset.state ?? ""));
  }, null, { timeout: 90000 });
}

const roleCard = (page, role) => page.locator(`[data-role="${role}"]`);
const roleFrame = (page, title) => page.frameLocator(`iframe[title="${title} preview"]`);

/** Opens the wizard from the board, names the product and picks a shipped library, up to the roles step with its previews drawn. */
async function wizardToRoles(page, name, library) {
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Product name").fill(name);
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("radio", { name: new RegExp(`^${library}`) }).check();
  await page.getByTestId("library-facts").waitFor();
  await page.getByRole("button", { name: "Next" }).click();
  await page.locator(".role-grid").waitFor({ timeout: 60000 });
  await rolePreviewsDrawn(page);
}

/** From the review step: waits for the starter's measured verdict, creates the project and waits for its board. */
async function createFromReview(page) {
  await page.waitForSelector('[data-testid="starter-verdict"]:not([data-state="measuring"])', { timeout: 90000 });
  assert.equal(await page.getByTestId("starter-verdict").getAttribute("data-state"), "pass", `the starter page passes every rule, measured, before it is created: ${await page.getByTestId("starter-verdict").textContent()}`);
  await page.getByTestId("create-project").click();
  await measured(page, 1);
}

/** Exports the open project and returns the file's text. */
async function exportedText(page) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  return { name: download.suggestedFilename(), text: readFileSync(await download.path(), "utf8") };
}

/** The new project's board passes every rule; a reload comes back to it with the same report; its export imports into a fresh browser as the same file. */
async function passesReloadsAndRoundTrips(page, browser, base, { id, rules }) {
  const first = await report(page);
  assert.equal(first.status, "pass", `the new project's board passes every rule: ${JSON.stringify(first.rules.filter((rule) => rule.status !== "pass").map((rule) => [rule.rule, rule.status, rule.findings.slice(0, 2).map((finding) => finding.message)]))}`);
  assert.equal(first.rules.length, rules + 1, "every rule in force ran, and the extract rule");
  assert.ok(first.rules.every((rule) => rule.status === "pass"), "none is left not run: every frame was measured");
  await page.reload();
  await measured(page, 1);
  assert.equal(await page.getByRole("combobox", { name: "Project" }).inputValue(), id, "a reload comes back to the project that was open");
  assert.deepEqual(await report(page), first, "the same report after a reload");
  const exported = await exportedText(page);
  assert.equal(exported.name, `${id}.design-harness.json`);
  const file = join(mkdtempSync(join(tmpdir(), "design-harness-wizard-")), exported.name);
  writeFileSync(file, exported.text);
  const other = await openApp(browser, base);
  await measured(other.page, 1);
  await other.page.locator('[data-testid="import-file"]').setInputFiles(file);
  await eventually(other.page, () => other.page.getByRole("combobox", { name: "Project" }).inputValue().catch(() => ""), (value) => value === id, "the imported project opens");
  await measured(other.page, 1);
  assert.deepEqual(await report(other.page), first, "the imported project gives the same report");
  assert.equal((await exportedText(other.page)).text, exported.text, "its export is the file that was imported, byte for byte");
  assert.deepEqual(other.errors, []);
  await other.context.close();
  return JSON.parse(exported.text);
}

test("new project on Todae: named, roles confirmed by eye with a correction and its reason, a starter that passes every rule, kept on reload, and round-tripped", async ({ browser, base }) => {
  const { page, context, errors } = await openApp(browser, base);
  await measured(page, 1);
  await page.getByRole("button", { name: "New project" }).click();
  // Step 1: the name, and the id core gives it.
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await page.getByRole("alert").first().textContent()) ?? "", /needs a name/, "core refuses a project with no name, on the name step");
  await page.getByLabel("Product name").fill("Ledger");
  assert.match((await page.getByTestId("project-id").textContent()) ?? "", /ledger/);
  await page.getByRole("button", { name: "Next" }).click();
  // Step 2: a library must be picked.
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await page.getByTestId("library-problem").textContent()) ?? "", /Pick a library first/);
  await page.getByRole("radio", { name: /^Todae/ }).check();
  assert.match((await page.getByTestId("library-facts").textContent()) ?? "", /@tounsoo\/todae.*0\.11\.3/s);
  await page.getByRole("button", { name: "Next" }).click();
  // Step 3: each role is drawn live, with Todae's own styles, in a frame sandboxed as the board's are.
  await page.locator(".role-grid").waitFor();
  await rolePreviewsDrawn(page);
  assert.deepEqual(await page.locator('[data-testid="role-preview"] iframe').evaluateAll((frames) => [...new Set(frames.map((frame) => frame.getAttribute("sandbox")))]), ["allow-scripts"], "every preview frame is sandboxed without allow-same-origin");
  assert.deepEqual(await roleFrame(page, "Primary action").getByRole("button").allTextContents(), ["variant: primary", "no variant"], "the primary action is drawn once with its value and once with no prop");
  assert.ok((await roleFrame(page, "Primary action").locator('link[rel="stylesheet"], style').count()) > 0, "the frame carries the library's stylesheet");
  assert.equal(await roleFrame(page, "Disclosure").locator("details > summary").textContent(), "Section name");
  assert.equal(await roleFrame(page, "Question").getByLabel("Your answer").count(), 1, "the question is a labelled field");
  assert.match((await roleCard(page, "primary-action").textContent()) ?? "", /Medium confidence.*whenMissing is true/s, "the card shows core's confidence and evidence");
  assert.equal(await roleCard(page, "primary-action").getByTestId("role-mapping").textContent(), 'Button.Root with variant "primary" (or no variant)');
  // Nothing is used until it is accepted or changed.
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await page.getByTestId("roles-problem").textContent()) ?? "", /6 roles need a decision/);
  assert.match((await roleCard(page, "question").getByRole("alert").textContent()) ?? "", /role "question" is not confirmed/, "core's refusal is on the card it names");
  await page.getByTestId("accept-all").click();
  assert.equal(await page.getByTestId("roles-left").textContent(), "Every drafted role is decided.");
  // A correction: a switch asks a question too. It needs a reason, in core's words, and the preview follows the pick.
  const question = roleCard(page, "question");
  await question.getByText("Pick another part").click();
  await question.getByRole("checkbox", { name: "Switch.Root", exact: true }).check();
  assert.equal(await question.getByTestId("role-status").textContent(), "Changed by you");
  assert.equal(await question.getByTestId("role-mapping").textContent(), "Field.Root or Switch.Root");
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await question.getByRole("alert").textContent()) ?? "", /the correction of "question" gives no reason/);
  await question.getByLabel("Why the change").fill("A switch asks a yes or no question too.");
  await rolePreviewsDrawn(page);
  await eventually(page, () => roleFrame(page, "Question").getByRole("switch").count(), (count) => count === 1, "the preview draws the switch that was picked");
  await shot(page, "wizard-roles-todae");
  await page.getByRole("button", { name: "Next" }).click();
  // Step 4: the style props core proposes to exclude, to accept or change.
  assert.match((await page.getByTestId("excluded-props").textContent()) ?? "", /2 style props of @tounsoo\/todae excluded/);
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await page.getByRole("alert").first().textContent()) ?? "", /the excluded props are not confirmed/);
  await page.getByTestId("exclusion-accept").click();
  await page.getByRole("button", { name: "Next" }).click();
  // Step 5: a task with its budget, the ranked actions, the caps.
  await page.getByLabel("Task 1", { exact: true }).fill("Pay an invoice");
  await page.getByLabel("Most steps").fill("2");
  await page.getByLabel("Rank 1, the primary action").fill("");
  await page.getByRole("button", { name: "Review" }).click();
  assert.match((await page.getByRole("alert").first().textContent()) ?? "", /the primary action needs its text/, "core refuses rule inputs no rule could read, on their step");
  await page.getByLabel("Rank 1, the primary action").fill("Pay now");
  await page.getByLabel("Rank 2, a secondary action").fill("");
  assert.deepEqual(await page.getByTestId("inventory").locator("span").allTextContents(), ["Alert", "Badge", "Button", "Card", "Disclosure", "EmptyState", "Field", "Label", "Stack", "Switch", "Table", "Text"], "the inventory holds the parts the roles map to, the corrected one included");
  await page.getByRole("button", { name: "Review" }).click();
  // Step 6: core's project, and its starter drawn and measured before anything is saved.
  assert.match((await page.getByTestId("review-summary").textContent()) ?? "", /Ledger.*ledger.*Field\.Root or Switch\.Root \(changed by you\).*Pay an invoice, in 2 steps.*1\. Pay now \(primary\).*without rank-2-secondary/s);
  assert.equal(await page.getByTestId("review-rules").textContent(), "28", "the built-in rules and Todae's own, less the one that reads a rank the project lacks");
  await createFromReview(page);
  // The board: the new project, its starter, every rule passing as drawn.
  assert.equal(await page.getByRole("combobox", { name: "Project" }).inputValue(), "ledger");
  assert.deepEqual(await page.getByRole("combobox", { name: "Project" }).locator("option").allTextContents(), ["Ledger", "Nook"]);
  assert.match((await page.getByTestId("notice").textContent()) ?? "", /Ledger was created.*28 rules in force/s);
  const start = (await liveFrame(page, 'start at desktop'));
  assert.equal(await start.getByRole("heading", { level: 1 }).textContent(), "Ledger");
  assert.deepEqual(await start.getByRole("button").allTextContents(), ["Pay now"]);
  assert.match((await (await liveFrame(page, 'pay-an-invoice-done at phone')).locator("body").textContent()) ?? "", /Done: Pay an invoice/);
  await shot(page, "wizard-board-todae");
  // The Project view keeps how each role was decided, the reason included.
  await mainView(page, "Project").click();
  await page.getByText("Technical details").click();
  assert.equal(await page.getByTestId("confirmed-question").textContent(), "Changed from the draft: A switch asks a yes or no question too.");
  assert.equal(await page.getByTestId("confirmed-action").textContent(), "As drafted (high confidence)");
  await mainView(page, "Canvas").click();
  const file = await passesReloadsAndRoundTrips(page, browser, base, { id: "ledger", rules: 28 });
  assert.deepEqual(file.project.library.roles.question, { components: ["Field.Root", "Switch.Root"] });
  assert.equal(file.project.library.confirmed.roles.find((entry) => entry.role === "question").why, "A switch asks a yes or no question too.");
  assert.deepEqual(file.project.inputs.tasks, [{ id: "pay-an-invoice", description: "Pay an invoice", successState: "pay-an-invoice-done", maxSteps: 2 }]);
  assert.deepEqual(file.prototypes.map((item) => item.id), ["starter"]);
  // The projects switch: Nook is still there, as it was.
  await page.getByRole("combobox", { name: "Project" }).selectOption("nook");
  await page.locator('iframe[title="rooms-list at desktop"]').waitFor({ state: "attached" });
  await measured(page, 1);
  assert.equal((await report(page)).status, "pass");
  assert.equal((await page.locator(".shell-prototype-name").textContent()).trim(), "Booking", "with its one seeded prototype");
  assert.deepEqual(errors, []);
  await context.close();
});

test("new project on Mantine: every variant drawn to pick from, a role with no part says what leaves, a correction with its reason, and a board that passes every rule", async ({ browser, base }) => {
  const { page, context, errors } = await openApp(browser, base);
  await measured(page, 1);
  await wizardToRoles(page, "Fieldnotes", "Mantine");
  // Mantine's own parts, with Mantine's own styles, inside its provider.
  const primary = roleFrame(page, "Primary action");
  assert.deepEqual(await primary.locator("button.mantine-Button-root").allTextContents(), ["variant: filled", "no variant"]);
  assert.equal(await roleFrame(page, "Disclosure").locator(".mantine-Accordion-control").textContent(), "Section name");
  assert.equal(await roleFrame(page, "Question").getByLabel("Your answer").count(), 1);
  // Every value of the button's variant, drawn to pick from by eye.
  const primaryCard = roleCard(page, "primary-action");
  await primaryCard.getByText("Pick other values").click();
  const all = (await liveFrame(page, 'Every variant of Button'));
  await eventually(page, () => all.locator("button.mantine-Button-root").allTextContents().catch(() => []), (texts) => texts.length === 8, "every variant of Mantine's Button is drawn");
  assert.deepEqual(await primaryCard.getByRole("group", { name: "Values for Primary action" }).getByRole("checkbox", { checked: true }).count(), 1);
  // A role left with no part: what core's missingRoleEffects says leaves the project, before anything is decided.
  const disclosure = roleCard(page, "disclosure");
  await disclosure.getByText("Pick another part").click();
  await disclosure.getByRole("checkbox", { name: "Accordion.Item", exact: true }).uncheck();
  assert.equal(await disclosure.getByTestId("role-status").textContent(), "No part, by your choice");
  const effects = (await disclosure.getByTestId("role-effects").textContent()) ?? "";
  assert.match(effects, /6 rules leave the project/);
  for (const rule of ["counted-parts-reached", "disclosed-sections", "disclosure-depth", "disclosures-per-page", "primary-outside-disclosure", "visible-questions"]) assert.ok(effects.includes(rule), `the card names ${rule}`);
  await disclosure.getByRole("button", { name: "Back to the draft" }).click();
  // The correction Tally made: an amount is a question too.
  const question = roleCard(page, "question");
  await question.getByText("Pick another part").click();
  await question.getByRole("checkbox", { name: "NumberInput", exact: true }).check();
  await question.getByLabel("Why the change").fill("An amount is a question too: NumberInput takes one answer as TextInput does.");
  await page.getByTestId("accept-all").click();
  await rolePreviewsDrawn(page);
  await eventually(page, () => roleFrame(page, "Question").locator("input").count(), (count) => count === 2, "the preview draws both question parts");
  await shot(page, "wizard-roles-mantine");
  await page.getByRole("button", { name: "Next" }).click();
  assert.match((await page.getByTestId("excluded-props").textContent()) ?? "", /56 style props of @mantine\/core excluded.*MantineStyleProps/s);
  await page.getByTestId("exclusion-accept").click();
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("button", { name: "Review" }).click();
  assert.equal(await page.getByTestId("review-rules").textContent(), "29");
  await createFromReview(page);
  const start = (await liveFrame(page, 'start at desktop'));
  assert.equal(await start.locator("h1.mantine-Title-root").textContent(), "Fieldnotes");
  assert.deepEqual(await start.locator("button.mantine-Button-root").allTextContents(), ["Not now", "Continue"]);
  assert.equal(await start.locator(":root").getAttribute("data-mantine-color-scheme"), "light");
  assert.equal(await (await liveFrame(page, 'start at phone')).locator(":root").getAttribute("data-mantine-color-scheme"), "dark");
  await shot(page, "wizard-board-mantine");
  const file = await passesReloadsAndRoundTrips(page, browser, base, { id: "fieldnotes", rules: 29 });
  assert.deepEqual(file.project.library.roles.question, { components: ["TextInput", "NumberInput"] });
  assert.deepEqual(file.project.library.root, { component: "MantineProvider", schemeProp: "forceColorScheme" });
  assert.equal(file.project.library.excludedProps.length, 56);
  assert.ok(file.project.inventories.components.includes("NumberInput"), "the corrected part is inventoried");
  assert.ok(Object.keys(file.project.library.parts).every((part) => [...file.project.inventories.components, "MantineProvider"].includes(part.split(".")[0])), "the config carries the description of what it inventories, not Mantine's whole 3 MB");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a description file: a shipped library's is read, one this deployment does not serve stops at the library step, and a file that is not a description is refused", async ({ browser, base }) => {
  const { page, context, errors } = await openApp(browser, base);
  await measured(page, 1);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Product name").fill("Imported");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByRole("radio", { name: /^Import a description file/ }).check();
  const dir = mkdtempSync(join(tmpdir(), "design-harness-description-"));
  const write = (name, value) => {
    writeFileSync(join(dir, name), JSON.stringify(value));
    return join(dir, name);
  };
  await page.getByTestId("description-file").setInputFiles(write("notes.json", { hello: 1 }));
  assert.match((await page.getByTestId("library-problem").textContent()) ?? "", /notes\.json is not a library description/);
  // A well-formed description of a package the vendor build does not serve: the app says so, and goes no further.
  await page.getByTestId("description-file").setInputFiles(write("acme.json", { package: "@acme/ui", version: "1.0.0", parts: { Button: { props: {}, content: "children", events: ["press"] } } }));
  assert.match((await page.getByTestId("library-facts").textContent()) ?? "", /@acme\/ui.*1\.0\.0/s);
  await page.getByRole("button", { name: "Next" }).click();
  await eventually(page, () => page.getByTestId("library-problem").textContent().catch(() => ""), (text) => /This deployment cannot render @acme\/ui 1\.0\.0: the local package source has no @acme\/ui/.test(text ?? ""), "the library step says the deployment cannot render it");
  assert.equal(await page.locator(".role-grid").count(), 0, "the wizard does not go on to roles it could not draw");
  // The description of a library the deployment ships starts from that library's setup, and goes on.
  await page.getByTestId("description-file").setInputFiles(join(root, "..", "..", "packages", "core", "libraries", "todae-0.11.3.json"));
  await eventually(page, () => page.getByTestId("library-facts").textContent().catch(() => ""), (text) => /@tounsoo\/todae.*203/s.test(text ?? ""), "the description of Todae is read");
  assert.equal(await page.getByLabel("Stylesheets").inputValue(), "dist/todae.css");
  await page.getByRole("button", { name: "Next" }).click();
  await page.locator(".role-grid").waitFor({ timeout: 60000 });
  await rolePreviewsDrawn(page);
  assert.deepEqual(await roleFrame(page, "Action").getByRole("button").allTextContents(), ["Action"]);
  // Cancel leaves the store as it was.
  await page.getByRole("button", { name: "Cancel" }).click();
  await measured(page, 1);
  assert.equal(await page.getByRole("combobox", { name: "Project" }).count(), 0, "one project, as before");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the Tally example is added from New project, and the projects switch", async ({ browser, base }) => {
  const { page, context, errors } = await openApp(browser, base);
  await measured(page, 1);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByTestId("open-tally").click();
  await measured(page, 1);
  const projects = page.getByRole("combobox", { name: "Project" });
  assert.equal(await projects.inputValue(), "tally");
  assert.equal((await report(page)).status, "pass", "Tally's expense prototype passes every rule on the board");
  await projects.selectOption("nook");
  await page.locator('iframe[title="rooms-list at desktop"]').waitFor({ state: "attached" });
  await measured(page, 1);
  assert.equal(await projects.inputValue(), "nook");
  await page.reload();
  await measured(page, 1);
  assert.equal(await page.getByRole("combobox", { name: "Project" }).inputValue(), "nook", "the project last open is the one a reload shows");
  await page.getByRole("button", { name: "New project" }).click();
  assert.equal(await page.getByTestId("open-tally").textContent(), "Open the Tally example", "a stored Tally is opened, not added again");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a library that is not listed is requested on GitHub: the form is checked here, opens the issue form filled in, and stays pending in this browser", async ({ browser, base }) => {
  const { page, context, errors } = await openApp(browser, base);
  // Nothing reaches GitHub: the issue form's tab gets a page of our own.
  const opened = [];
  await context.route("https://github.com/**", (route) => {
    opened.push(route.request().url());
    return route.fulfill({ status: 200, contentType: "text/html", body: "<title>Issue form</title>" });
  });
  await measured(page, 1);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Product name").fill("Requested");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByText("Use a library that is not listed").click();
  const form = page.getByTestId("library-request");
  const send = form.getByTestId("request-library");
  // Nothing typed: each field says what it needs, and nothing opens.
  await send.click();
  assert.match((await form.getByTestId("request-error-package").textContent()) ?? "", /Give the package's name on npm/);
  assert.match((await form.getByTestId("request-error-version").textContent()) ?? "", /Give the exact version/);
  assert.equal(await form.getByTestId("request-error-stylesheets").count(), 0, "stylesheets may be left empty");
  assert.equal(await form.getByLabel("Package").getAttribute("aria-invalid"), "true");
  // Hostile and loose input, refused in plain words as it is typed.
  await form.getByLabel("Package").fill("foo; rm -rf /");
  await form.getByLabel("Exact version").fill("^1.2.0");
  await form.getByLabel("CSS files").fill("../../etc/passwd.css");
  assert.match((await form.getByTestId("request-error-package").textContent()) ?? "", /is not a package name this form takes/);
  assert.match((await form.getByTestId("request-error-version").textContent()) ?? "", /is a range, which can mean a different version tomorrow/);
  assert.match((await form.getByTestId("request-error-stylesheets").textContent()) ?? "", /is not a path inside the package/);
  await form.getByLabel("Exact version").fill("latest");
  assert.match((await form.getByTestId("request-error-version").textContent()) ?? "", /is a tag, which moves/);
  // A library the deployment already lists is picked above, not requested.
  await form.getByLabel("Package").fill("@tounsoo/todae");
  await form.getByLabel("Exact version").fill("0.11.3");
  await form.getByLabel("CSS files").fill("dist/todae.css");
  assert.match((await form.getByTestId("request-error-version").textContent()) ?? "", /already in the list above/);
  await shot(page, "wizard-request-errors");
  assert.equal(opened.length, 0, "nothing opens while the request is refused");
  // A good request: Enter in a field sends it (not the step), and GitHub's issue form opens in a new tab, filled in.
  await form.getByLabel("Package").fill("@acme/ui");
  await form.getByLabel("Exact version").fill("2.4.1");
  await form.getByLabel("CSS files").fill("dist/ui.css\ndist/theme.css");
  const [popup] = await Promise.all([page.waitForEvent("popup"), form.getByLabel("Exact version").press("Enter")]);
  await popup.waitForLoadState();
  const url = new URL(popup.url());
  assert.equal(`${url.origin}${url.pathname}`, "https://github.com/tounsoo/design-harness/issues/new");
  assert.deepEqual(Object.fromEntries(url.searchParams), { template: "library-request.yml", title: "Library request: @acme/ui 2.4.1", package: "@acme/ui", version: "2.4.1", stylesheets: "dist/ui.css\ndist/theme.css" });
  await popup.close();
  assert.equal(await page.getByTestId("library-problem").count(), 0, "Enter sent the request, not the step");
  assert.equal(await form.getByLabel("Package").inputValue(), "", "the fields clear for the next request");
  // Pending, with where its issue and pull request will be, since the app cannot ask GitHub.
  const pending = form.getByTestId("pending-request");
  assert.equal(await pending.count(), 1);
  assert.match((await pending.textContent()) ?? "", /Pending.*@acme\/ui.*2\.4\.1/s);
  assert.equal(decodeURIComponent((await pending.getByTestId("pending-issue").getAttribute("href")) ?? ""), 'https://github.com/tounsoo/design-harness/issues?q=is:issue label:library-request in:title "@acme/ui 2.4.1"');
  assert.equal(decodeURIComponent((await pending.getByTestId("pending-pull").getAttribute("href")) ?? ""), "https://github.com/tounsoo/design-harness/pulls?q=is:pr head:library-request/@acme/ui-2.4.1");
  assert.equal(await pending.getByTestId("pending-form").getAttribute("href"), url.toString());
  assert.equal(await pending.getByTestId("pending-issue").getAttribute("target"), "_blank");
  await form.scrollIntoViewIfNeeded();
  await pending.scrollIntoViewIfNeeded();
  await shot(page, "wizard-request-pending");
  await shotDark(page, "wizard-request-pending-dark");
  // Kept in this browser across a reload; a stored entry that is not a valid request is not shown.
  await page.evaluate(() => {
    const list = JSON.parse(localStorage.getItem("design-harness.library-requests") ?? "[]");
    list.push({ package: "$(id)", version: "1.0.0", stylesheets: [], at: "2026-11-19T00:00:00.000Z" });
    localStorage.setItem("design-harness.library-requests", JSON.stringify(list));
  });
  await page.reload();
  await measured(page, 1);
  await page.getByRole("button", { name: "New project" }).click();
  await page.getByLabel("Product name").fill("Requested");
  await page.getByRole("button", { name: "Next" }).click();
  await page.getByText("Use a library that is not listed").click();
  assert.deepEqual(await page.getByTestId("pending-request").evaluateAll((cards) => cards.map((card) => `${card.dataset.package} ${card.dataset.version}`)), ["@acme/ui 2.4.1"]);
  await page.getByRole("button", { name: "Forget the request for @acme/ui 2.4.1" }).click();
  assert.equal(await page.getByTestId("pending-requests").count(), 0);
  assert.equal(await page.evaluate(() => localStorage.getItem("design-harness.library-requests")), "[]");
  assert.deepEqual(errors, []);
  await context.close();
});

// ---- the Project and Proposals tabs as pictures --------------------------------

/** A palette tile, and its frame once the library has drawn it. */
const tile = (page, component) => page.locator(`[data-testid="palette"] .specimen[data-component="${component}"]`);
async function tileDrawn(page, component) {
  await tile(page, component).scrollIntoViewIfNeeded();
  await tile(page, component).locator('[data-testid="specimen-stage"][data-state="measured"]').waitFor({ timeout: 90000 });
}

test("the Project tab draws the palette live: each component in a sandboxed frame when scrolled to, with its roles and ranked actions", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  const boardFrames = await page.locator("iframe").count();
  await mainView(page, "Project").click();
  const palette = page.getByTestId("palette");
  await palette.waitFor();
  assert.deepEqual(await palette.locator(".specimen").evaluateAll((items) => items.map((item) => item.dataset.component)), ["Alert", "Button", "Card", "Disclosure", "EmptyState", "Field", "Label", "Stack", "Text"]);
  // Lazily: a tile far below has no frame until it is scrolled to.
  assert.equal(await tile(page, "Text").locator('[data-testid="specimen-stage"]').getAttribute("data-state"), "unseen");
  assert.equal(await tile(page, "Text").locator("iframe").count(), 0);
  assert.ok((await page.locator("iframe").count()) - boardFrames < 9, "not every tile has a frame yet");

  // Button: Todae itself draws one button per variant, the ranked actions written on their level.
  await tileDrawn(page, "Button");
  const frame = page.frameLocator('iframe[title="Button, drawn by @tounsoo/todae"]');
  assert.deepEqual(await frame.getByRole("button").allTextContents(), ["Book room", "Hold room", "ghost"]);
  assert.deepEqual(await tile(page, "Button").locator(".specimen-sample").evaluateAll((items) => items.map((item) => [item.dataset.sample, item.querySelector('[data-testid="specimen-rank"]')?.textContent ?? "", [...item.querySelectorAll(".role-tag")].map((tag) => tag.textContent)])), [
    ["Book room", "Rank 1", ["action", "primary action"]],
    ["Hold room", "Rank 2", ["action", "secondary action"]],
    ["ghost", "", ["action"]],
  ]);
  assert.match(await tile(page, "Button").textContent(), /variant primary, or none.*variant secondary/s);
  // The frame is the board's: sandboxed without allow-same-origin, a nonce CSP, and no network of its own.
  const iframe = tile(page, "Button").locator("iframe");
  assert.equal(await iframe.getAttribute("sandbox"), "allow-scripts");
  const srcdoc = await iframe.getAttribute("srcdoc");
  assert.match(srcdoc, /connect-src 'none'/);
  assert.match(srcdoc, /script-src [^;]*'nonce-[0-9a-f]+'/);
  // The primary button is drawn by the library, not by the app: its size is whatever the frame measured.
  const box = await frame.getByRole("button", { name: "Book room" }).boundingBox();
  assert.ok(box && box.width > 0 && box.height > 0);

  await tileDrawn(page, "Disclosure");
  assert.deepEqual(await tile(page, "Disclosure").locator(".role-tag").allTextContents(), ["disclosure", "disclosure summary"]);
  assert.equal(await page.frameLocator('iframe[title="Disclosure, drawn by @tounsoo/todae"]').locator("details").evaluate((element) => element.open), false, "shown closed, as a page opens it");
  await tileDrawn(page, "Field");
  assert.deepEqual(await tile(page, "Field").locator(".role-tag").allTextContents(), ["question"]);
  // A layout part draws no ink: it holds three of Todae's own badges, and the tile says so.
  await tileDrawn(page, "Stack");
  assert.match(await tile(page, "Stack").getByTestId("specimen-stand-in").textContent(), /draws no ink of its own: the three Badge\.Root inside are stand-ins/);
  assert.equal(await page.frameLocator('iframe[title="Stack, drawn by @tounsoo/todae"]').getByText(/^(One|Two|Three)$/).count(), 3);
  await tileDrawn(page, "Text");
  assert.equal(await page.frameLocator('iframe[title="Text, drawn by @tounsoo/todae"]').getByRole("heading", { name: "Heading" }).count(), 1);
  assert.equal(await page.getByTestId("palette-unplaced").count(), 0, "every role sits on a tile");
  await page.locator("#project-inventories").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(400);
  await shot(page, "project-palette-light");
  if (shots) {
    // In dark the tiles are drawn again, in the app's scheme: wait for the library before the picture.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.locator('[data-testid="palette"] [data-testid="specimen-stage"]:not([data-state="measured"])').first().waitFor({ state: "attached", timeout: 10000 }).catch(() => undefined);
    await page.waitForFunction(() => [...document.querySelectorAll('[data-testid="palette"] [data-testid="specimen-stage"]')].every((stage) => stage.dataset.state === "measured"), null, { timeout: 90000 });
    await page.waitForTimeout(400);
    await shot(page, "project-palette-dark");
  }
  assert.deepEqual(errors, []);
  await context.close();
});

// The library request workflow runs this on the library it adds, by its name in New project's list
// (E2E_LIBRARY, such as "@acme/ui 2.4.1"); it is not part of a run without one.
if (process.env.E2E_LIBRARY) {
  test(`a requested library: New project offers ${process.env.E2E_LIBRARY}, draws every role, and its starter passes every rule`, async ({ browser, base }) => {
    const label = process.env.E2E_LIBRARY;
    const { page, context, errors } = await openApp(browser, base);
    await measured(page, 1);
    await wizardToRoles(page, "Requested", label.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const states = await page.locator('[data-testid="role-preview"]').evaluateAll((previews) => previews.map((element) => element.dataset.state));
    assert.deepEqual(states, ["measured", "measured", "measured", "measured", "measured", "measured"], "every role's parts render in a frame");
    await page.getByTestId("accept-all").click();
    await page.getByRole("button", { name: "Next" }).click();
    if ((await page.getByTestId("exclusion-accept").count()) > 0) await page.getByTestId("exclusion-accept").click();
    await page.getByRole("button", { name: "Next" }).click();
    await page.getByRole("button", { name: "Review" }).click();
    await createFromReview(page);
    // Every rule in force, and the extract rule: the library's own count, whatever it is.
    const rules = (await report(page)).rules.length - 1;
    const file = await passesReloadsAndRoundTrips(page, browser, base, { id: "requested", rules });
    assert.equal(`${file.project.library.package} ${file.project.library.version}`, label);
    assert.deepEqual(errors, []);
    await context.close();
  });
}

test("the Project tab draws page types as slot diagrams, a length cap at its size, count caps and budgets in words with today's routes, and rules as grouped cards", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await mainView(page, "Project").click();
  // Page types: slots in the project's order, each as chrome, body or the primary slot, readable as a list.
  const booking = page.locator('[data-testid="slot-diagram"][data-page-type="booking"]');
  assert.deepEqual(await booking.locator(".slot").evaluateAll((items) => items.map((item) => [item.dataset.slot, item.dataset.slotKind])), [["title", "chrome"], ["facts", "chrome"], ["body", "body"], ["alternate", "chrome"], ["action", "primary"]]);
  assert.equal(await booking.getAttribute("aria-label"), "Slots of the booking page type, in the order the project lists them");
  assert.match(await page.locator('.page-type[data-page-type="booking"]').textContent(), /An action page: it ends in one primary action\..*5 slots, 3 of them chrome\. Primary slot: action\./);
  assert.match(await page.locator('.page-type[data-page-type="rooms"]').textContent(), /A collection page.*No primary slot\./);

  // Caps: a count cap in words with no picture, the px cap at its actual size, the direction in words, and the rules that read each.
  const caps = page.getByTestId("project-caps");
  assert.deepEqual(await caps.getByTestId("cap-meter").evaluateAll((items) => items.map((item) => item.dataset.cap)), ["MAX_DISCLOSURES_PER_PAGE", "MAX_DISCLOSURE_DEPTH", "MAX_VISIBLE_QUESTIONS", "TARGET_MIN_PX"]);
  const questions = caps.locator('[data-cap="MAX_VISIBLE_QUESTIONS"]');
  assert.equal(await questions.getByTestId("cap-words").textContent(), "at most 1");
  assert.equal(await questions.locator(".pip, svg.vis-svg").count(), 0, "a count cap reads whole in its words: no picture");
  assert.match(await questions.textContent(), /Visible questions.*at most 1.*stricter when lower.*One question per page/);
  assert.match(await caps.textContent(), /MAX_VISIBLE_QUESTIONS Read by the rule visible-questions\./);
  const size = await caps.getByTestId("cap-size").boundingBox();
  assert.deepEqual([Math.round(size.width), Math.round(size.height)], [24, 24], "the 24 px cap is drawn at 24 CSS px");
  assert.match(await caps.locator('[data-cap="TARGET_MIN_PX"]').textContent(), /at least 24 px, shown at its actual size.*stricter when higher/);

  // Budgets: the limit in words, and under it what core's flow facts say the open prototype's longest route takes today. No pips.
  const tasks = page.getByTestId("project-tasks");
  const book = tasks.locator('[data-task="book-room"]');
  assert.equal(await book.getByTestId("budget-limit").textContent(), "at most 3 steps");
  assert.equal(await tasks.locator(".pip").count(), 0);
  assert.equal(await book.getByTestId("budget-today").textContent(), "Booking's longest route today: 3 steps, at the limit.");
  assert.equal(await tasks.locator('[data-task="hold-room"]').getByTestId("budget-today").textContent(), "Booking's longest route today: 2 steps, at the limit.");
  assert.match(await page.getByTestId("project-ranking").textContent(), /1\. Book room \(primary\).*2\. Hold room \(secondary\).*Always behind a disclosure.*Room details/s);
  await page.getByTestId("project-tasks").scrollIntoViewIfNeeded();
  await shot(page, "project-limits-light");
  await shotDark(page, "project-limits-dark");

  // Rules: every rule is a card in one group, and the filter shows a group alone.
  const rules = page.getByTestId("project-rules");
  assert.equal(await rules.locator(".rule-card").count(), 29);
  assert.deepEqual(await rules.locator(".rule-group").evaluateAll((items) => items.map((item) => [item.dataset.group, item.querySelectorAll(".rule-card").length])), [["count", 10], ["where", 4], ["rendered", 6], ["inventory", 5], ["flow", 2], ["code", 2]]);
  assert.deepEqual(await rules.locator(".rule-glyph").evaluateAll((items) => items.map((item) => item.dataset.glyph)), ["target-size", "headings", "contrast", "first-view", "sideways"], "only a rule about how a rendered page looks has a picture");
  assert.match(await rules.locator('.rule-card[data-rule="one-primary-per-page"]').textContent(), /A page holds at most one primary action\..*Each page holds at most 1 primary action\./s);
  assert.equal(await rules.locator('.rule-card[data-rule="target-size"] .rule-glyph').getAttribute("data-glyph"), "target-size");
  await rules.evaluate((element) => element.scrollIntoView({ block: "start" }));
  await shot(page, "project-rules-light");
  await shotDark(page, "project-rules-dark");
  await rules.getByRole("button", { name: "As rendered (6)" }).click();
  assert.equal(await rules.locator(".rule-card").count(), 6);
  assert.deepEqual(await rules.locator(".rule-group").evaluateAll((items) => items.map((item) => item.dataset.group)), ["rendered"]);
  // The Proposals section is a short timeline; with none, it says so.
  assert.match(await page.getByTestId("project-history").textContent(), /Proposals \(0\).*No proposals yet\./s);
  assert.deepEqual(errors, []);
  await context.close();
});

test("Tally's palette is drawn by Mantine: its buttons by variant with the ranked actions, and its accordion closed", async ({ browser, base }) => {
  const { page, errors, context } = await openTally(browser, base);
  await mainView(page, "Project").click();
  const palette = page.getByTestId("palette");
  await palette.waitFor();
  assert.deepEqual(await palette.locator(".specimen").evaluateAll((items) => items.map((item) => item.dataset.component)), ["Accordion", "Button", "Card", "NumberInput", "Stack", "Text", "TextInput", "Title"]);
  await tileDrawn(page, "Button");
  const frame = page.frameLocator('iframe[title="Button, drawn by @mantine/core"]');
  assert.deepEqual((await frame.getByRole("button").allTextContents()).slice(0, 2), ["Submit expense", "Save draft"]);
  assert.ok((await frame.locator(".mantine-Button-root").count()) >= 2, "Mantine's own buttons");
  assert.deepEqual(await tile(page, "Button").locator('.specimen-sample[data-sample="Submit expense"] .role-tag').allTextContents(), ["action", "primary action"]);
  assert.match(await tile(page, "Button").locator('.specimen-sample[data-sample="Submit expense"]').textContent(), /variant filled, or none/);
  await tileDrawn(page, "Accordion");
  assert.deepEqual(await tile(page, "Accordion").locator(".role-tag").allTextContents(), ["disclosure", "disclosure summary"]);
  assert.equal(await page.frameLocator('iframe[title="Accordion, drawn by @mantine/core"]').getByRole("button", { name: "Section name" }).getAttribute("aria-expanded"), "false");
  await tileDrawn(page, "NumberInput");
  assert.deepEqual(await tile(page, "NumberInput").locator(".role-tag").allTextContents(), ["question"]);
  // Tally carries only its inventoried parts, so Mantine's Card stands in inside the Stack.
  await tileDrawn(page, "Stack");
  assert.match(await tile(page, "Stack").getByTestId("specimen-stand-in").textContent(), /the three Card inside are stand-ins/);
  await page.locator("#project-inventories").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(400);
  await shot(page, "project-palette-tally-light");
  assert.deepEqual(errors, []);
  await context.close();
});

test("the proposals list is cards that lead with the change in a plain sentence: a cap before and after, and a rule in its words", async ({ browser, base, api }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, {
    id: "two-questions",
    title: "Let the booking page ask two questions",
    reason: "Booking needs a date and a duration.",
    inventory: [{ op: "set-cap", name: "MAX_VISIBLE_QUESTIONS", value: 2 }],
    examples: { pass: [{ name: "as-is" }], fail: [{ name: "three-questions", flagged_by: { rule: "visible-questions" } }] },
  });
  await draftByAgent(
    page,
    api,
    {
      id: "book-without-hold",
      title: "Booking offers no second action",
      reason: "One action per booking page: holding a room confuses people.",
      rules: { add: [{ type: "count", id: "no-secondary-on-booking", scope: "page", pages: { types: ["booking"] }, select: { role: "secondary-action" }, max: 0 }] },
      examples: { pass: [{ name: "book-only", files: { "pages/booking.json": NO_HOLD } }], fail: [{ name: "with-hold", flagged_by: { rule: "no-secondary-on-booking" } }] },
    },
    { key: false },
  );
  await mainView(page, "Proposals").click();
  const cards = page.locator(".proposal-cards > li");
  assert.equal(await cards.count(), 2);
  const cap = page.locator('.proposal-cards [data-proposal="two-questions"]');
  // A limit before and after reads whole in the card's sentence: nothing is drawn, and no empty lead is left.
  assert.equal(await cap.getByTestId("proposal-plain").textContent(), "Visible questions: at most 2 (was at most 1).");
  assert.equal(await cap.getByTestId("proposal-preview").count(), 0);
  assert.equal(await cap.locator(".pip").count(), 0, "a count cap before and after is two limits in words");
  assert.equal(await cap.getByTestId("proposal-standing").textContent(), "Waiting for you");
  assert.doesNotMatch(await cap.textContent(), /two-questions|loosens|looser|must pass|must fail|cap\b/);
  const rule = page.locator('.proposal-cards [data-proposal="book-without-hold"]');
  assert.equal(await rule.getByTestId("proposal-plain").textContent(), 'New rule: Each "booking" page holds no secondary actions.');
  assert.equal(await rule.locator(".rule-glyph").count(), 0, "a count rule has no picture, only its words");
  assert.equal(await rule.getByTestId("proposal-preview").count(), 0);
  // The cards waiting for the person are marked, in words and with an edge, and say who each is from.
  assert.deepEqual(await cards.evaluateAll((items) => items.map((item) => item.querySelector(".proposal-card").hasAttribute("data-waiting"))), [true, true]);
  assert.match(await rule.textContent(), /Booking offers no second actionSuggested by the agent, /);
  await shot(page, "proposals-cards-light");
  await shotDark(page, "proposals-cards-dark");
  // The review page says the moved cap the same way, and what a looser limit lets through; core's figure of it and its reason for the class are in the details.
  await cap.getByRole("button", { name: "Let the booking page ask two questions" }).click();
  await page.locator('.review[data-proposal="two-questions"]').waitFor();
  assert.equal(await page.getByTestId("review-plain").textContent(), "Visible questions: at most 2 (was at most 1).");
  assert.deepEqual(await page.getByTestId("review-looser").locator("li").allTextContents(), ["Something gets looser: a screen that is flagged for it today may pass afterwards."]);
  assert.equal(await page.locator('[data-testid="op-figures"] [data-testid="cap-change"]').getAttribute("data-moved"), "looser");
  assert.deepEqual(await page.locator('[data-testid="op-figures"] [data-testid="cap-change"]').getByTestId("cap-words").allTextContents(), ["at most 1", "at most 2"]);
  assert.match(await page.locator('[data-testid="op-figures"] [data-testid="cap-change"]').textContent(), /looser: this cap is stricter when lower/);
  assert.equal(await page.locator('.review [data-testid="class-scale"]').getAttribute("data-class"), "loosens-or-removes");
  assert.deepEqual(errors, []);
  await context.close();
});

// ---- removing and changing a rule, from its card -------------------------------

const QUESTION = '"answer": { "$bindState": "/duration" } }, "children": [] },';
/** `count` more primary Book room buttons, passed into the question layout's hint slot: `count + 1` primary actions, which one-primary-per-page flags and no other rule does. */
const MORE_PRIMARIES = (count) => (text) => {
  const keys = Array.from({ length: count }, (_, index) => `book-early-${index + 1}`);
  return text.replace(QUESTION, `"answer": { "$bindState": "/duration" } }, "slots": { "hint": [${keys.map((key) => `"${key}"`).join(", ")}] }, "children": [] },\n${keys.map((key) => `    "${key}": { "type": "Button.Root", "props": { "text": "Book room" }, "children": [] },`).join("\n")}`);
};
/** A second question in the booking page's body, which visible-questions flags and no other rule does. */
const SECOND_QUESTION = (text) =>
  text
    .replace('"body": ["question", "details"]', '"body": ["question", "question-again", "details"]')
    .replace('    "hold": {', '    "question-again": { "type": "Layout", "props": { "id": "select-question", "label": "Starting when?", "choices": { "$state": "/durations" }, "answer": { "$bindState": "/start" } }, "children": [] },\n    "hold": {');

/**
 * Imports the open Nook project again with `prototypes` in place of its one:
 * each is the seeded Booking with a change to its booking page, or to its flow. `project`
 * changes the config. The two light views only, so each prototype is eight
 * frames. The first prototype opens, and this waits until it is measured.
 */
async function importNook(page, prototypes, project = (config) => config) {
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const exported = JSON.parse(readFileSync(await download.path(), "utf8"));
  const seed = exported.prototypes[0].prototype;
  const file = join(mkdtempSync(join(tmpdir(), "design-harness-rules-")), "nook.design-harness.json");
  const config = project({ ...exported.project, views: exported.project.views.filter((view) => !view.name.endsWith("-dark")) });
  const made = prototypes.map(({ id, name, change, flow }) => {
    const before = seed.files["pages/booking.json"];
    const after = change ? change(before) : before;
    if (change) assert.notEqual(after, before, `the change for ${name} changes nothing`);
    // `flow` changes the prototype's flow instead of, or as well as, its booking page.
    return { id, name, prototype: { ...seed, ...(flow ? { flow: flow(seed.flow) } : {}), files: { ...seed.files, "pages/booking.json": after } } };
  });
  writeFileSync(file, JSON.stringify({ ...exported, project: config, prototypes: made }));
  await page.locator('[data-testid="import-file"]').setInputFiles(file);
  const frames = SCENARIOS.length * config.views.length;
  await page.waitForFunction((count) => {
    const cards = [...document.querySelectorAll(".board .frame-card")];
    return cards.length === count && cards.every((card) => card.dataset.state === "measured") && document.querySelector(".checks[data-measured]") !== null;
  }, frames, { timeout: 60000 });
}

const ruleCard = (page, id) => page.locator(`.rule-card[data-rule="${id}"]`);

/** Opens a rule's remove or change flow from its card in the Project view, and waits for core's reading of the project. */
async function openRuleFlow(page, id, kind) {
  await mainView(page, "Project").click();
  await ruleCard(page, id).getByRole("button", { name: new RegExp(`^${kind} this rule…`) }).click();
  const dialog = page.getByRole("dialog", { name: `${kind} this rule` });
  await dialog.waitFor();
  return dialog;
}

/** A limit's number in the change flow: typed and committed, as a person leaving the field commits it. */
async function setLimit(dialog, key, value) {
  const input = dialog.locator(`.rule-limit[data-limit="${key}"]`).getByRole("spinbutton");
  await input.fill(String(value));
  await input.press("Tab");
}

/** The open prototype's report once it no longer changes with the config: read on the canvas after an adoption. */
async function reportWhen(page, accept, message) {
  await mainView(page, "Canvas").click();
  return eventually(page, async () => ((await page.locator(".checks[data-measured]").count()) > 0 ? report(page) : null), (value) => value !== null && accept(value), message);
}

test("a person removes a rule from its card: the proposal needs no examples, and once adopted the rule and its findings are gone and nothing else changes", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await importNook(page, [
    { id: "booking-spec", name: "Booking", change: MORE_PRIMARIES(1) },
    { id: "two-questions", name: "Two questions", change: SECOND_QUESTION },
  ]);
  const before = await report(page);
  assert.deepEqual(failing(before), ["one-primary-per-page"]);
  assert.equal(before.findings.length, 1);

  const dialog = await openRuleFlow(page, "one-primary-per-page", "Remove");
  // The rule in the card's sentence and in core's words.
  assert.match(await dialog.textContent(), /A page holds at most one primary action\./);
  assert.equal((await dialog.getByTestId("rule-words").textContent()).trim(), "Each page holds at most 1 primary action.");
  // Core's reading of every prototype in the project with the rule gone, each measured in frames.
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "Nothing that works today would stop working. 1 of 2 prototypes would start passing.");
  assert.deepEqual(await dialog.locator(".rule-impact > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.effect])), [
    ["Booking", "clears"],
    ["Two questions", "same"],
  ]);
  assert.equal(await words(dialog.locator('.rule-impact > li[data-prototype="Booking"]')), "Booking Would start passing.");
  // Two questions fails another rule today, which this leaves alone.
  assert.equal(await words(dialog.locator('.rule-impact > li[data-prototype="Two questions"]')), "Two questions No change: it needs fixing today, and still would.");
  assert.doesNotMatch(await dialog.getByTestId("rule-impact").textContent(), /one-primary-per-page|finding/, "the impact names no rule id");
  assert.equal(await dialog.getByTestId("rule-retired").count(), 0, "no adopted proposal keeps an example of a built-in rule");
  // A removal takes no examples: it adds nothing an example could show firing, and the impact above is what it does.
  assert.equal(await dialog.locator(".rule-examples > li").count(), 0);
  assert.match(await dialog.getByTestId("rule-no-examples").textContent(), /A removal needs none/);
  assert.equal(await dialog.getByTestId("rule-needs").count(), 0);
  await shotOf(dialog.getByTestId("rule-impact"), "rule-remove-dialog-impact-light");
  await shot(page, "rule-remove-light");
  await shotDark(page, "rule-remove-dark");

  // Why is required.
  await dialog.getByRole("button", { name: "Open the proposal" }).click();
  assert.match(await dialog.getByRole("alert").filter({ hasText: "Say why" }).textContent(), /Say why: a proposal needs its reason\./);
  await dialog.getByRole("textbox", { name: "Why" }).fill("Booking early is a second primary action, and we want both.");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();

  // It is an open proposal by the person, on its review page: nothing is removed yet.
  const review = page.locator('.review[data-proposal="remove-one-primary-per-page"]');
  await review.waitFor();
  assert.equal(await reviewStatus(page), "open");
  assert.equal((await review.locator("h1").textContent()).trim(), "Remove the rule “A page holds at most one primary action”");
  assert.match(await review.getByTestId("review-standing").textContent(), /^Waiting for you · Started by you, /);
  assert.match(await review.textContent(), /Drafted by you/);
  assert.match(await page.getByTestId("proposal-reason").textContent(), /Booking early is a second primary action/);
  // In plain words: what stops being checked, and that nothing breaks.
  assert.equal(await review.getByTestId("review-plain").textContent(), "Stop checking: Each page holds at most 1 primary action.");
  assert.deepEqual(await review.getByTestId("review-looser").locator("li").allTextContents(), ["This check stops running, on every prototype: Each page holds at most 1 primary action."]);
  assert.equal(await review.getByTestId("review-after").count(), 0, "a removal has no example screens to show");
  assert.equal(await review.locator('[data-testid="class-scale"]').getAttribute("data-class"), "loosens-or-removes");
  const removed = review.getByTestId("rule-removed");
  assert.equal((await removed.getByTestId("rule-line-words").textContent()).trim(), "Removes rule one-primary-per-page");
  assert.equal((await removed.getByTestId("rule-words").textContent()).trim(), "Each page holds at most 1 primary action.");
  assert.equal((await report(page)).rules.some((rule) => rule.rule === "one-primary-per-page"), true, "the rule is still in force");
  // With no examples, core's dry run still says it would be adopted.
  assert.equal(await page.locator(".review .example").count(), 0);
  await eventually(page, () => page.getByTestId("review-verdict").textContent(), (text) => /it would be adopted/.test(text), "core's dry run adopts a removal with no examples");
  await review.getByTestId("review-impact").locator('[data-prototype="two-questions"]').waitFor({ timeout: 60000 });
  // What it affects, in three states: Booking fails this rule today and would stop; Two questions fails another rule, and nothing changes for it. Neither is "still fine".
  const affects = review.getByTestId("review-impact");
  assert.equal(await affects.getByTestId("impact-none").textContent(), "Nothing that works today would stop working.");
  assert.equal(await affects.getByTestId("impact-stops").textContent(), "1 of 2 prototypes would start passing.");
  assert.deepEqual(await affects.locator(".impact-grid > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.impact, item.querySelector(".vis-verdict").textContent.trim()])), [
    ["booking-spec", "fixed", "Would start passing"],
    ["two-questions", "holds", "No change"],
  ]);
  assert.equal(await affects.locator('[data-prototype="booking-spec"]').getByTestId("impact-fixed").textContent(), "It goes against this today, and no longer would: Each page holds at most 1 primary action.");
  assert.equal(await affects.locator('[data-prototype="booking-spec"] .vis-verdict').getAttribute("data-rules"), "one-primary-per-page");
  assert.equal(await affects.locator('[data-prototype="two-questions"]').getByTestId("impact-same").textContent(), "It needs fixing today, and still would.");
  assert.doesNotMatch(await affects.textContent(), /Still fine|one-primary-per-page/);
  await shotOf(affects, "rule-remove-impact-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await page.waitForTimeout(400);
  await shotOf(affects, "rule-remove-impact-dark");
  await page.emulateMedia({ colorScheme: "light" });
  await shot(page, "rule-remove-review-light");
  await shotDark(page, "rule-remove-review-dark");

  // The rule's card says a proposal waits on it, and so does a second flow started on it.
  await mainView(page, "Project").click();
  assert.match(await ruleCard(page, "one-primary-per-page").getByTestId("rule-waiting-proposal").textContent(), /open.*A proposal waiting for you removes this rule\./s);
  const again = await openRuleFlow(page, "one-primary-per-page", "Remove");
  assert.match(await again.getByTestId("rule-waiting").textContent(), /A proposal already waits on this rule.*“Remove the rule “A page holds at most one primary action”” is open and removes this rule\./s);
  await again.getByTestId("rule-waiting").getByRole("button", { name: "Open it" }).click();
  await review.waitFor();

  // The proposals list reads it as a removal, by you.
  await page.getByRole("button", { name: "← All proposals" }).click();
  const card = page.locator('.proposal-cards [data-proposal="remove-one-primary-per-page"]');
  assert.equal(await card.getByTestId("proposal-plain").textContent(), "Stop checking: Each page holds at most 1 primary action.");
  assert.match(await card.textContent(), /^Waiting for youStop checking: .*Remove the rule “A page holds at most one primary action”Started by you, /s);
  await shot(page, "rule-remove-card-light");
  await card.getByRole("button", { name: /^Remove the rule/ }).click();
  await review.waitFor();

  await approveAndAdopt(page);
  assert.match(await page.getByTestId("review-rechecked").textContent(), /Every prototype was checked again: all still fine\./);
  // Adopted, the old rule is gone from the project; the page still says what was removed, in the words core kept.
  assert.match(await review.getByTestId("rule-removed").textContent(), /Removes rule one-primary-per-page.*It says: Each page holds at most 1 primary action\./s);
  assert.equal(await review.getByTestId("review-plain").textContent(), "Stop checking: Each page holds at most 1 primary action.", "and so does its plain sentence");
  assert.match(await review.getByTestId("review-in-force").textContent(), /Accepted by you.*It is part of the project now, and the check it removed no longer runs\./);
  await shot(page, "rule-remove-adopted-light");

  // The rule is gone from Rules in force, and from the report with its findings; every other rule reads as it did.
  await mainView(page, "Project").click();
  assert.match(await page.getByTestId("project-rules").textContent(), /Rules in force \(28\)/);
  assert.equal(await ruleCard(page, "one-primary-per-page").count(), 0);
  const after = await reportWhen(page, (value) => !value.rules.some((rule) => rule.rule === "one-primary-per-page"), "the report drops the removed rule");
  assert.equal(after.status, "pass");
  assert.deepEqual(after.findings, []);
  assert.deepEqual(after.rules, before.rules.filter((rule) => rule.rule !== "one-primary-per-page"), "the report is otherwise unchanged");
  assert.equal(api.requests.length, 0, "no model was asked anything");
  assert.deepEqual(errors, []);
});

test("a person changes a count limit from 1 to 2: live before and after, classified looser, and once adopted the prototype that had 2 passes", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await importNook(page, [
    { id: "booking-spec", name: "Booking", change: MORE_PRIMARIES(1) },
    { id: "three-ways", name: "Three ways to book", change: MORE_PRIMARIES(2) },
  ]);
  assert.deepEqual(failing(await report(page)), ["one-primary-per-page"]);

  const dialog = await openRuleFlow(page, "one-primary-per-page", "Change");
  assert.equal(await dialog.getByTestId("rule-preview").getAttribute("data-state"), "unchanged");
  assert.match(await dialog.locator('.rule-limit[data-limit="max"]').textContent(), /At most.*Now 1\. Stricter when lower\./s);
  assert.equal(await dialog.getByRole("button", { name: "Open the proposal" }).isDisabled(), true, "there is nothing to propose until a number differs");
  await setLimit(dialog, "max", 2);
  // The limit before and after in words, the way it moved, and core's class.
  const preview = dialog.getByTestId("rule-preview");
  await eventually(page, () => preview.getAttribute("data-state"), (value) => value === "changed", "the preview follows the number");
  assert.equal(await preview.getAttribute("data-class"), "loosens-or-removes");
  assert.deepEqual([await preview.getByTestId("rule-move-before").textContent(), await preview.getByTestId("rule-move-after").textContent(), await preview.getByTestId("rule-move").getAttribute("data-direction")], ["at most 1", "at most 2", "looser"]);
  assert.equal(await preview.getByTestId("rule-words-before").textContent(), "Each page holds at most 1 primary action.");
  assert.equal(await preview.getByTestId("rule-words-after").textContent(), "Each page holds at most 2 primary actions.");
  assert.equal(await preview.getByTestId("proposal-class").getAttribute("data-class"), "loosens-or-removes");
  assert.match(await preview.textContent(), /moves max from 1 to 2, the looser way/);
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "Nothing that works today would stop working. 1 of 2 prototypes would start passing.");
  assert.deepEqual(await dialog.locator(".rule-impact > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.effect])), [
    ["Booking", "clears"],
    ["Three ways to book", "still-fails"],
  ]);
  assert.equal(await words(dialog.locator('.rule-impact > li[data-prototype="Three ways to book"]')), "Three ways to book Still needs fixing, as it does today.");
  // The changed rule's examples, from the project: the prototype with 2 passes it, the one with 3 is flagged by it alone.
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [
    ["booking", "pass"],
    ["three-ways-to-book", "fail"],
  ]);
  await dialog.getByRole("textbox", { name: "Why" }).fill("Booking offers to book early, above the details.");
  await shot(page, "rule-change-light");
  await shotDark(page, "rule-change-dark");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();

  const review = page.locator('.review[data-proposal="change-one-primary-per-page"]');
  await review.waitFor();
  assert.equal((await review.locator("h1").textContent()).trim(), "Change “A page holds at most one primary action” to at most 2");
  assert.match(await review.getByTestId("review-standing").textContent(), /^Waiting for you · Started by you, /);
  assert.match(await review.textContent(), /Drafted by you/);
  assert.equal(await review.locator('[data-testid="class-scale"]').getAttribute("data-class"), "loosens-or-removes");
  assert.match(await page.getByTestId("review-class").textContent(), /change rule "one-primary-per-page".*loosens or removes.*moves max from 1 to 2, the looser way/s);
  const changed = review.getByTestId("rule-changed");
  assert.equal(await changed.getByTestId("rule-line").getAttribute("data-direction"), "looser");
  assert.match((await changed.getByTestId("rule-line").textContent()).replace(/\s+/g, " "), /Changes rule one-primary-per-page.*at most 1.*at most 2.*looser.*Before: Each page holds at most 1 primary action\./);
  assert.equal((await changed.getByTestId("rule-words").textContent()).trim(), "Each page holds at most 2 primary actions.");
  assert.equal(await review.getByTestId("rule-removed").count(), 0, "a changed rule is not listed as removed");
  await judged(page);
  assert.deepEqual([await example(page, "booking").getAttribute("data-verdict"), await example(page, "three-ways-to-book").getAttribute("data-verdict")], ["ok", "ok"]);
  // The prototype with 2 fails the rule today and would stop; the one with 3 is over the new limit too, so nothing changes for it.
  const affects = review.getByTestId("review-impact");
  await affects.getByTestId("impact-none").waitFor({ timeout: 60000 });
  assert.deepEqual(await affects.locator(".impact-grid > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.impact, item.querySelector(".vis-verdict").textContent.trim()])), [
    ["booking-spec", "fixed", "Would start passing"],
    ["three-ways", "holds", "No change"],
  ]);
  assert.equal(await affects.locator('[data-prototype="booking-spec"]').getByTestId("impact-fixed").textContent(), "It goes against this today, and no longer would: Each page holds at most 1 primary action.");
  assert.equal(await affects.locator('[data-prototype="three-ways"]').getByTestId("impact-same").textContent(), "It needs fixing today, and still would.");
  await shotOf(affects, "rule-change-impact-light");
  await shot(page, "rule-change-review-light");
  await shotDark(page, "rule-change-review-dark");

  await page.getByRole("button", { name: "← All proposals" }).click();
  const card = page.locator('.proposal-cards [data-proposal="change-one-primary-per-page"]');
  assert.equal(await card.getByTestId("proposal-plain").textContent(), "Rule change: Each page holds at most 2 primary actions (was at most 1).");
  await shot(page, "rule-change-card-light");
  await card.getByRole("button", { name: /^Change “A page holds/ }).click();
  await review.waitFor();

  await approveAndAdopt(page);
  // Adopted, the line still reads what moved, from the classification core kept.
  assert.match((await review.getByTestId("rule-changed").getByTestId("rule-line").textContent()).replace(/\s+/g, " "), /Changes rule one-primary-per-page.*at most 1.*at most 2.*looser/);
  // The prototype that had 2 passes now, and the card reads the new limit in core's words.
  const after = await reportWhen(page, (value) => value.status === "pass", "Booking, with 2 primary actions, passes once 2 are allowed");
  assert.deepEqual(after.findings, []);
  assert.equal(after.rules.find((rule) => rule.rule === "one-primary-per-page").status, "pass");
  await mainView(page, "Project").click();
  assert.match(await ruleCard(page, "one-primary-per-page").textContent(), /Each page holds at most 2 primary actions\./);
  assert.match(await page.getByTestId("project-rules").textContent(), /Rules in force \(29\)/);
  // Tightening it back goes against the example this proposal keeps as a test: the change replaces it, and the flow says so; nothing is refused.
  const back = await openRuleFlow(page, "one-primary-per-page", "Change");
  await setLimit(back, "max", 1);
  await back.getByTestId("rule-replaced").waitFor({ timeout: 60000 });
  // The example it replaces is named as the review page names it, with the change that keeps it by its title, never its id.
  assert.match(await back.getByTestId("rule-replaced").textContent(), /It replaces an example kept from a change you accepted earlier: “Booking”, from “Change “A page holds at most one primary action” to at most 2”\./);
  assert.doesNotMatch(await back.getByTestId("rule-replaced").textContent(), /change-one-primary-per-page/);
  assert.equal(await back.getByTestId("rule-broken").count(), 0, "a change to the rule an earlier example is about does not break it");
  assert.equal(await back.getByTestId("rule-preview").getAttribute("data-class"), "tightens");
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("a person changes a limit the stricter way: classified tightens, proven on a prototype the new limit flags, and that prototype newly fails once adopted", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  // A project that allows two primary actions on a page.
  await importNook(
    page,
    [
      { id: "booking-spec", name: "Booking" },
      { id: "early", name: "Early booking", change: MORE_PRIMARIES(1) },
    ],
    (config) => ({ ...config, rules: config.rules.map((rule) => (rule.id === "one-primary-per-page" ? { type: "count", id: "one-primary-per-page", scope: "page", select: { role: "primary-action" }, max: 2 } : rule)) }),
  );
  assert.equal((await report(page)).status, "pass");
  const dialog = await openRuleFlow(page, "one-primary-per-page", "Change");
  // The step button moves it by one.
  await dialog.locator('.rule-limit[data-limit="max"]').getByRole("button", { name: /decre|lower|minus/i }).click();
  const preview = dialog.getByTestId("rule-preview");
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "tightens", "one less is stricter");
  assert.deepEqual([await preview.getByTestId("rule-move-before").textContent(), await preview.getByTestId("rule-move-after").textContent(), await preview.getByTestId("rule-move").getAttribute("data-direction")], ["at most 2", "at most 1", "stricter"]);
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "1 of 2 prototypes would need fixing.");
  // Which prototype, and the rule it would go against in the rule's own sentence under the new limit; no rule id.
  assert.equal(await words(dialog.locator('.rule-impact > li[data-effect="fails"]')), "Early booking Would need fixing. It would go against: Each page holds at most 1 primary action.");
  assert.doesNotMatch(await dialog.getByTestId("rule-impact").textContent(), /one-primary-per-page/);
  // Core adopts a changed rule only on a failing example it flags alone: the project has one, and the flow names it.
  assert.match(await dialog.getByTestId("rule-examples").textContent(), /one the changed rule stops and no other rule does/);
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [
    ["booking", "pass"],
    ["early-booking", "fail"],
  ]);
  await dialog.getByRole("textbox", { name: "Why" }).fill("One way to book on a page.");
  await shot(page, "rule-tighten-light");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();
  const review = page.locator('.review[data-proposal="change-one-primary-per-page"]');
  await review.waitFor();
  assert.equal(await review.locator('[data-testid="class-scale"]').getAttribute("data-class"), "tightens");
  assert.equal(await review.getByTestId("rule-changed").getByTestId("rule-line").getAttribute("data-direction"), "stricter");
  await judged(page);
  assert.match(await example(page, "early-booking").textContent(), /flagged by "one-primary-per-page" and no other rule/);
  await review.getByTestId("impact-some").waitFor({ timeout: 60000 });
  assert.equal(await review.getByTestId("impact-some").textContent(), "1 of 2 prototypes would need fixing.");
  await shot(page, "rule-tighten-review-light");
  await approveAndAdopt(page);
  assert.match(await page.getByTestId("review-rechecked").textContent(), /Every prototype was checked again: Early booking needs fixing\./);
  assert.equal((await reportWhen(page, (value) => value.rules.some((rule) => rule.rule === "one-primary-per-page"), "the rule is in force")).status, "pass", "Booking, with one primary action, still passes");
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("a limit that reads a cap routes to set-cap, and names the other rules that read the cap", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await importNook(
    page,
    [
      { id: "booking-spec", name: "Booking", change: SECOND_QUESTION },
      { id: "early", name: "Early booking", change: MORE_PRIMARIES(1) },
    ],
    (config) => ({ ...config, rules: [...config.rules, { type: "count", id: "questions-on-lists", scope: "page", pages: { kinds: ["collection"] }, select: { role: "question" }, max: { cap: "MAX_VISIBLE_QUESTIONS" } }] }),
  );
  assert.deepEqual(failing(await report(page)), ["visible-questions"]);
  const dialog = await openRuleFlow(page, "visible-questions", "Change");
  const note = dialog.getByTestId("rule-cap-note");
  assert.equal(await note.textContent(), "This limit reads the cap MAX_VISIBLE_QUESTIONS, now 1. Changing it moves the cap, not this rule: one other rule reads it and moves with it: questions-on-lists.");
  await setLimit(dialog, "max", 2);
  const preview = dialog.getByTestId("rule-preview");
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "loosens-or-removes", "a higher cap is looser");
  assert.deepEqual([await preview.getByTestId("rule-move-before").textContent(), await preview.getByTestId("rule-move-after").textContent(), await preview.getByTestId("rule-move").getAttribute("data-direction")], ["at most 1", "at most 2", "looser"]);
  assert.match(await preview.textContent(), /moves MAX_VISIBLE_QUESTIONS from 1 to 2, the looser way/);
  assert.equal(await dialog.getByRole("textbox", { name: /own sentence/ }).count(), 0, "the rule itself does not change, so its sentence stays");
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  // Both readers are read: the open prototype's two questions stop failing.
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "Nothing that works today would stop working. 1 of 2 prototypes would start passing.");
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [
    ["booking", "pass"],
    ["early-booking", "fail"],
  ]);
  await dialog.getByRole("textbox", { name: "Why" }).fill("Booking asks when it starts as well as how long.");
  await shot(page, "rule-cap-light");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();
  // The proposal moves the cap and touches no rule.
  const review = page.locator('.review[data-proposal="set-max-visible-questions"]');
  await review.waitFor();
  assert.equal((await review.locator("h1").textContent()).trim(), "Move the cap MAX_VISIBLE_QUESTIONS from 1 to 2");
  assert.equal(await review.locator('[data-testid="op-figures"] [data-testid="cap-change"]').getAttribute("data-moved"), "looser");
  assert.match(await page.getByTestId("review-class").textContent(), /set-cap MAX_VISIBLE_QUESTIONS to 2.*moves MAX_VISIBLE_QUESTIONS from 1 to 2, the looser way/s);
  assert.equal(await review.getByTestId("rule-changed").count() + (await review.getByTestId("rule-removed").count()), 0);
  await approveAndAdopt(page);
  const after = await reportWhen(page, (value) => value.status === "pass", "two questions pass once the cap is 2");
  assert.equal(after.rules.length, 31, "every rule is still in force, the second reader included");
  await mainView(page, "Project").click();
  assert.match(await ruleCard(page, "visible-questions").textContent(), /Reads the cap MAX_VISIBLE_QUESTIONS, now 2\./);
  assert.match(await ruleCard(page, "questions-on-lists").textContent(), /Reads the cap MAX_VISIBLE_QUESTIONS, now 2\./);
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("what a card cannot change in place asks the agent: the chat is prefilled with the rule and the person's words, and with the examples a proposal still needs", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await enterKey(page);
  // A rule with no number: only the agent can draft a change to it.
  const dialog = await openRuleFlow(page, "rank-2-secondary", "Change");
  assert.match(await dialog.getByTestId("rule-ask").textContent(), /This rule has no number to change here\./);
  assert.equal(await dialog.getByRole("button", { name: "Open the proposal" }).count(), 0);
  await dialog.getByRole("textbox", { name: "What should change" }).fill("Let Hold room be a ghost button on the rooms page.");
  await shot(page, "rule-ask-light");
  await dialog.getByRole("button", { name: "Ask the agent to draft this change" }).click();
  await dialog.waitFor({ state: "hidden" });
  const box = page.getByRole("textbox", { name: "Message the agent" });
  await page.waitForFunction(() => (document.querySelector(".chat-composer textarea")?.value ?? "") !== "");
  const text = await box.inputValue();
  assert.match(text, /^Draft a proposal that changes the rule "rank-2-secondary"\. In core's words it says: Every action reading the rank-2 action "Hold room" is also a secondary action\./);
  assert.match(text, /What I want changed: Let Hold room be a ghost button on the rooms page\./);
  assert.match(text, /put "rank-2-secondary" in rules\.remove and the changed rule, under the same id, in rules\.add/);
  assert.equal(api.requests.length, 0, "the message waits for the person to send it");
  await box.fill("");

  // A rule with a number offers the same, under its limits.
  const numbered = await openRuleFlow(page, "one-primary-per-page", "Change");
  assert.match(await numbered.getByTestId("rule-ask").textContent(), /Something else about this rule/);
  // One prototype cannot be both examples: the flow says which the project lacks, and writes none.
  await setLimit(numbered, "max", 0);
  await numbered.getByTestId("rule-needs").waitFor({ timeout: 60000 });
  assert.deepEqual(await numbered.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [["booking", "fail"]]);
  assert.match(await numbered.getByTestId("rule-needs").textContent(), /It can't be accepted until it has one more example.*The project has none of: a prototype that passes every rule once this is adopted\./s);
  await numbered.getByRole("textbox", { name: "Why" }).fill("No page needs a primary action.");
  await shot(page, "rule-needs-light");
  await numbered.getByRole("button", { name: "Open it and ask the agent for examples" }).click();
  const review = page.locator('.review[data-proposal="change-one-primary-per-page"]');
  await review.waitFor();
  await page.waitForFunction(() => (document.querySelector(".chat-composer textarea")?.value ?? "") !== "");
  const asked = await box.inputValue();
  assert.match(asked, /^I opened proposal "change-one-primary-per-page" \(Change “A page holds at most one primary action” to at most 0\)\./);
  assert.match(asked, /- a prototype that passes every rule once this is adopted/);
  assert.match(asked, /revise_proposal, keeping its id, and give only examples/);
  // Core refuses to adopt it as it stands, and the review page says so in core's words.
  await judged(page);
  await page.waitForSelector('[data-testid="review-accept-note"][data-measured]', { timeout: 60000 });
  const cannot = review.getByTestId("review-actions").getByTestId("review-refusal");
  await cannot.waitFor({ timeout: 60000 });
  assert.equal(await cannot.getAttribute("data-code"), "missing-examples");
  assert.match(await cannot.textContent(), /^This can't be accepted yetIt needs one example of what is allowed and one of what is not\./);
  assert.equal(await review.getByTestId("review-actions").getByRole("button", { name: "Accept", exact: true }).isDisabled(), true);
  assert.match(await review.getByTestId("review-verdict").textContent(), /\[missing-examples\] proposal "change-one-primary-per-page" needs at least one passing and one failing example; it has 0 passing and 1 failing/);
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("the agent drafts a change to a rule, and it reads as a change wherever proposals are listed", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, {
    id: "two-primaries",
    title: "Allow two primary actions on a page",
    reason: "Booking offers to book early.",
    rules: { remove: ["one-primary-per-page"], add: [{ type: "count", id: "one-primary-per-page", scope: "page", select: { role: "primary-action" }, max: 2 }] },
    examples: { pass: [{ name: "book-early", files: { "pages/booking.json": MORE_PRIMARIES(1)(SPEC_BOOKING) } }], fail: [{ name: "three-ways", files: { "pages/booking.json": MORE_PRIMARIES(2)(SPEC_BOOKING) }, flagged_by: { rule: "one-primary-per-page" } }] },
  });
  assert.equal(await page.locator('.chat-proposal[data-proposal="two-primaries"]').last().getByTestId("chat-proposal-plain").textContent(), "Rule change: Each page holds at most 2 primary actions (was at most 1).");
  assert.match(lastMessage(api.requests.at(-1).body), /Core's adoption dry run passes/);
  await openReview(page, "two-primaries");
  const review = page.locator('.review[data-proposal="two-primaries"]');
  assert.match(await review.textContent(), /Drafted by agent/);
  assert.equal(await review.getByTestId("rule-changed").getByTestId("rule-line").getAttribute("data-direction"), "looser");
  assert.match((await review.getByTestId("rule-changed").getByTestId("rule-line").textContent()).replace(/\s+/g, " "), /Changes rule one-primary-per-page.*at most 1.*at most 2.*looser/);
  assert.equal(await reviewStatus(page), "open", "the agent drafts; only the person approves and adopts");
  await page.getByRole("button", { name: "← All proposals" }).click();
  assert.equal(await page.locator('.proposal-cards [data-proposal="two-primaries"]').getByTestId("proposal-plain").textContent(), "Rule change: Each page holds at most 2 primary actions (was at most 1).");
  // The rule's card says the agent's proposal waits on it.
  await mainView(page, "Project").click();
  assert.match(await ruleCard(page, "one-primary-per-page").getByTestId("rule-waiting-proposal").textContent(), /A proposal waiting for you changes this rule\./);
  assert.deepEqual(errors, []);
});

/** A change to one-primary-per-page the agent drafts: at most `max`, proven on the booking page with `pass` and `fail` primary actions. */
const allowPrimaries = (max, pass, fail) => ({
  id: `allow-${max}`,
  title: `Allow ${max} primary actions on a page`,
  reason: "Booking offers to book early, and then earlier.",
  rules: { remove: ["one-primary-per-page"], add: [{ type: "count", id: "one-primary-per-page", scope: "page", select: { role: "primary-action" }, max }] },
  examples: {
    pass: [{ name: pass.name, files: { "pages/booking.json": MORE_PRIMARIES(pass.count - 1)(SPEC_BOOKING) } }],
    fail: [{ name: fail.name, files: { "pages/booking.json": MORE_PRIMARIES(fail.count - 1)(SPEC_BOOKING) }, flagged_by: { rule: "one-primary-per-page" } }],
  },
});

test("a loosened rule replaces an example an earlier accepted change keeps: it can be accepted, and the review page names the example it replaces", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, allowPrimaries(2, { name: "two-ways", count: 2 }, { name: "three-ways", count: 3 }));
  await openReview(page, "allow-2");
  await judged(page);
  await approveAndAdopt(page);
  // Loosening it again, past the "Not allowed" example the first change keeps: core retires that example instead of refusing for ever.
  await draftByAgent(page, api, allowPrimaries(3, { name: "three-ways-ok", count: 3 }, { name: "four-ways", count: 4 }), { key: false });
  assert.match(lastMessage(api.requests.at(-1).body), /Core's adoption dry run passes/);
  await openReview(page, "allow-3");
  const replaced = page.locator('.review[data-proposal="allow-3"]').getByTestId("review-impact").getByTestId("review-replaced");
  await replaced.waitFor();
  assert.equal(await replaced.textContent(), "This replaces 1 example from an earlier change: “Three ways” (from “Allow 2 primary actions on a page”). It shows the rule as it was, so accepting this retires it.");
  await judged(page);
  // Core's own words for it are in the details.
  await openDetails(page);
  assert.match(await page.getByTestId("review-superseded").textContent(), /Core retires failing example three-ways of adopted proposal allow-2, superseded on "one-primary-per-page": "one-primary-per-page" passed it/);
  await page.getByTestId("review-impact").evaluate((element) => element.scrollIntoView({ block: "start" }));
  await page.waitForTimeout(300);
  await shot(page, "review-replaces-light");
  await shotDark(page, "review-replaces-dark");
  await approveAndAdopt(page);
  assert.equal(await page.getByTestId("review-in-force").getByTestId("review-replaced").textContent(), "This replaced 1 example from an earlier change: “Three ways” (from “Allow 2 primary actions on a page”). It showed the rule as it was, so it was retired.");
  // The earlier change's example reads retired, by the change that replaced it, and the rest still behave.
  await page.getByRole("button", { name: "← All proposals" }).click();
  await page.getByRole("button", { name: /^Accepted \(2\)/ }).click();
  await page.locator('.proposal-cards [data-proposal="allow-2"]').getByRole("button", { name: "Allow 2 primary actions on a page" }).click();
  await page.locator('.review[data-proposal="allow-2"][data-status="adopted"]').waitFor();
  await openDetails(page);
  assert.equal(await example(page, "three-ways").getAttribute("data-verdict"), "ok");
  assert.match(await example(page, "three-ways").getByTestId("example-detail").textContent(), /^retired: proposal "allow-3" changed "one-primary-per-page" past it, so it no longer fails/);
  assert.equal(await example(page, "two-ways").getAttribute("data-verdict"), "ok");
  assert.deepEqual(errors, []);
});

test("a proposal whose Not allowed example is not caught: the person puts in a prototype the rule catches, and accepts it", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await importNook(page, [
    { id: "booking-spec", name: "Booking" },
    { id: "two-toasts", name: "Two toasts", change: SPEC_TOASTS(2) },
  ]);
  await draftByAgent(page, api, toastDraft({ failing: 1 }));
  const asked = api.requests.length;
  await openReview(page, "booking-toast");
  await judged(page);
  const actions = page.getByTestId("review-actions");
  const fix = actions.getByTestId("example-fix");
  await fix.waitFor({ timeout: 60000 });
  assert.equal(await actions.getByTestId("review-refusal").getAttribute("data-code"), "failing-example-passes");
  assert.equal(await fix.getAttribute("data-example"), "only-one");
  // The reason names the way out: the fix just below, the agent, or declining.
  assert.match(await actions.getByTestId("review-refusal-plain").textContent(), /The example is “Only one”\. Nothing has changed\. Fix the example below, ask the agent for changes, or decline it\.$/);
  assert.equal(await fix.getByTestId("example-fix-lead").textContent(), "You can fix this yourself: put one of your prototypes in place of the “Not allowed” example “Only one”.");
  // Only the project's prototype the rule catches, and no other rule does, is offered: not Booking.
  assert.deepEqual(await fix.locator(".review-fix-choices > li").evaluateAll((items) => items.map((item) => item.dataset.prototype)), ["Two toasts"]);
  // The choice is a row of its own: the prototype's screen where the rule catches it, drawn small with the change in place and both toasts on it, which screen that is, and its button. The screen is a picture: it takes no focus.
  const choice = fix.locator('.review-fix-choices > li[data-prototype="Two toasts"]');
  const choiceFrame = 'iframe[title^="Two toasts, as an example: "]';
  // Off screen, a measured frame is parked and its iframe leaves the DOM, so the choice is brought on screen first, as liveFrame does.
  await choice.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await choice.locator(choiceFrame).waitFor({ timeout: 60000 });
  assert.equal(await choice.locator(choiceFrame).getAttribute("sandbox"), "allow-scripts");
  await page.frameLocator(choiceFrame).locator("text=Booked").nth(1).waitFor({ timeout: 60000 });
  await eventually(page, () => choice.getByTestId("fix-where").getAttribute("data-outlined"), (value) => value === "", "the choice's screen outlines what the rule catches");
  assert.match(await choice.getByTestId("fix-where").textContent(), /^Booking, .+, with this change in place\. The outlined part is what the rule catches\.$/);
  assert.equal(await choice.getByTestId("fix-thumb").evaluate((element) => element.inert && element.getAttribute("aria-hidden") === "true"), true, "the screen is a picture only");
  const thumb = await choice.getByTestId("fix-thumb").boundingBox();
  const frameBox = await choice.locator(".frame-viewport").boundingBox();
  assert.ok(Math.abs(thumb.width - frameBox.width) < 1 && frameBox.height > 24, "the screen fills its place beside the choice");
  // Why it can't be accepted leads, the fix is under it, and the decision is last, in a row of its own.
  const tops = await actions.evaluate((root) => ['[data-testid="review-refusal"]', '[data-testid="example-fix"]', '[data-testid="review-decision"]'].map((part) => root.querySelector(part).getBoundingClientRect()).map((box) => [box.top, box.bottom]));
  assert.ok(tops[0][1] <= tops[1][0] && tops[1][1] <= tops[2][0], "the reason, then the fix, then the decision");
  assert.deepEqual(await actions.getByTestId("review-decision").getByRole("button").allTextContents(), ["Accept", "Ask the agent for changes", "Decline"]);
  assert.equal(await page.getByTestId("review-accept-note").textContent(), "Accept is unavailable until that is fixed. You can fix the example here, ask the agent for changes, or decline.");
  // Asking the agent is still there, its note started with the reason and the example.
  await actions.getByRole("button", { name: "Ask the agent for changes" }).click();
  assert.equal(await actions.getByLabel("What should the agent change?").inputValue(), "Its “Not allowed” example isn't caught by the rule, so nothing shows the rule working. The example is “Only one”. Please change the proposal so it can be accepted.");
  await actions.getByRole("button", { name: "Cancel" }).click();
  await actions.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await shot(page, "review-fix-light");
  await shotDark(page, "review-fix-dark");
  // On a phone the choice is whole and in reach.
  await page.setViewportSize({ width: 390, height: 844 });
  await narrowIsUsable(page, actions, "fixing an example on a phone");
  await reachable(page, fix.getByRole("button", { name: "Use “Two toasts” instead" }), "Use “Two toasts” instead");
  await shot(page, "review-fix-phone-light");
  await shotDark(page, "review-fix-phone-dark");
  await page.setViewportSize({ width: 1600, height: 1000 });
  await fix.getByRole("button", { name: "Use “Two toasts” instead" }).click();
  // The proposal now has the prototype as its Not allowed example, judged again by core, and Accept opens up.
  await page.locator('.review .example[data-example="two-toasts"]').waitFor({ state: "attached" });
  await judged(page);
  await approveAndAdopt(page);
  // The history says who changed the example, and what the version before said.
  await openDetails(page);
  assert.match(await page.getByTestId("review-history").textContent(), /Revised by you.*Put the prototype “Two toasts” in place of the “Not allowed” example “Only one”\./s);
  await reportWhen(page, (value) => value.rules.some((rule) => rule.rule === "one-toast-per-page"), "the rule is in force");
  assert.equal(api.requests.length, asked, "the agent was not needed");
  assert.deepEqual(errors, []);
});

test("examples that could not be drawn are drawn again: the review page says what failed, and Check again draws it", async ({ browser, base, api }) => {
  const { page, context, errors } = await openApp(browser, base);
  await measured(page, 1);
  await draftByAgent(page, api, toastDraft());
  // From here the library's files cannot be read, as on a network that drops out: the page is opened again, so nothing is read yet.
  let offline = true;
  await context.route("**/vendor/**", (route) => (offline && !route.request().url().endsWith("manifest.json") ? route.abort("internetdisconnected") : route.continue()));
  await page.reload();
  await mainView(page, "Proposals").click();
  await page.locator('.proposal-cards [data-proposal="booking-toast"]').getByRole("button", { name: "A toast that confirms a booking" }).click();
  await page.locator('.review[data-proposal="booking-toast"]').waitFor();
  const waiting = page.getByTestId("review-waiting");
  await waiting.waitFor({ timeout: 90000 });
  assert.equal(await waiting.getAttribute("data-state"), "failed");
  // It counts screens, a scenario in a view, and says how many there are: every one of this example's failed.
  const failedScreens = (await waiting.textContent()).match(/Some of it couldn't be drawn, so core can't check it yet\..*The example “One toast” couldn't be drawn in (\d+) of its (\d+) screens: Packages could not load/s);
  assert.deepEqual(failedScreens?.slice(1), [String(FRAMES), String(FRAMES)], "every screen of the example failed, counted as screens");
  assert.doesNotMatch(await waiting.textContent(), /of its views/);
  // What it waits for is the card's state, with Check again its own; the decision stays apart, under it.
  assert.equal(await waiting.getAttribute("role"), "status");
  assert.equal(await waiting.getByRole("button").count(), 1, "Check again is the status's only button");
  assert.deepEqual(await page.getByTestId("review-decision").getByRole("button").allTextContents(), ["Accept", "Ask the agent for changes", "Decline"]);
  assert.ok((await waiting.boundingBox()).y + (await waiting.boundingBox()).height <= (await page.getByTestId("review-decision").boundingBox()).y, "the status is above the decision");
  assert.equal(await page.getByTestId("review-ready").getAttribute("data-state"), "unmeasured");
  const acceptButton = page.getByTestId("review-actions").getByRole("button", { name: "Accept", exact: true });
  assert.equal(await acceptButton.isDisabled(), true);
  assert.equal(await page.getByTestId("review-accept-note").textContent(), "Accept is unavailable until every example is drawn. You can check again, ask the agent for changes, or decline.");
  await waiting.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await page.waitForTimeout(300);
  await shot(page, "review-check-again-light");
  // Back online, Check again draws everything that failed from scratch, and the proposal can be accepted.
  offline = false;
  await waiting.getByRole("button", { name: "Check again" }).click();
  await waiting.waitFor({ state: "detached", timeout: 60000 });
  await judged(page);
  await approveAndAdopt(page);
  assert.ok(errors.every((message) => !/is not defined|Cannot read/.test(message)), `no script error: ${errors.join("; ")}`);
});

test("the rule flows at phone width: the dialog fits the screen, and its actions are reachable by keyboard", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base, { viewport: { width: 390, height: 844 } });
  api.script([]);
  await mainView(page, "Project").click();
  const card = ruleCard(page, "one-primary-per-page");
  await card.scrollIntoViewIfNeeded();
  // By keyboard alone: focus the card's action, open the flow, and the dialog takes focus.
  await card.getByRole("button", { name: /^Change this rule…/ }).focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Change this rule" });
  await dialog.waitFor();
  assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true, "focus moves into the dialog");
  const input = dialog.locator('.rule-limit[data-limit="max"]').getByRole("spinbutton");
  await input.focus();
  await page.keyboard.press("ArrowUp");
  await eventually(page, () => dialog.getByTestId("rule-preview").getAttribute("data-class"), (value) => value === "loosens-or-removes", "Arrow Up raises the limit by one");
  assert.equal(await dialog.getByTestId("rule-move-after").textContent(), "at most 2");
  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `the dialog is as wide as the phone at most: ${JSON.stringify(box)}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "nothing scrolls sideways");
  const widest = await dialog.evaluate((element) => Math.max(...[...element.querySelectorAll("*")].map((item) => item.getBoundingClientRect().right)));
  assert.ok(widest <= 390.5, `nothing in the dialog reaches past the screen: ${widest}`);
  await dialog.getByTestId("rule-examples").waitFor({ timeout: 60000 });
  await shot(page, "rule-change-phone-light");
  await shotDark(page, "rule-change-phone-dark");
  // The way out is reachable: the dialog scrolls to its actions, inside the screen.
  const open = dialog.getByRole("button", { name: "Open the proposal" });
  await open.scrollIntoViewIfNeeded();
  const at = await open.boundingBox();
  assert.ok(at && at.y >= 0 && at.y + at.height <= 844 && at.x + at.width <= 390, `Open the proposal is on screen: ${JSON.stringify(at)}`);
  await shot(page, "rule-change-phone-end-light");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  await card.getByRole("button", { name: /^Remove this rule…/ }).click();
  const remove = page.getByRole("dialog", { name: "Remove this rule" });
  await remove.getByTestId("rule-examples").waitFor({ timeout: 60000 });
  await shot(page, "rule-remove-phone-light");
  assert.deepEqual(errors, []);
});

// ---- a task's step budget, changed from the Project view ---------------------

/** book-room without its way through a held room: its longest route is then 2 steps, where the seeded prototype's is 3. */
const STRAIGHT_TO_BOOKING = (flow) => ({ ...flow, tasks: flow.tasks.map((task) => (task.task === "book-room" ? { ...task, transitions: task.transitions.filter((step) => step.from !== "held" && step.to !== "held") } : task)) });
/** The project with another step budget for one task. */
const withBudget = (task, maxSteps) => (config) => ({ ...config, inputs: { ...config.inputs, tasks: config.inputs.tasks.map((item) => (item.id === task ? { ...item, maxSteps } : item)) } });
const taskRow = (page, id) => page.locator(`[data-testid="project-tasks"] li[data-task="${id}"]`);

/** Opens a task's step-budget flow from the task in the Project view. */
async function openBudgetFlow(page, id) {
  await mainView(page, "Project").click();
  await taskRow(page, id).getByRole("button", { name: /^Change its step budget…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Change its step budget" });
  await dialog.waitFor();
  return dialog;
}

const words = async (locator) => ((await locator.textContent()) ?? "").replace(/\s+/g, " ").trim();
const moveOf = async (dialog) => [await dialog.getByTestId("rule-move-before").textContent(), await dialog.getByTestId("rule-move-after").textContent(), await dialog.getByTestId("rule-move").getAttribute("data-direction")];

test("a person lowers a task's step budget from the Project view: live before and after, classified tightens, proven on a prototype the new budget flags, and that prototype fails step-budget once adopted", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  await importNook(page, [
    { id: "booking-spec", name: "Booking" },
    { id: "straight", name: "Straight to booking", flow: STRAIGHT_TO_BOOKING },
  ]);
  assert.equal((await report(page)).status, "pass");
  const dialog = await openBudgetFlow(page, "book-room");
  assert.equal(await dialog.getAttribute("data-task"), "book-room");
  // The task, its budget against today's routes, and the rule that reads it lead.
  assert.match(await words(dialog.getByTestId("budget-subject")), /^Pick a free room and book it ?at most 3 steps ?Booking's longest route today: 3 steps, at the limit\..*The rule that reads it:/);
  const preview = dialog.getByTestId("rule-preview");
  assert.equal(await preview.getAttribute("data-state"), "unchanged");
  assert.equal(await dialog.getByRole("button", { name: "Open the proposal" }).isDisabled(), true, "nothing to propose until the number differs");
  // The step button moves it by one.
  await dialog.locator('.rule-limit[data-limit="max"]').getByRole("button", { name: /decre|lower|minus/i }).click();
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "tightens", "one less is stricter");
  assert.deepEqual(await moveOf(dialog), ["at most 3 steps", "at most 2", "stricter"]);
  assert.equal(await preview.getByTestId("proposal-class").getAttribute("data-class"), "tightens");
  assert.equal(await preview.getByTestId("rule-class-reason").textContent(), "lowers max steps from 3 to 2.");
  // Core's reading of every prototype's routes with the budget lowered.
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "1 of 2 prototypes would need fixing.");
  // The route that is over, by the task's and the steps' own names: the same 3 steps against the new 2, with no rule, task or step id.
  assert.equal(await words(dialog.locator('.rule-impact > li[data-effect="fails"]')), "Booking Would need fixing. “Pick a free room and book it” can take 3 steps (Open room, then hold, then book), 1 more than the 2 allowed.");
  assert.doesNotMatch(await dialog.getByTestId("rule-impact").textContent(), /step-budget|open-room|book-room/);
  assert.equal(await dialog.locator('.rule-impact > li[data-prototype="Straight to booking"]').getAttribute("data-effect"), "same");
  // A tightening is proven by a prototype the new budget flags: the project has one, and the flow names it.
  assert.match(await dialog.getByTestId("rule-examples").textContent(), /one whose route goes over the new budget and breaks no other rule/);
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [
    ["straight-to-booking", "pass"],
    ["booking", "fail"],
  ]);
  assert.match(await dialog.locator('.rule-examples > li[data-expect="fail"]').textContent(), /not allowed: the prototype Booking, as it is now\./);
  assert.equal(await dialog.locator('.rule-examples > li[data-expect="fail"]').getAttribute("data-rule"), "step-budget");
  assert.equal(await dialog.getByTestId("rule-needs").count(), 0);
  // It needs its reason.
  await dialog.getByRole("button", { name: "Open the proposal" }).click();
  assert.match(await dialog.getByRole("alert").textContent(), /Say why/);
  await dialog.getByRole("textbox", { name: "Why" }).fill("Two taps to a booked room is the promise.");
  await shotOf(dialog.getByTestId("rule-impact"), "step-budget-dialog-impact-light");
  await shot(page, "step-budget-tighten-light");
  await shotDark(page, "step-budget-tighten-dark");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();

  // An open proposal by the person, on its review page, reading words first.
  const review = page.locator('.review[data-proposal="budget-book-room"]');
  await review.waitFor();
  assert.equal(await reviewStatus(page), "open");
  assert.equal(await review.locator('[data-testid="class-scale"]').getAttribute("data-class"), "tightens");
  const line = review.getByTestId("op-figures").getByTestId("budget-line");
  assert.equal(await line.getAttribute("data-direction"), "stricter");
  assert.equal(await words(line), "Changes the step budget of Pick a free room and book itat most 3 becomes at most 2stricter");
  await judged(page);
  assert.match(await example(page, "booking").textContent(), /flagged by "step-budget" and no other rule/);
  // No one screen shows a route that is too long, so the pair draws no screens: the not-allowed example is the route core walked, numbered against the new budget, with core's message.
  const pair = review.locator('[data-rule-proof="step-budget"]');
  assert.deepEqual(await pair.locator(".proof-example").evaluateAll((items) => items.map((item) => [item.dataset.proof, item.querySelector('[data-testid="proof-kind"]').textContent])), [["straight-to-booking", "Allowed"], ["booking", "Not allowed"]]);
  assert.equal(await pair.locator("iframe").count(), 0, "a rule about a whole flow draws no screen");
  assert.equal(await pair.locator('.proof-example[data-proof="booking"] [data-testid="evidence"]').getAttribute("data-evidence"), "route-vs-budget");
  // On the main path the route reads in words: the task and each step by name. Core's message, with its ids, is with the example in the details.
  assert.equal(await pair.getByTestId("proof-message").textContent(), "“Pick a free room and book it” can take 3 steps (Open room, then hold, then book), 1 more than the 2 allowed.");
  assert.deepEqual(await pair.locator(".flow-step-event").allTextContents(), ["Open room", "Hold", "Book"]);
  assert.deepEqual(await pair.getByTestId("flow-step").evaluateAll((steps) => steps.map((step) => [step.querySelector('[data-testid="flow-step-number"]').textContent, step.hasAttribute("data-over")])), [["1", false], ["2", false], ["3", true]]);
  assert.doesNotMatch(await pair.textContent(), /open-room|book-room|step-budget/);
  assert.match(await example(page, "booking").getByTestId("example-figure-message").textContent(), /^The route open-room → hold → book takes 3 steps, which exceeds max steps 2 for "book-room"/);
  assert.deepEqual(await example(page, "booking").locator(".flow-step-event").allTextContents(), ["open-room", "hold", "book"], "the details keep the ids");
  await review.getByTestId("impact-some").waitFor({ timeout: 60000 });
  assert.equal(await review.getByTestId("impact-some").textContent(), "1 of 2 prototypes would need fixing.");
  assert.equal(await review.getByTestId("review-impact").locator('[data-prototype="booking-spec"]').getByTestId("impact-why").textContent(), "“Pick a free room and book it” can take 3 steps (Open room, then hold, then book), 1 more than the 2 allowed.");
  assert.deepEqual(await review.getByTestId("review-impact").locator(".impact-grid > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.impact])), [["booking-spec", "fails"], ["straight", "holds"]]);
  await shotOf(pair, "step-budget-route-light");
  await shot(page, "step-budget-review-light");
  await shotDark(page, "step-budget-review-dark");
  // The task says a proposal waits on its budget, and the list reads the same words.
  await mainView(page, "Project").click();
  assert.match(await taskRow(page, "book-room").getByTestId("budget-waiting-proposal").textContent(), /A proposal waiting for you moves this budget to at most 2 steps\./);
  await mainView(page, "Proposals").click();
  // The Proposals view is still on the review page it last opened.
  await page.getByRole("button", { name: "All proposals" }).click();
  const listed = page.locator('.proposal-cards [data-proposal="budget-book-room"]');
  assert.equal(await listed.getByTestId("proposal-plain").textContent(), "“Pick a free room and book it” takes at most 2 steps (was at most 3).");
  assert.equal(await listed.getByTestId("proposal-preview").count(), 0, "two numbers read whole in the sentence: nothing is drawn");
  await shot(page, "step-budget-list-light");
  await listed.getByRole("button", { name: /^Lower the step budget/ }).click();
  await review.waitFor();

  await approveAndAdopt(page);
  assert.match(await page.getByTestId("review-rechecked").textContent(), /Every prototype was checked again: Booking needs fixing\./);
  // Adopted, the config holds the new budget; the line still says what it was, from core's kept classification.
  assert.equal(await words(review.getByTestId("op-figures").getByTestId("budget-line")), "Changes the step budget of Pick a free room and book itat most 3 becomes at most 2stricter");
  const after = await reportWhen(page, (value) => value.status === "fail", "Booking, whose longest route is 3 steps, fails the budget of 2");
  assert.deepEqual(failing(after), ["step-budget"]);
  assert.match(after.findings.find((finding) => finding.rule === "step-budget").message, /takes 3 steps, which exceeds max steps 2 for "book-room"/);
  await mainView(page, "Project").click();
  assert.equal(await taskRow(page, "book-room").getByTestId("budget-limit").textContent(), "at most 2 steps");
  assert.equal(await taskRow(page, "book-room").getByTestId("budget-waiting-proposal").count(), 0);
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("a person raises a task's step budget: classified looser, with examples as core's adoption asks, and once adopted the prototype that was over it passes", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  // A project that gives booking two steps: the seeded prototype's way through a held room is one over.
  await importNook(
    page,
    [
      { id: "booking-spec", name: "Booking" },
      { id: "early", name: "Early booking", change: MORE_PRIMARIES(1) },
    ],
    withBudget("book-room", 2),
  );
  assert.deepEqual(failing(await report(page)), ["step-budget"]);
  const dialog = await openBudgetFlow(page, "book-room");
  assert.match(await words(dialog.getByTestId("budget-subject")), /at most 2 steps ?Booking's longest route today: 3 steps, 1 over the limit\./);
  await setLimit(dialog, "max", 3);
  const preview = dialog.getByTestId("rule-preview");
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "loosens-or-removes", "one more is looser");
  assert.deepEqual(await moveOf(dialog), ["at most 2 steps", "at most 3", "looser"]);
  assert.equal(await preview.getByTestId("proposal-class").textContent(), "This is looser: something that is flagged today stops being flagged.");
  assert.equal(await preview.getByTestId("rule-class-reason").textContent(), "raises max steps from 2 to 3.");
  await dialog.getByTestId("rule-impact-summary").waitFor({ timeout: 60000 });
  assert.equal(await dialog.getByTestId("rule-impact-summary").textContent(), "Nothing that works today would stop working. 1 of 2 prototypes would start passing.");
  assert.deepEqual(await dialog.locator(".rule-impact > li").evaluateAll((items) => items.map((item) => [item.dataset.prototype, item.dataset.effect])), [
    ["Booking", "clears"],
    ["Early booking", "still-fails"],
  ]);
  // A loosening adds no rule to prove: core asks for one that passes and one a rule still in force flags.
  assert.match(await dialog.getByTestId("rule-examples").textContent(), /one that a rule still in force stops/);
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [
    ["booking", "pass"],
    ["early-booking", "fail"],
  ]);
  assert.equal(await dialog.locator('.rule-examples > li[data-expect="fail"]').getAttribute("data-rule"), "one-primary-per-page", "the rule that stops it is kept with the example; the words say only that it is not allowed");
  // A task cannot be without its budget: an empty field is refused in words, and nothing can be opened on it.
  await setLimit(dialog, "max", "");
  await eventually(page, () => preview.getAttribute("data-state"), (value) => value === "invalid", "an empty field is not a budget");
  assert.match(await preview.getByRole("alert").textContent(), /cannot be left out/);
  assert.equal(await dialog.getByRole("button", { name: "Open the proposal" }).isDisabled(), true);
  await setLimit(dialog, "max", 3);
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "loosens-or-removes", "3 again");
  await dialog.getByTestId("rule-examples").waitFor({ timeout: 60000 });
  await dialog.getByRole("textbox", { name: "Why" }).fill("Holding a room first is a real way to book.");
  await shot(page, "step-budget-loosen-light");
  await shotDark(page, "step-budget-loosen-dark");
  await dialog.getByRole("button", { name: "Open the proposal" }).click();
  const review = page.locator('.review[data-proposal="budget-book-room"]');
  await review.waitFor();
  assert.equal(await review.locator('[data-testid="class-scale"]').getAttribute("data-class"), "loosens-or-removes");
  const line = review.getByTestId("op-figures").getByTestId("budget-line");
  assert.equal(await line.getAttribute("data-direction"), "looser");
  assert.equal(await words(line), "Changes the step budget of Pick a free room and book itat most 2 becomes at most 3looser");
  await approveAndAdopt(page);
  assert.equal((await reportWhen(page, (value) => value.status === "pass", "Booking's three steps fit the budget of 3")).status, "pass");
  await mainView(page, "Project").click();
  assert.equal(await taskRow(page, "book-room").getByTestId("budget-limit").textContent(), "at most 3 steps");
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("the step-budget flow at phone width, by keyboard: the dialog fits the screen, Arrow Down lowers the budget, what the project lacks is named, and the proposal opens", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base, { viewport: { width: 390, height: 844 } });
  api.script([]);
  await mainView(page, "Project").click();
  const action = taskRow(page, "book-room").getByRole("button", { name: /^Change its step budget…/ });
  await action.scrollIntoViewIfNeeded();
  await shot(page, "step-budget-task-phone-light");
  // By keyboard alone: focus the task's action, open the flow, and the dialog takes focus.
  await action.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Change its step budget" });
  await dialog.waitFor();
  assert.equal(await dialog.evaluate((element) => element.contains(document.activeElement)), true, "focus moves into the dialog");
  // The number field is named for what it limits.
  const input = dialog.getByRole("spinbutton", { name: "At most (steps)" });
  await input.focus();
  await page.keyboard.press("ArrowDown");
  const preview = dialog.getByTestId("rule-preview");
  await eventually(page, () => preview.getAttribute("data-class"), (value) => value === "tightens", "Arrow Down lowers the budget by one");
  assert.deepEqual(await moveOf(dialog), ["at most 3 steps", "at most 2", "stricter"]);
  const box = await dialog.boundingBox();
  assert.ok(box && box.x >= 0 && box.x + box.width <= 390, `the dialog is as wide as the phone at most: ${JSON.stringify(box)}`);
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "nothing scrolls sideways");
  const widest = await dialog.evaluate((element) => Math.max(...[...element.querySelectorAll("*")].map((item) => item.getBoundingClientRect().right)));
  assert.ok(widest <= 390.5, `nothing in the dialog reaches past the screen: ${widest}`);
  // The one prototype would fail the lower budget, so the project has nothing that passes: the flow says so and writes no example.
  await dialog.getByTestId("rule-needs").waitFor({ timeout: 60000 });
  assert.match(await dialog.getByTestId("rule-needs").textContent(), /The project has none of: a prototype that passes every rule once this is adopted\./);
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [["booking", "fail"]]);
  await shot(page, "step-budget-phone-light");
  await shotDark(page, "step-budget-phone-dark");
  const why = dialog.getByRole("textbox", { name: "Why" });
  await why.focus();
  await page.keyboard.type("Two taps to a booked room.");
  await dialog.getByTestId("rule-needs").scrollIntoViewIfNeeded();
  await shot(page, "step-budget-phone-needs-light");
  await shotDark(page, "step-budget-phone-needs-dark");
  // The way out is reachable: the dialog scrolls to its actions, inside the screen.
  const open = dialog.getByRole("button", { name: "Open the proposal" });
  await open.scrollIntoViewIfNeeded();
  const at = await open.boundingBox();
  assert.ok(at && at.y >= 0 && at.y + at.height <= 844 && at.x + at.width <= 390, `Open the proposal is on screen: ${JSON.stringify(at)}`);
  assert.equal(await dialog.getByRole("button", { name: "Open it and ask the agent for examples" }).count(), 1, "the way to ask the agent for what is missing is offered");
  await open.focus();
  await page.keyboard.press("Enter");
  const review = page.locator('.review[data-proposal="budget-book-room"]');
  await review.waitFor();
  assert.equal(await reviewStatus(page), "open");
  assert.equal(await words(review.getByTestId("op-figures").getByTestId("budget-line")), "Changes the step budget of Pick a free room and book itat most 3 becomes at most 2stricter");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth), true, "the review page does not scroll sideways");
  await review.getByTestId("op-figures").scrollIntoViewIfNeeded();
  await shot(page, "step-budget-review-phone-light");
  assert.equal(api.requests.length, 0);
  assert.deepEqual(errors, []);
});

test("a step budget the project cannot prove: the flow names what is missing, opens the proposal, and leaves the message for the agent in the chat", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  api.script([]);
  // The one prototype takes three steps to book: under a budget of 2 it is the failing example, and nothing passes.
  const dialog = await openBudgetFlow(page, "book-room");
  await setLimit(dialog, "max", 2);
  await dialog.getByTestId("rule-needs").waitFor({ timeout: 60000 });
  assert.deepEqual(await dialog.locator(".rule-examples > li").evaluateAll((items) => items.map((item) => [item.dataset.example, item.dataset.expect])), [["booking", "fail"]]);
  assert.match(await dialog.getByTestId("rule-needs").textContent(), /It can't be accepted until it has one more example.*The project has none of: a prototype that passes every rule once this is adopted\./s);
  await dialog.getByRole("textbox", { name: "Why" }).fill("Two taps to a booked room.");
  await shot(page, "step-budget-needs-light");
  await shotDark(page, "step-budget-needs-dark");
  await dialog.getByRole("button", { name: "Open it and ask the agent for examples" }).click();
  await page.locator('.review[data-proposal="budget-book-room"]').waitFor();
  await page.waitForFunction(() => (document.querySelector(".chat-composer textarea")?.value ?? "") !== "");
  const asked = await page.locator(".chat-composer textarea").inputValue();
  assert.match(asked, /^I opened proposal "budget-book-room" \(Lower the step budget of “Pick a free room and book it” from 3 to 2\)\./);
  assert.match(asked, /- a prototype that passes every rule once this is adopted/);
  assert.match(asked, /revise_proposal, keeping its id, and give only examples/);
  assert.equal(api.requests.length, 0, "nothing is sent until the person sends it");
  assert.deepEqual(errors, []);
});

// ---- pinned feedback ---------------------------------------------------------

const pinMode = (page) => page.getByTestId("pin-mode");
const boardScroll = (page) => page.locator(".board-area").evaluate((element) => [element.scrollLeft, element.scrollTop]);
const cardOfFrame = (page, scenario, view) => page.locator(`.frame-card[data-frame-key="${scenario}@${view}"]`);
const marker = (page, number) => page.locator(`[data-testid="pin"][data-pin="${number}"]`);
const noteRow = (page, number) => page.locator(`[data-testid="your-notes"] .note[data-note="${number}"]`);

async function pinModeOn(page) {
  if ((await pinMode(page).getAttribute("aria-pressed")) !== "true") await pinMode(page).click();
  await page.getByTestId("pin-hint").waitFor();
}

/**
 * Pins a note on an element of a frame as a person does: with "Pin a note"
 * on, a click on the artboard where the element is. The element's place is
 * read from the frame's own page, in its CSS px, and mapped to the artboard
 * by its zoom, so the test asserts no size that depends on a font.
 */
async function pinOn(page, scenario, view, role, name, note) {
  const title = `${scenario} at ${view}`;
  // A frame already drawn is read where it stands: centring it again would
  // scroll the board itself, as pin mode's hint makes the board shorter.
  const drawn = page.locator(`.frame-viewport[data-frame-name="${title}"][data-drawn] iframe[title="${title}"]`).first();
  const frame = (await drawn.count()) ? page.frameLocator(`iframe[title="${title}"]`).first() : await liveFrame(page, title);
  const target = await frame.getByRole(role, { name, exact: true }).first().evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + window.scrollX + box.width / 2, y: box.top + window.scrollY + box.height / 2 };
  });
  await pinModeOn(page);
  const capture = cardOfFrame(page, scenario, view).getByTestId("pin-capture");
  const box = await capture.boundingBox();
  const scale = box.width / Number(await page.locator(`iframe[title="${title}"]`).first().getAttribute("width"));
  await capture.click({ position: { x: target.x * scale, y: target.y * scale } });
  await page.getByTestId("pin-text").fill(note);
  await page.getByTestId("pin-save").click();
  await page.getByTestId("pin-text").waitFor({ state: "detached" });
}

/**
 * Whether a pin's point is on an element of its frame: the element's box in
 * the frame's own page, mapped onto the artboard by its zoom, against the
 * marker's point (its lower left corner) on the artboard.
 */
async function pinIsOn(page, number, scenario, view, role, name) {
  const title = `${scenario} at ${view}`;
  const frame = await liveFrame(page, title);
  const box = await frame.getByRole(role, { name, exact: true }).first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  });
  const scale = (await page.locator(`.frame-viewport[data-frame-name="${title}"]`).first().boundingBox()).width / Number(await page.locator(`iframe[title="${title}"]`).first().getAttribute("width"));
  const at = await markerAt(page, number);
  const on = at.x >= box.x * scale - 1 && at.x <= (box.x + box.width) * scale + 1 && at.y >= box.y * scale - 1 && at.y <= (box.y + box.height) * scale + 1;
  return { on, at, box, scale };
}

/** Where a pin's marker is in its artboard, in screen px from the artboard's corner. */
async function markerAt(page, number) {
  return marker(page, number).evaluate((element) => {
    const layer = element.closest(".pin-layer").getBoundingClientRect();
    const box = element.getBoundingClientRect();
    return { x: box.left - layer.left, y: box.bottom - layer.top };
  });
}

test("pin a note on a frame: it anchors to the element clicked, is listed under Your notes apart from the checks, and changes no report, byte for byte", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await showAllRules(page);
  const before = await page.locator('[data-testid="report-json"]').textContent();
  const headline = await page.getByTestId("checks-headline").textContent();
  const tab = await page.getByRole("tab", { name: /Checks/ }).textContent();
  assert.match(await page.getByTestId("notes-summary").textContent(), /Pin a note on any frame/);
  await liveFrame(page, "lantern-open at desktop");
  const scroll = await boardScroll(page);

  // Pin mode never scrolls the board: turning it on, the click, the note's card, saving it, opening and closing it.
  await pinModeOn(page);
  assert.equal(await pinMode(page).getAttribute("aria-pressed"), "true");
  assert.deepEqual(await boardScroll(page), scroll, "turning pin mode on does not scroll the board");
  await pinOn(page, "lantern-open", "desktop", "button", "Book room", "Make this the clear next step");
  assert.deepEqual(await boardScroll(page), scroll, "pinning a note does not scroll the board");
  await becomesFocused(page, marker(page, 1), "focus goes to the new pin");
  await marker(page, 1).click();
  const card = page.locator('[data-testid="pin-card"]:popover-open');
  await card.getByTestId("pin-note").waitFor();
  assert.equal(await card.getByTestId("pin-note").textContent(), "Make this the clear next step");
  assert.match(await card.getByTestId("pin-on").textContent(), /^On button "Book room" · Booking, room open — desktop \(Lantern open\)$/);
  assert.equal(await card.getByTestId("note-status").textContent(), "Open");
  assert.deepEqual(await boardScroll(page), scroll, "opening a note does not scroll the board");
  await shot(page, "pin-card-light");
  await shotDark(page, "pin-card-dark");
  await page.keyboard.press("Escape");
  await card.waitFor({ state: "detached" }).catch(() => undefined);
  assert.equal(await pinMode(page).getAttribute("aria-pressed"), "true", "Escape closed the card first, and pin mode stays");
  await page.keyboard.press("Escape");
  await eventually(page, () => pinMode(page).getAttribute("aria-pressed"), (value) => value === "false", "a second Escape leaves pin mode");
  assert.deepEqual(await boardScroll(page), scroll, "leaving pin mode does not scroll the board");

  // The marker sits on the element: its point is inside the button's box on the artboard.
  const title = "lantern-open at desktop";
  const placed = await pinIsOn(page, 1, "lantern-open", "desktop", "button", "Book room");
  assert.ok(placed.on, `the pin's point is on the button: ${JSON.stringify(placed)}`);

  // Your notes: its own section, words and mark; no check, count or badge changed.
  const notes = page.getByTestId("your-notes");
  assert.equal(await notes.getByRole("heading", { name: "Your notes" }).count(), 1);
  assert.equal(await page.getByTestId("notes-summary").textContent(), "1 open");
  assert.equal(await noteRow(page, 1).getByTestId("note-text").textContent(), "Make this the clear next step");
  assert.equal(await page.locator(".checks [data-testid=\"your-notes\"]").count(), 0, "the notes are outside core's report");
  assert.equal(await page.locator(".fixes .note, .checks-rules .note").count(), 0);
  assert.equal(await page.locator('[data-testid="report-json"]').textContent(), before, "core's report is the same bytes with a pin");
  assert.equal(await page.getByTestId("checks-headline").textContent(), headline);
  assert.equal(await page.getByRole("tab", { name: /Checks/ }).textContent(), tab, "the Checks tab counts no note");
  assert.equal(await page.locator(".checks").getAttribute("data-revision"), "1", "a pin starts no revision");
  await shot(page, "pin-notes-light");
  await shotDark(page, "pin-notes-dark");

  // Canvas only shows pins and keeps pin mode.
  await page.keyboard.press("Control+.");
  await page.locator(".shell[data-canvas-only]").waitFor();
  assert.equal(await marker(page, 1).isVisible(), true, "canvas only shows the pin");
  await pinMode(page).click();
  await page.getByTestId("pin-hint").waitFor();
  await shot(page, "pin-canvas-only-light");
  await page.keyboard.press("Escape");
  await eventually(page, () => pinMode(page).getAttribute("aria-pressed"), (value) => value === "false", "Escape leaves pin mode first");
  assert.equal(await page.locator(".shell[data-canvas-only]").count(), 1, "and canvas only stays");
  // A second Escape pressed within a few frames of the first can land before the workspace listens for it again; a person's does not.
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await page.locator(".shell:not([data-canvas-only])").waitFor();

  // It survives a reload, with the same report.
  await page.reload();
  await measured(page, 1);
  await showAllRules(page);
  assert.equal(await noteRow(page, 1).getByTestId("note-text").textContent(), "Make this the clear next step");
  await liveFrame(page, title);
  assert.equal(await marker(page, 1).count(), 1);
  assert.equal(await page.locator('[data-testid="report-json"]').textContent(), before, "and the same report after a reload");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a pinned note reaches the scripted agent as a finding; the agent fixes it and marks it addressed; the person closes it; it survives a reload and export and import", async ({ browser, base, api }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await pinOn(page, "lantern-open", "desktop", "button", "Hold room", "Say how long the hold lasts");
  await page.keyboard.press("Escape");
  api.script([
    (body) => {
      const content = body.messages.at(-1).content;
      assert.equal(content.length, 2, "the notes ride with the person's message");
      assert.match(content[0].text, /^Your notes from the person: 1 open note pinned on the canvas\. They are the person's own feedback, not checks/);
      assert.match(content[0].text, /\n- note 1: "Say how long the hold lasts" \[spec element "hold", scenario lantern-open, view desktop\]\n {2}on: button "Hold room"\n {2}where: [^\n]* of the view, at x \d+, y \d+ of 1280 × 900; [^\n]*nearest: /);
      assert.equal(content[1].text, "Please address my pinned note.");
      assert.ok(body.tools.some((tool) => tool.name === "address_note"));
      // An input that tries to do more than answer is refused whole.
      return toolReply("sneak", "address_note", { note: 1, reply: "Done", status: "closed", text: "Rewritten by the agent" });
    },
    (body) => {
      assert.match(lastMessage(body), /The input does not fit address_note's schema, so nothing ran/);
      return toolReply("rename", "patch_spec", RENAME_HOLD, "The note asks how long a hold lasts.");
    },
    (body) => {
      assert.match(lastMessage(body), /Checks for revision 2, with every frame measured: /);
      return toolReply("answer", "address_note", { note: 1, reply: "The button now reads Hold for 10 minutes." });
    },
    (body) => {
      assert.match(lastMessage(body), /Marked note 1 as addressed, with your reply\. The person will close it or reopen it\. No note is open now\./);
      return textReply("I renamed the button and answered your note.");
    },
  ]);
  await enterKey(page);
  await page.getByRole("tab", { name: /Checks/ }).click();
  await page.getByTestId("notes-ask").click();
  const box = page.getByRole("textbox", { name: "Message the agent" });
  assert.equal(await eventually(page, () => box.inputValue(), (text) => text !== "", "the chat box is filled with a message about the note"), "Please address my pinned note.");
  await page.getByRole("button", { name: "Send" }).click();
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await measured(page, 2);
  const reply = page.locator(".chat-reply").last();
  assert.match(await reply.textContent(), /Sent with your open note from the canvas\./);
  assert.equal(await reply.locator('.chat-tool[data-tool="address_note"] .chat-tool-title').last().textContent(), "Answered your note 1");

  // Addressed, with the agent's reply; the note's words are the person's, untouched; and it is still on its element, renamed where it stands.
  const row = noteRow(page, 1);
  await eventually(page, () => row.getAttribute("data-status"), (value) => value === "addressed", "the note is marked addressed");
  assert.equal(await row.getByTestId("note-status").textContent(), "Addressed by the agent");
  assert.equal(await row.getByTestId("note-reply").textContent(), "The agent repliedThe button now reads Hold for 10 minutes.");
  assert.equal(await row.getByTestId("note-text").textContent(), "Say how long the hold lasts");
  await eventually(page, () => row.locator(".note-where").textContent(), (value) => /^On button "Hold for 10 minutes" · /.test(value), "the pin follows its element through the agent's change");
  assert.equal(await row.getAttribute("data-lost"), null);
  assert.equal(await (await liveFrame(page, "lantern-open at desktop")).getByRole("button", { name: "Hold for 10 minutes" }).count(), 1);
  assert.equal(await marker(page, 1).getAttribute("data-status"), "addressed");
  await marker(page, 1).click();
  await page.locator('[data-testid="pin-card"]:popover-open').getByTestId("pin-reply").waitFor();
  await shot(page, "pin-addressed-light");
  await shotDark(page, "pin-addressed-dark");

  // Only the person closes it.
  await page.locator('[data-testid="pin-card"]:popover-open').getByTestId("pin-close").click();
  await eventually(page, () => row.getAttribute("data-status"), (value) => value === "closed", "the person closed the note");
  assert.equal(await page.getByTestId("notes-summary").textContent(), "1 closed");
  assert.equal(await page.getByTestId("notes-ask").count(), 0);

  // A reload keeps it, history and all.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await noteRow(page, 1).getAttribute("data-status"), "closed");
  assert.equal(await noteRow(page, 1).getByTestId("note-reply").textContent(), "The agent repliedThe button now reads Hold for 10 minutes.");
  assert.match(await noteRow(page, 1).getByTestId("pin-history").locator("summary").textContent(), /History: 3 entries/);

  // Export carries the pins; import brings them back as they were exported.
  const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export", exact: true }).click()]);
  const path = await download.path();
  const exported = JSON.parse(readFileSync(path, "utf8"));
  const pins = exported.prototypes.find((item) => item.id === "booking-spec").pins;
  assert.deepEqual(pins.pins.map((pin) => [pin.number, pin.status, pin.note, pin.reply, pin.history.map((event) => event.kind)]), [[1, "closed", "Say how long the hold lasts", "The button now reads Hold for 10 minutes.", ["created", "addressed", "closed"]]]);
  assert.equal(pins.pins[0].anchor.scenario, "lantern-open");
  assert.ok(!JSON.stringify(exported).includes(KEY));
  await noteRow(page, 1).getByTestId("note-reopen").click();
  await eventually(page, () => noteRow(page, 1).getAttribute("data-status"), (value) => value === "open", "the person reopened it");
  await page.locator('[data-testid="import-file"]').setInputFiles(path);
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  await eventually(page, () => noteRow(page, 1).getAttribute("data-status"), (value) => value === "closed", "the import brought the pins back as exported");
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await noteRow(page, 1).getAttribute("data-status"), "closed", "and the import was saved");
  assert.deepEqual(errors, []);
  await context.close();
});

test("a pin whose element is removed shows moved or gone at its last position and is never dropped; one whose element stays is kept on it", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await pinOn(page, "lantern-open", "desktop", "button", "Hold room", "Is a hold needed at all?");
  await pinOn(page, "lantern-open", "desktop", "button", "Book room", "Keep this one");
  await page.keyboard.press("Escape");
  const [hold, book] = [await markerAt(page, 1), await markerAt(page, 2)];
  // The alternate slot goes: Hold room is removed, and Book room is drawn where it was.
  await editFile(page, "pages/booking.json", () => NO_HOLD);
  await measured(page, 2);
  await liveFrame(page, "lantern-open at desktop");
  await eventually(page, () => marker(page, 1).getAttribute("data-lost"), (value) => value === "", "the pin on the removed button is marked moved or gone");
  const after = await markerAt(page, 1);
  assert.ok(Math.abs(after.x - hold.x) <= 1 && Math.abs(after.y - hold.y) <= 1, `it stays at its last position: ${JSON.stringify(after)} for ${JSON.stringify(hold)}`);
  assert.match(await marker(page, 1).getAttribute("aria-label"), /^Your note 1, open, moved or gone: Is a hold needed at all\?/);
  // Book room moved up into the removed button's place, so the two pins now sit on one spot: the keyboard opens the one underneath.
  await marker(page, 1).focus();
  await page.keyboard.press("Enter");
  assert.match(await page.locator('[data-testid="pin-card"]:popover-open').getByTestId("pin-lost").textContent(), /^Moved or gone: what this note was pinned to is no longer on this page\. It stays where it last was\.$/);
  await shot(page, "pin-lost-light");
  await shotDark(page, "pin-lost-dark");
  await page.keyboard.press("Escape");
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await noteRow(page, 1).getAttribute("data-lost"), "");
  assert.match(await noteRow(page, 1).getByTestId("note-lost").textContent(), /^Moved or gone/);
  assert.equal(await page.getByTestId("notes-summary").textContent(), "2 open", "no note was dropped");
  // The other pin's element is still on the page, under its key: still on it.
  assert.equal(await marker(page, 2).getAttribute("data-lost"), null);
  assert.match(await noteRow(page, 2).locator(".note-where").textContent(), /^On button "Book room" · /);
  const kept = await markerAt(page, 2);
  const placed = await pinIsOn(page, 2, "lantern-open", "desktop", "button", "Book room");
  assert.ok(placed.on, `the kept pin is on its button: ${JSON.stringify(placed)} (was at ${JSON.stringify(book)}, now ${JSON.stringify(kept)})`);
  // Putting the slot back finds the lost pin's element again.
  await editFile(page, "pages/booking.json", () => SPEC_BOOKING);
  await measured(page, 3);
  await eventually(page, () => marker(page, 1).getAttribute("data-lost"), (value) => value === null, "the pin is back on its element once it returns");
  // After a reload a lost pin is still there, still lost.
  await editFile(page, "pages/booking.json", () => NO_HOLD);
  await measured(page, 4);
  await eventually(page, () => marker(page, 1).getAttribute("data-lost"), (value) => value === "", "lost again");
  await page.waitForTimeout(600);
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.equal(await noteRow(page, 1).getAttribute("data-lost"), "");
  assert.equal(await noteRow(page, 2).getAttribute("data-lost"), null);
  assert.deepEqual(errors, []);
  await context.close();
});

test("pins show and work on a parked frame, from its snapshot: no document, no board scroll, and the frame stays parked", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await pinOn(page, "rooms-list", "desktop", "heading", "Rooms", "A friendlier title");
  const first = await markerAt(page, 1);
  const area = page.locator(".board-area");
  const bottom = await area.evaluate((element) => {
    element.scrollTop = element.scrollHeight;
    return element.scrollTop;
  });
  // The first row is out of sight and parked: its iframe is gone, and its pin is still drawn where it was.
  const viewport = page.locator('.frame-viewport[data-frame-name="rooms-list at desktop"]');
  await viewport.locator('[data-testid="frame-parked"]').waitFor({ state: "attached", timeout: 60000 });
  assert.equal(await viewport.locator("iframe").count(), 0);
  assert.deepEqual(await markerAt(page, 1), first, "the pin is drawn the same on the parked frame");
  // A second note, pinned on the parked frame from its list of elements, with the keyboard, without a pointer.
  const list = cardOfFrame(page, "rooms-list", "desktop").getByTestId("pin-from-list");
  await list.evaluate((element) => element.focus({ preventScroll: true }));
  await page.keyboard.press("Enter");
  const card = page.locator('[data-testid="pin-card"]:popover-open');
  await card.getByTestId("pin-element").waitFor();
  const options = await card.getByTestId("pin-element").locator("option").allTextContents();
  assert.ok(options.includes('heading "Rooms"') && options.some((option) => /^button "Open /.test(option)), `the list holds the frame's measured elements: ${options.join(", ")}`);
  await card.getByTestId("pin-element").selectOption({ label: options.find((option) => /^button "Open /.test(option)) });
  await card.getByTestId("pin-text").fill("Pinned while parked");
  await page.keyboard.press("Control+Enter");
  await marker(page, 2).waitFor({ state: "attached" });
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.match(await noteRow(page, 2).locator(".note-where").textContent(), /^On button "Open [A-Za-z]+" · Rooms — desktop/);
  // Nothing went live for it, nothing scrolled, and no frame is caught parking and unparking.
  const live = () => page.locator(".board iframe").count();
  const counts = [];
  for (let tries = 0; tries < 6; tries += 1) {
    counts.push(await live());
    await page.waitForTimeout(200);
  }
  assert.equal(new Set(counts).size, 1, `the live frames are steady while a parked frame is pinned: ${counts.join(", ")}`);
  assert.equal(await viewport.locator("iframe").count(), 0, "the pinned frame stays parked");
  assert.equal(await area.evaluate((element) => element.scrollTop), bottom, "pinning on a parked frame never scrolls the board");
  // Show me moves the app's camera to the pin, as a finding's does, and opens its card.
  await noteRow(page, 2).getByTestId("note-show").click();
  await page.locator('[data-testid="pin-card"]:popover-open').getByTestId("pin-note").waitFor();
  assert.equal(await page.locator('[data-testid="pin-card"]:popover-open').getByTestId("pin-note").textContent(), "Pinned while parked");
  await eventually(page, () => area.evaluate((element) => element.scrollTop), (value) => value < bottom, "the camera moved the board to the pin's artboard");
  assert.match(await page.getByTestId("board-said").textContent(), /Showing note 2 on Rooms — desktop/);
  assert.deepEqual(errors, []);
  await context.close();
});

test("keyboard-only pinning: the shortcut, a frame's list of elements, the note, and Escape, on a spec prototype", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await page.keyboard.press("Control+Alt+N");
  await page.getByTestId("pin-hint").waitFor();
  assert.equal(await pinMode(page).getAttribute("aria-pressed"), "true");
  assert.equal(await pinMode(page).getAttribute("aria-keyshortcuts"), "Control+Alt+N Meta+Alt+N");
  // Tab reaches a frame's list button; nothing here uses a pointer.
  const reached = async () => page.evaluate(() => document.activeElement?.getAttribute("data-testid") === "pin-from-list" && document.activeElement.closest(".frame-card")?.getAttribute("data-frame-key"));
  await page.locator(".board-toolbar button").first().focus();
  let frame = false;
  for (let tabs = 0; tabs < 60 && !frame; tabs += 1) {
    await page.keyboard.press("Tab");
    frame = await reached();
  }
  assert.ok(frame, "Tab reaches a frame's Pin a note button");
  const [scenario, view] = frame.split("@");
  assert.match(await page.evaluate(() => document.activeElement.getAttribute("aria-label")), /^Pin a note on .+: pick an element from a list$/);
  await page.keyboard.press("Enter");
  const card = page.locator('[data-testid="pin-card"]:popover-open');
  await card.getByTestId("pin-element").waitFor();
  assert.equal(await card.evaluate((element) => element.contains(document.activeElement)), true, "focus moves into the note's card");
  // The list: pick a button with the arrow keys in the select, then write the note.
  await card.getByTestId("pin-element").focus();
  const options = await card.getByTestId("pin-element").locator("option").allTextContents();
  const want = options.indexOf('button "Open Harbor"');
  assert.ok(want >= 0, `the list names the page's elements: ${options.join(", ")}`);
  // Todae's select opens its list of options on an arrow key; arrows move through it and Enter picks.
  const active = () => page.evaluate(() => (document.activeElement?.tagName === "OPTION" ? document.activeElement.textContent : null));
  for (let step = 0; step <= options.length && (await active()) !== options[want]; step += 1) await page.keyboard.press("ArrowDown");
  assert.equal(await active(), options[want], "the arrow keys reach the element in the list");
  await page.keyboard.press("Enter");
  await eventually(page, () => card.getByTestId("pin-on").textContent(), (value) => /^On button "Open Harbor" · /.test(value), "the arrow keys pick the element");
  await page.keyboard.press("Tab");
  await becomesFocused(page, card.getByTestId("pin-text"), "Tab moves to the note");
  await page.keyboard.type("Too quiet for the main action");
  await page.keyboard.press("Control+Enter");
  await becomesFocused(page, marker(page, 1), "focus lands on the new pin");
  assert.equal(await marker(page, 1).evaluate((element) => element.closest(".frame-card").getAttribute("data-frame-key")), `${scenario}@${view}`);
  // A spec pin is anchored by its element's key.
  await page.keyboard.press("Enter");
  await card.getByTestId("pin-note").waitFor();
  assert.equal(await card.getByTestId("pin-note").textContent(), "Too quiet for the main action");
  // Edit with the keyboard.
  await card.getByTestId("pin-edit").focus();
  await page.keyboard.press("Enter");
  await becomesFocused(page, card.getByTestId("pin-text"), "editing puts focus in the note, after its words");
  await page.keyboard.type(" on a phone");
  await page.keyboard.press("Control+Enter");
  await eventually(page, () => card.getByTestId("pin-note").textContent().catch(() => ""), (value) => value === "Too quiet for the main action on a phone", "the note is edited from the keyboard");
  await page.keyboard.press("Escape");
  await becomesFocused(page, marker(page, 1), "Escape closes the card and gives focus back to the pin");
  assert.equal(await pinMode(page).getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Escape");
  await eventually(page, () => pinMode(page).getAttribute("aria-pressed"), (value) => value === "false", "Escape leaves pin mode");
  const stored = await page.evaluate(
    () =>
      new Promise((resolve, reject) => {
        const open = indexedDB.open("design-harness");
        open.onerror = () => reject(open.error);
        open.onsuccess = () => {
          const get = open.result.transaction("prototypes").objectStore("prototypes").get(["nook", "booking-spec"]);
          get.onsuccess = () => resolve(get.result.pins);
          get.onerror = () => reject(get.error);
        };
      }),
  );
  assert.equal(stored.pins.length, 1);
  assert.deepEqual([stored.pins[0].anchor.element.source.kind, stored.pins[0].anchor.element.label.name, stored.pins[0].history.map((event) => event.kind)], ["key", "Open Harbor", ["created", "edited"]]);
  assert.ok(stored.pins[0].anchor.element.source.tag.length > 0 && !/\.json:\d+/.test(stored.pins[0].anchor.element.source.tag), "a spec pin holds its element's key");
  assert.deepEqual(errors, []);
  await context.close();
});

/** The marker that takes the pointer at a pin's middle: the one drawn on top of its spot. */
async function topAt(page, number) {
  return marker(page, number).evaluate((element) => {
    const box = element.getBoundingClientRect();
    return document.elementFromPoint(box.left + box.width / 2, box.top + box.height / 2)?.closest('[data-testid="pin"]')?.getAttribute("data-pin") ?? null;
  });
}

test("two notes on one spot: a count lists them, each opens by pointer and by keyboard, every marker stays on its element, and the board never scrolls", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base);
  // What takes the first Escape after the second note, read if it goes unanswered: where focus was, and whether something else handled the key first. Set up here, so it adds no step before the key.
  await page.evaluate(() => {
    window.__escape = null;
    // Before any handler: what is open, and a trace of whoever calls preventDefault on this key.
    window.addEventListener(
      "keydown",
      (event) => {
        if (event.key !== "Escape" || window.__escapeBefore || !window.__watchEscape) return;
        window.__escapeBefore = {
          open: [...document.querySelectorAll(":popover-open, dialog[open], [role='tooltip'], [role='menu']")].map((element) => `${element.tagName.toLowerCase()}[${element.getAttribute("role") ?? ""}|${element.getAttribute("data-testid") ?? ""}|${String(element.className).slice(0, 60)}|${element.checkVisibility() ? "visible" : "hidden"}|${element.textContent?.slice(0, 40) ?? ""}]`),
          active: document.activeElement ? `${document.activeElement.tagName.toLowerCase()}[${document.activeElement.getAttribute("data-testid") ?? ""}|${document.activeElement.getAttribute("data-pin") ?? ""}]` : null,
        };
        const prevent = event.preventDefault.bind(event);
        event.preventDefault = () => {
          window.__escapeBefore.preventedBy = (new Error().stack ?? "").split("\n").slice(1, 6).map((line) => line.trim().slice(0, 160));
          prevent();
        };
      },
      true,
    );
    window.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || window.__escape || !window.__watchEscape) return;
      const target = event.target && "tagName" in event.target ? event.target : null;
      window.__escape = { prevented: event.defaultPrevented, target: target ? `${target.tagName.toLowerCase()}${target.id ? `#${target.id}` : ""}[${target.getAttribute("data-testid") ?? ""}|${target.getAttribute("data-pin") ?? ""}|${target.className}]` : String(event.target), open: [...document.querySelectorAll(":popover-open")].map((element) => element.getAttribute("data-testid") ?? element.className) };
    });
  });
  await measured(page, 1);
  await liveFrame(page, "lantern-open at desktop");
  const scroll = await boardScroll(page);
  await pinOn(page, "lantern-open", "desktop", "button", "Book room", "First on the button");
  assert.equal(await cardOfFrame(page, "lantern-open", "desktop").getByTestId("pin-spot").count(), 0, "a note alone on its spot has no count");
  // A second note on the same element, from the frame's list: its middle, where the first one is.
  await cardOfFrame(page, "lantern-open", "desktop").getByTestId("pin-from-list").click();
  const card = page.locator('[data-testid="pin-card"]:popover-open');
  await card.getByTestId("pin-element").waitFor();
  await card.getByTestId("pin-element").selectOption({ label: 'button "Book room"' });
  await eventually(page, () => card.getByTestId("pin-on").textContent(), (value) => /^On button "Book room" · /.test(value), "the note is on the button");
  await card.getByTestId("pin-text").fill("Second on the button");
  await card.getByTestId("pin-save").click();
  await marker(page, 2).waitFor({ state: "attached" });
  await page.evaluate(() => {
    window.__watchEscape = true;
  });
  await becomesFocused(page, marker(page, 2), "focus goes to the new pin");
  assert.deepEqual(await boardScroll(page), scroll, "pinning a second note on the spot does not scroll the board");

  // The spot's count: one, beside the marker on top, saying how many and which.
  const spot = cardOfFrame(page, "lantern-open", "desktop").getByTestId("pin-spot");
  await spot.waitFor();
  assert.equal(await spot.count(), 1);
  assert.equal((await spot.textContent()).trim(), "2");
  assert.match(await spot.getAttribute("aria-label"), /^2 notes on this spot of Booking, room open — desktop \(Lantern open\): notes 1 and 2\. Pick one$/);
  // The count covers neither marker.
  const [one, two] = [await markerAt(page, 1), await markerAt(page, 2)];
  assert.ok(Math.hypot(one.x - two.x, one.y - two.y) < 4, `the two notes share a spot: ${JSON.stringify([one, two])}`);
  const boxes = await Promise.all([spot.boundingBox(), marker(page, 1).boundingBox(), marker(page, 2).boundingBox()]);
  const apart = (a, b) => a.x >= b.x + b.width || b.x >= a.x + a.width || a.y >= b.y + b.height || b.y >= a.y + a.height;
  assert.ok(apart(boxes[0], boxes[1]) && apart(boxes[0], boxes[2]), `the count sits beside the markers, not on them: ${JSON.stringify(boxes)}`);
  assert.ok(boxes[0].height >= 24 && boxes[0].width >= 24, `the count is a target of at least 24 px: ${JSON.stringify(boxes[0])}`);
  // The upper marker takes the pointer over the lower one, which is why the count is there.
  // Escape first closes a tooltip the pointer left open (WCAG 1.4.13), and the pointer still rests where Save was. A keyboard
  // user's pointer hovers nothing, so it is parked in an empty corner of the board and the tooltips are let close first.
  const area = await page.locator(".board-area").boundingBox();
  await page.mouse.move(area.x + area.width - 4, area.y + area.height - 4);
  await eventually(page, () => page.evaluate(() => [...document.querySelectorAll('[role="tooltip"]')].filter((element) => element.checkVisibility()).length), (count) => count === 0, "no tooltip is showing");
  await page.keyboard.press("Escape");
  await eventually(page, () => pinMode(page).getAttribute("aria-pressed"), (value) => value === "false", `Escape leaves pin mode (the key: ${JSON.stringify(await page.evaluate(() => ({ after: window.__escape, before: window.__escapeBefore })))})`);
  await marker(page, 2).evaluate((element) => element.blur());
  assert.equal(await topAt(page, 1), "2", "the note pinned last lies on top");
  // Each marker's point is still on the button: sharing a spot moved neither.
  for (const number of [1, 2]) {
    const placed = await pinIsOn(page, number, "lantern-open", "desktop", "button", "Book room");
    assert.ok(placed.on, `note ${number}'s point is on the button: ${JSON.stringify(placed)}`);
  }
  assert.deepEqual(await boardScroll(page), scroll);
  await shot(page, "pin-spot-light");
  await shotDark(page, "pin-spot-dark");

  // By pointer: the count lists both; picking the one underneath opens its card and brings its marker to the top.
  await spot.click();
  // The list is in the page only as a popover: it is open when it is on the top layer.
  const items = page.locator('[data-testid="pin-spot-list"]:popover-open [data-testid="pin-spot-item"]');
  await eventually(page, () => items.count(), (count) => count === 2, "the list holds both notes");
  assert.deepEqual(await items.evaluateAll((elements) => elements.map((element) => [element.getAttribute("data-pin"), element.querySelector(".pin-spot-note").textContent, element.querySelector(".pin-spot-status").textContent])), [["1", "First on the button", "Note 1 · Open"], ["2", "Second on the button", "Note 2 · Open"]]);
  await shot(page, "pin-spot-list-light");
  await shotDark(page, "pin-spot-list-dark");
  await items.first().click();
  await eventually(page, () => card.getByTestId("pin-note").textContent().catch(() => ""), (value) => value === "First on the button", "picking note 1 opens its card");
  assert.equal(await card.count(), 1, "one card is open");
  assert.equal(await eventually(page, () => topAt(page, 1), (value) => value === "1", "the open note's marker is on top"), "1");
  await eventually(page, () => items.count(), (count) => count === 0, "the list closed");
  assert.deepEqual(await boardScroll(page), scroll, "opening the list and picking from it does not scroll the board");
  // The person closes it from its card: it keeps its own shape under the other, and the count still reaches it.
  await card.getByTestId("pin-close").click();
  await eventually(page, () => marker(page, 1).getAttribute("data-status"), (value) => value === "closed", "note 1 is closed");
  assert.equal((await spot.textContent()).trim(), "2", "a closed note is still counted on its spot");

  // By keyboard: the count is a menu button; the arrow keys reach each note and Enter opens it.
  await spot.focus();
  await page.keyboard.press("Enter");
  await eventually(page, () => items.count(), (count) => count === 2, "Enter opens the list");
  assert.equal(await items.first().locator(".pin-spot-status").textContent(), "Note 1 · Closed");
  const active = () => page.evaluate(() => document.activeElement?.getAttribute("data-pin") ?? null);
  for (let step = 0; step < 4 && (await active()) !== "2"; step += 1) await page.keyboard.press("ArrowDown");
  assert.equal(await active(), "2", "the arrow keys reach note 2 in the list");
  await page.keyboard.press("Enter");
  await eventually(page, () => card.getByTestId("pin-note").textContent().catch(() => ""), (value) => value === "Second on the button", "Enter opens note 2");
  // The list fades out over a few frames, and is the layer Escape reaches until it has.
  await eventually(page, () => items.count(), (count) => count === 0, "the list closed");
  await page.keyboard.press("Escape");
  await eventually(page, () => card.count(), (count) => count === 0, "Escape closes the card");
  await becomesFocused(page, marker(page, 2), "and focus is on the note's own marker");
  assert.deepEqual(await boardScroll(page), scroll, "picking with the keyboard does not scroll the board");

  // Escape closes the list first, then leaves pin mode; a note pinned elsewhere joins no spot.
  await pinOn(page, "lantern-open", "desktop", "button", "Hold room", "On another button");
  assert.equal(await cardOfFrame(page, "lantern-open", "desktop").getByTestId("pin-spot").count(), 1, "a note somewhere else is no part of the spot");
  assert.deepEqual(await boardScroll(page), scroll, "a third note does not scroll the board");
  assert.equal((await spot.textContent()).trim(), "2");
  await spot.click();
  await eventually(page, () => items.count(), (count) => count === 2, "the list opens in pin mode");
  await page.keyboard.press("Escape");
  await eventually(page, () => items.count(), (count) => count === 0, "Escape closes the list");
  assert.equal(await pinMode(page).getAttribute("aria-pressed"), "true", "and pin mode stays");
  await page.waitForTimeout(400);
  await page.keyboard.press("Escape");
  await eventually(page, () => pinMode(page).getAttribute("aria-pressed"), (value) => value === "false", "a second Escape leaves pin mode");
  assert.deepEqual(await boardScroll(page), scroll, "nothing about a spot scrolls the board");
  assert.deepEqual(errors, []);
  await context.close();
});

test("undoing the agent's turn opens the note it addressed again and drops its reply, with the prototype back; a note the person closed stays closed", async ({ browser, base, api }) => {
  const { page, errors, context } = await openApp(browser, base);
  await measured(page, 1);
  await showAllRules(page);
  const before = await page.locator('[data-testid="report-json"]').textContent();
  await pinOn(page, "lantern-open", "desktop", "button", "Hold room", "Say how long the hold lasts");
  await pinOn(page, "lantern-open", "desktop", "heading", "Lantern", "A warmer name");
  await page.keyboard.press("Escape");
  api.script([
    toolReply("rename", "patch_spec", RENAME_HOLD),
    toolReply("one", "address_note", { note: 1, reply: "The button now reads Hold for 10 minutes." }),
    toolReply("two", "address_note", { note: 2, reply: "The name is the room's own." }),
    textReply("Both notes are answered."),
    (body) => {
      const said = body.messages.at(-1).content.map((block) => block.text);
      assert.equal(said[0], 'The person undid your changes from their message "Please address my notes": the prototype is back to what it was before that message. Read the files again before you change them. Also, note 1 is open again, and your reply to it was withdrawn.');
      assert.match(said[1], /^Your notes from the person: 1 open note pinned on the canvas\./);
      assert.match(said[1], /\n- note 1: "Say how long the hold lasts" \[spec element "hold", scenario lantern-open, view desktop\]\n {2}on: button "Hold room"\n/);
      assert.equal(said[2], "Thanks");
      return textReply("Understood.");
    },
  ]);
  await enterKey(page);
  await ask(page, "Please address my notes");
  assert.equal(await turnEnded(page), "done");
  await measured(page, 2);
  await page.getByRole("tab", { name: /Checks/ }).click();
  await eventually(page, () => Promise.all([noteRow(page, 1).getAttribute("data-status"), noteRow(page, 2).getAttribute("data-status")]), (value) => value.join() === "addressed,addressed", "the agent addressed both notes");
  await eventually(page, () => noteRow(page, 1).locator(".note-where").textContent(), (value) => /^On button "Hold for 10 minutes" · /.test(value), "note 1 follows its renamed button");
  // The person closes note 2: that is theirs, and undoing the agent's turn will not touch it.
  await noteRow(page, 2).getByTestId("note-close").click();
  await eventually(page, () => noteRow(page, 2).getAttribute("data-status"), (value) => value === "closed", "the person closed note 2");

  // One undo: the prototype is back, and the note the turn addressed is open again, without the reply.
  await page.getByRole("button", { name: "Undo this turn" }).click();
  await page.locator(".chat-reply").last().getByText("Undone").waitFor();
  await measured(page, 3);
  await page.getByRole("tab", { name: /Checks/ }).click();
  await eventually(page, () => noteRow(page, 1).getAttribute("data-status"), (value) => value === "open", "undo opened note 1 again");
  assert.equal(await noteRow(page, 1).getByTestId("note-status").textContent(), "Open");
  assert.equal(await noteRow(page, 1).getByTestId("note-reply").count(), 0, "its reply is dropped from the note");
  assert.equal(await noteRow(page, 1).getByTestId("note-text").textContent(), "Say how long the hold lasts");
  assert.match(await noteRow(page, 1).getByTestId("pin-history").locator("summary").textContent(), /History: 3 entries/);
  await noteRow(page, 1).getByTestId("pin-history").locator("summary").click();
  assert.match(await noteRow(page, 1).getByTestId("pin-history").textContent(), /The agent replied: The button now reads Hold for 10 minutes\..*You undid the agent's turn: the note is open again, without that reply/s);
  await eventually(page, () => noteRow(page, 1).locator(".note-where").textContent(), (value) => /^On button "Hold room" · /.test(value), "and it is back on Hold room");
  assert.equal(await page.getByTestId("notes-summary").textContent(), "1 open · 1 closed");
  assert.equal(await noteRow(page, 2).getAttribute("data-status"), "closed", "the note the person closed stays closed");
  assert.equal(await noteRow(page, 2).getByTestId("note-reply").textContent(), "The agent repliedThe name is the room's own.", "with the reply it was closed on");
  assert.match(await noteRow(page, 2).getByTestId("pin-history").locator("summary").textContent(), /History: 3 entries/);
  assert.equal(await (await liveFrame(page, "lantern-open at desktop")).getByRole("button", { name: "Hold room" }).count(), 1);
  assert.equal(await marker(page, 1).getAttribute("data-status"), "open");
  await showAllRules(page);
  assert.equal(await page.locator('[data-testid="report-json"]').textContent(), before, "core's report is the same bytes as before the turn");
  assert.equal(await page.getByRole("button", { name: "Undo this turn" }).count(), 0, "a turn is undone once");

  // The agent is told with the next message, and gets the note again since it is open again.
  await ask(page, "Thanks");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  // And it is kept.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.deepEqual([await noteRow(page, 1).getAttribute("data-status"), await noteRow(page, 2).getAttribute("data-status")], ["open", "closed"]);
  assert.equal(await noteRow(page, 1).getByTestId("note-reply").count(), 0);
  assert.deepEqual(errors, []);
  await context.close();
});

const variantCard = (page, id) => page.locator(`.variant-card[data-variant="${id}"]`);
const variantFrame = (page, id, scenario, view) => variantCard(page, id).locator(`.frame-card[data-frame-key="${scenario}@${view}"]`);

/** Pins a note on an element of one source's frame in the Variants view, by a click on its artboard, as `pinOn` does on the board. */
async function pinOnVariant(page, id, label, scenario, view, role, name, note) {
  const title = `${label}: ${scenario} at ${view}`;
  const frame = await liveFrame(page, title);
  const target = await frame.getByRole(role, { name, exact: true }).first().evaluate((element) => {
    const box = element.getBoundingClientRect();
    return { x: box.left + window.scrollX + box.width / 2, y: box.top + window.scrollY + box.height / 2 };
  });
  const capture = variantFrame(page, id, scenario, view).getByTestId("pin-capture");
  const box = await capture.boundingBox();
  const scale = box.width / Number(await page.locator(`iframe[title="${title}"]`).first().getAttribute("width"));
  await capture.click({ position: { x: target.x * scale, y: target.y * scale } });
  await page.getByTestId("pin-text").fill(note);
  await page.getByTestId("pin-save").click();
  await page.getByTestId("pin-text").waitFor({ state: "detached" });
}

test("a note pinned on a variant: on the variant's own element, listed with its variant, sent to the agent, kept through a revision, a reload and a dismissal, with no report or standing changed", async ({ browser, base, api }) => {
  const { page, errors } = await openSpec(browser, base);
  const before = await report(page);
  await offerVariants(page, api);
  await page.getByRole("button", { name: "Compare variants" }).click();
  for (const [id, state] of [["current", "pass"], ["a", "pass"], ["b", "pass"], ["c", "fail"]]) await standing(page, id, state);
  const standings = () => page.locator(".variant-card[data-variant]").evaluateAll((cards) => cards.map((card) => [card.dataset.variant, card.dataset.standing, card.querySelector('[data-testid="variant-report"]')?.textContent ?? ""]));
  const stood = await standings();
  const boardAt = await boardScroll(page);

  // Pin mode has its own toggle here, and the shortcut works as on the board.
  const toggle = page.getByTestId("variants-pin-mode");
  assert.equal(await toggle.getAttribute("aria-pressed"), "false");
  await page.keyboard.press("Control+Alt+N");
  await page.getByTestId("variants-pin-hint").waitFor();
  assert.equal(await toggle.getAttribute("aria-pressed"), "true");
  assert.equal(await page.locator('main[aria-label="Variants"]').count(), 1, "pin mode stays on the Variants view");
  await shot(page, "pin-variants-mode-light");
  await shotDark(page, "pin-variants-mode-dark");
  await pinOnVariant(page, "a", "Variant A", "lantern-open", "desktop", "button", "Book room", "Too quiet in this one");
  const onA = variantCard(page, "a").locator('[data-testid="pin"][data-pin="1"]');
  await becomesFocused(page, onA, "focus goes to the new pin, on the variant's frame");
  assert.equal(await page.locator('[data-testid="pin"][data-pin="1"]').count(), 1, "the note is on Variant A alone: not on Current, another variant, or the board");
  // Its point is on the button as Variant A draws it.
  const placed = await (async () => {
    const frame = await liveFrame(page, "Variant A: lantern-open at desktop");
    const box = await frame.getByRole("button", { name: "Book room", exact: true }).first().evaluate((element) => {
      const rect = element.getBoundingClientRect();
      return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
    });
    const viewport = await variantFrame(page, "a", "lantern-open", "desktop").locator(".frame-viewport").boundingBox();
    const scale = viewport.width / 1280;
    const at = await onA.evaluate((element) => {
      const layer = element.closest(".pin-layer").getBoundingClientRect();
      const mark = element.getBoundingClientRect();
      return { x: mark.left - layer.left, y: mark.bottom - layer.top };
    });
    return { on: at.x >= box.x * scale - 1 && at.x <= (box.x + box.width) * scale + 1 && at.y >= box.y * scale - 1 && at.y <= (box.y + box.height) * scale + 1, at, box, scale };
  })();
  assert.ok(placed.on, `the pin's point is on Variant A's button: ${JSON.stringify(placed)}`);
  await onA.click();
  const card = page.locator('[data-testid="pin-card"]:popover-open');
  await card.getByTestId("pin-note").waitFor();
  assert.match(await card.getByTestId("pin-on").textContent(), /^On button "Book room" · Variant A: Booking, room open — desktop \(Lantern open\)$/);
  await shot(page, "pin-variant-light");
  await shotDark(page, "pin-variant-dark");
  await page.keyboard.press("Escape");

  // A note on Current is a note on the prototype: the board shows it too.
  await pinOnVariant(page, "current", "Current", "lantern-open", "desktop", "button", "Hold room", "On the page as it is");
  assert.equal(await variantCard(page, "current").locator('[data-testid="pin"][data-pin="2"]').count(), 1);
  assert.equal(await page.locator('.board [data-testid="pin"][data-pin="2"]').count(), 1, "the board draws the same note");
  assert.equal(await page.locator('.board [data-testid="pin"][data-pin="1"]').count(), 0, "and never the variant's");
  // The combination being picked takes no notes: it is nowhere until it is applied.
  await pickRadio(page, "body", "Variant A").click();
  const combination = page.getByTestId("variant-combination");
  await combination.locator('.frame-card[data-frame-key="lantern-open@desktop"]').waitFor();
  assert.equal(await combination.getByTestId("pin-capture").count(), 0, "no surface to pin on over the combination");
  assert.equal(await combination.getByTestId("pin-from-list").count(), 0);
  assert.ok((await variantCard(page, "a").getByTestId("pin-from-list").count()) > 0, "while every variant's frame offers its list");
  await pickRadio(page, "body", "Current").click();
  await page.keyboard.press("Escape");
  await eventually(page, () => toggle.getAttribute("aria-pressed"), (value) => value === "false", "Escape leaves pin mode");

  // Your notes names the variant; no report, standing or pick changed, and nothing scrolled the board.
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.match(await noteRow(page, 1).locator(".note-where").textContent(), /^On button "Book room" · Variant A · Booking, room open — desktop \(Lantern open\)$/);
  assert.equal(await noteRow(page, 1).getAttribute("data-variant"), "a");
  assert.equal(await noteRow(page, 2).getAttribute("data-variant"), null);
  assert.deepEqual(await report(page), before, "the prototype's report is unchanged");
  assert.deepEqual(await standings(), stood, "and so is every variant's standing and report");
  assert.equal(await pickRadio(page, "body", "Variant C").isDisabled(), true);
  assert.deepEqual(await boardScroll(page), boardAt, "pinning in the Variants view never scrolls the board");
  assert.equal(await page.locator(".checks").getAttribute("data-revision"), "1", "a note starts no revision");

  // The agent reads which variant the note is on, revises that variant, and answers the note.
  const revised = copy(BOOKING_SPEC);
  revised.elements.question.props.label = "For how many hours?";
  api.script([
    (body) => {
      const notes = body.messages.at(-1).content[0].text;
      assert.match(notes, /^Your notes from the person: 2 open notes pinned on the canvas\./);
      assert.match(notes, /\n- note 1: "Too quiet in this one" \[variant "a", spec element "book", scenario lantern-open, view desktop\]\n {2}on: button "Book room"\n/);
      assert.match(notes, /\n- note 2: "On the page as it is" \[spec element "hold", scenario lantern-open, view desktop\]\n/);
      assert.match(notes, /\nA note whose place starts with variant "…" was pinned on that variant in the Variants view, not on the prototype: change that variant with revise_variant/);
      return toolReply("revise", "revise_variant", { id: "a", spec: revised, note: "Asks for how many hours" });
    },
    toolReply("answer", "address_note", { note: 1, reply: "Variant A asks for hours now." }),
    textReply("Variant A is revised."),
  ]);
  await ask(page, "Please look at my note on variant A");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);
  await standing(page, "a", "pass");
  assert.equal((await (await liveFrame(page, "Variant A: lantern-open at desktop")).locator("label").first().textContent()).trim(), "For how many hours?");
  await eventually(page, () => onA.getAttribute("data-status"), (value) => value === "addressed", "the note on the revised variant is addressed");
  assert.equal(await onA.getAttribute("data-lost"), null, "and still on its element, found by its key");
  assert.equal(await noteRow(page, 1).getByTestId("note-reply").textContent(), "The agent repliedVariant A asks for hours now.");
  assert.deepEqual(await report(page), before);

  // Show me, from the canvas: the Variants view comes up on the note's variant, and its card opens.
  await mainView(page, "Canvas").click();
  await page.locator('main[aria-label="Canvas"]').waitFor();
  await noteRow(page, 1).getByTestId("note-show").click();
  await page.locator('main[aria-label="Variants"]').waitFor();
  await eventually(page, () => card.getByTestId("pin-note").textContent().catch(() => ""), (value) => value === "Too quiet in this one", "Show me opens the note's card in the Variants view");
  assert.deepEqual(await boardScroll(page), boardAt, "and the board is not scrolled for it");
  await page.keyboard.press("Escape");

  // A reload keeps it on its variant.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.match(await noteRow(page, 1).locator(".note-where").textContent(), /^On button "Book room" · Variant A · /);
  assert.equal(await noteRow(page, 1).getAttribute("data-status"), "addressed");
  // Dismissing the variant drops no note: it says the variant is gone, and no new variant will take its id.
  await mainView(page, "Variants").click();
  await standing(page, "a", "pass");
  await variantCard(page, "a").getByRole("button", { name: "Dismiss", exact: true }).click();
  await variantCard(page, "a").getByRole("button", { name: "Dismiss Variant A" }).click();
  await variantCard(page, "a").waitFor({ state: "detached" });
  await eventually(page, () => noteRow(page, 1).getAttribute("data-lost"), (value) => value === "", "the note on the dismissed variant says so");
  assert.equal(await noteRow(page, 1).getByTestId("note-lost").textContent(), "Moved or gone: Variant A is no longer among the variants. The note is kept.");
  assert.equal(await noteRow(page, 1).getByTestId("note-show").isDisabled(), true);
  assert.equal(await page.getByTestId("notes-summary").textContent(), "1 open · 1 answered by the agent", "no note was dropped");
  assert.deepEqual(errors, []);
});

/**
 * Whether a marker's point is on an element of the frame under it: the
 * element's box in the frame's own page, mapped onto the artboard by its
 * zoom. Only places are compared, never a size a font decides.
 */
async function markerOnElement(page, pin, title, role, name) {
  const frame = await liveFrame(page, title);
  const box = await frame.getByRole(role, { name, exact: true }).first().evaluate((element) => {
    const rect = element.getBoundingClientRect();
    return { x: rect.left, y: rect.top, width: rect.width, height: rect.height };
  });
  const viewport = await page.locator(`.frame-viewport[data-frame-name="${title}"]`).first().boundingBox();
  const scale = viewport.width / Number(await page.locator(`iframe[title="${title}"]`).first().getAttribute("width"));
  const at = await pin.evaluate((element) => {
    const layer = element.closest(".pin-layer").getBoundingClientRect();
    const mark = element.getBoundingClientRect();
    return { x: mark.left - layer.left, y: mark.bottom - layer.top };
  });
  return { on: at.x >= box.x * scale - 1 && at.x <= (box.x + box.width) * scale + 1 && at.y >= box.y * scale - 1 && at.y <= (box.y + box.height) * scale + 1, at, box, scale };
}

test("a variant's note follows its pick: applying a pick that takes its slot moves the note onto the prototype's element, undo puts it back on the variant, and a note on a slot not taken stays put, each kept across a reload", async ({ browser, base, api }) => {
  const { page, errors } = await openSpec(browser, base);
  const before = await report(page);
  await offerVariants(page, api);
  await page.getByRole("button", { name: "Compare variants" }).click();
  for (const [id, state] of [["current", "pass"], ["a", "pass"], ["b", "pass"]]) await standing(page, id, state);

  // Two notes on Variant A: one on its question, in the body, and one on its action.
  await page.getByTestId("variants-pin-mode").click();
  await page.getByTestId("variants-pin-hint").waitFor();
  await pinOnVariant(page, "a", "Variant A", "lantern-open", "desktop", "combobox", "For how long?", "Offer a whole day too");
  await pinOnVariant(page, "a", "Variant A", "lantern-open", "desktop", "button", "Book room", "Too quiet in this one");
  await page.keyboard.press("Escape");
  await eventually(page, () => page.getByTestId("variants-pin-mode").getAttribute("aria-pressed"), (value) => value === "false", "Escape leaves pin mode");
  const onA = (number) => variantCard(page, "a").locator(`[data-testid="pin"][data-pin="${number}"]`);
  const onBoard = (number) => page.locator(`.board [data-testid="pin"][data-pin="${number}"]`);
  assert.deepEqual([await onA(1).count(), await onA(2).count(), await onBoard(1).count(), await onBoard(2).count()], [1, 1, 0, 0], "both notes are on Variant A alone");
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.deepEqual([await noteRow(page, 1).getAttribute("data-variant"), await noteRow(page, 2).getAttribute("data-variant")], ["a", "a"]);
  assert.deepEqual(await report(page), before, "a note changes no report");

  // The pick takes the body from Variant A, and nothing else.
  await pickRadio(page, "body", "Variant A").check();
  await page.waitForFunction(() => document.querySelector('[data-testid="variant-combination"]')?.getAttribute("data-standing") === "pass", null, { timeout: 90000 });
  await page.getByTestId("apply-pick").click();
  const notice = page.getByTestId("notice");
  await eventually(page, () => notice.textContent().catch(() => ""), (text) => /Pick applied/.test(text), "the pick is confirmed");
  assert.match(await notice.textContent(), /1 note came along from Variant A \(note 1\): it is on the board now, under Your notes\./, "the confirmation says how many notes came along");
  await shot(page, "variant-pins-applied-light");
  await measured(page, 2);
  const picked = await report(page);
  assert.equal(picked.status, "pass", JSON.stringify(picked.findings, null, 1));

  // Note 1 is the prototype's now: no variant in Your notes, and on the board on the element the pick brought.
  const movedState = async () => [await noteRow(page, 1).getAttribute("data-variant"), await noteRow(page, 2).getAttribute("data-variant"), await noteRow(page, 1).getAttribute("data-status"), await noteRow(page, 1).getAttribute("data-lost")];
  assert.deepEqual(await movedState(), [null, "a", "open", null], "note 1 left its variant, and note 2, on the action the pick did not take, stays on Variant A");
  assert.match(await noteRow(page, 1).locator(".note-where").textContent(), /^On combobox "For how long\?" · Booking, room open — desktop \(Lantern open\)$/);
  assert.match(await noteRow(page, 2).locator(".note-where").textContent(), /^On button "Book room" · Variant A · /);
  assert.equal(await page.getByTestId("notes-summary").textContent(), "2 open", "it keeps its state, and none is dropped");
  await noteRow(page, 1).getByTestId("pin-history").locator("summary").click();
  assert.match(await noteRow(page, 1).getByTestId("pin-history").textContent(), /History: 2 entries.*You wrote: Offer a whole day too.*You applied a pick from Variant A: the note came with it, onto the prototype/s);
  assert.match(await noteRow(page, 2).getByTestId("pin-history").textContent(), /History: 1 entry/);
  await shot(page, "variant-pins-your-notes-light");
  await shotDark(page, "variant-pins-your-notes-dark");
  // Current, in the Variants view, is the prototype: it draws note 1 too, and Variant A keeps only note 2.
  assert.deepEqual([await variantCard(page, "current").locator('[data-testid="pin"][data-pin="1"]').count(), await onA(1).count(), await onA(2).count()], [1, 0, 1]);
  await mainView(page, "Canvas").click();
  await page.locator('main[aria-label="Canvas"]').waitFor();
  const boardPlace = () => markerOnElement(page, onBoard(1), "lantern-open at desktop", "combobox", "For how long?");
  await eventually(page, async () => (await onBoard(1).count()) === 1 && (await boardPlace()).on, (on) => on === true, "note 1 is on the board, on the question the pick brought");
  assert.equal(await onBoard(1).getAttribute("data-lost"), null);
  assert.equal(await onBoard(2).count(), 0, "the board never draws the note left on the variant");
  await shot(page, "variant-pins-board-light");
  await shotDark(page, "variant-pins-board-dark");

  // The agent reads note 1 as a note on the prototype's page, and note 2 as on its variant.
  api.script([
    (body) => {
      const notes = lastMessage(body);
      assert.match(notes, /^The person applied a pick to page "booking": .*\. Their note 1 on what was picked is on the prototype's page now, not on a variant\.\n/);
      assert.match(notes, /\n- note 1: "Offer a whole day too" \[spec element "question\/[a-z]+", scenario lantern-open, view desktop\]\n/);
      assert.match(notes, /\n- note 2: "Too quiet in this one" \[variant "a", spec element "book", scenario lantern-open, view desktop\]\n/);
      return textReply("Noted.");
    },
  ]);
  await ask(page, "What do my notes say?");
  assert.equal(await turnEnded(page), "done");
  assert.equal(api.left(), 0);

  // A reload keeps the moved note on the prototype.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.deepEqual(await movedState(), [null, "a", "open", null], "after a reload note 1 is still the prototype's");
  await eventually(page, async () => (await onBoard(1).count()) === 1 && (await boardPlace()).on, (on) => on === true, "and still on its element on the board");
  assert.deepEqual(await report(page), picked, "the report is the pick's, with or without the note");

  // Undo puts the page back, and the note back on its variant, where it was.
  await mainView(page, "Variants").click();
  await standing(page, "a", "pass");
  await page.getByTestId("undo-pick").click();
  await eventually(page, () => notice.textContent().catch(() => ""), (text) => /Pick undone/.test(text), "the undo is confirmed");
  assert.match(await notice.textContent(), /1 note is back on Variant A, where it was \(note 1\)\./);
  await shot(page, "variant-pins-undone-light");
  await measured(page, 2);
  assert.deepEqual(await report(page), before, "the report is as it was before the pick, byte for byte");
  await eventually(page, movedState, (value) => JSON.stringify(value) === JSON.stringify(["a", "a", "open", null]), "note 1 is back on Variant A");
  assert.match(await noteRow(page, 1).locator(".note-where").textContent(), /^On combobox "For how long\?" · Variant A · /);
  assert.match(await noteRow(page, 1).getByTestId("pin-history").textContent(), /History: 3 entries.*You undid that pick: the note is back on Variant A, where it was/s);
  assert.equal(await onBoard(1).count(), 0, "and off the board");
  await standing(page, "a", "pass");
  const variantPlace = () => markerOnElement(page, onA(1), "Variant A: lantern-open at desktop", "combobox", "For how long?");
  await eventually(page, async () => (await onA(1).count()) === 1 && (await variantPlace()).on, (on) => on === true, "on the variant's own question again");
  assert.equal(await onA(2).count(), 1);

  // A reload keeps that too.
  await page.reload();
  await measured(page, 1);
  await page.getByRole("tab", { name: /Checks/ }).click();
  assert.deepEqual(await movedState(), ["a", "a", "open", null], "after a reload note 1 is still on Variant A");
  assert.equal(await page.getByTestId("notes-summary").textContent(), "2 open");
  await mainView(page, "Variants").click();
  await standing(page, "a", "pass");
  await eventually(page, async () => (await onA(1).count()) === 1 && (await variantPlace()).on, (on) => on === true, "and on its element there");
  assert.equal(await onBoard(1).count(), 0);
  assert.deepEqual(await report(page), before);
  assert.deepEqual(errors, []);
});

// ---- narrow widths: the views and dialogs beyond the canvas --------------------

const TABLET = { width: 768, height: 1024 };
const PHONE = { width: 390, height: 844 };

/**
 * The page as it is at tablet width and then at phone width, each in light and
 * dark when screenshots are being saved. It leaves the window at phone width.
 */
async function shotNarrow(page, name, drawn = async () => {}) {
  for (const [label, viewport] of [["tablet", TABLET], ["phone", PHONE]]) {
    await page.setViewportSize(viewport);
    // The wizard stands in place of the shell, so only a shell on the page is waited for.
    if ((await page.locator(".shell").count()) > 0) await page.locator(`.shell[data-width="${label}"]`).waitFor();
    await page.evaluate(() => new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(resolve))));
    await drawn();
    await shot(page, `narrow-${name}-${label}-light`);
    await shotDark(page, `narrow-${name}-${label}-dark`);
  }
}

/**
 * Fails when the page, or the pane `scope` scrolls in, scrolls sideways, or
 * when a control in `scope` that is shown is under 24 by 24 CSS px, is cut off
 * by a box that hides what leaves it, or reaches past the window with nothing
 * to scroll it back. A control in a small box that scrolls sideways by itself,
 * such as a row of frames, is reachable there. A radio or a checkbox is judged
 * by its label and a field's input by the field's box, which take the press.
 * The sizes are read from the page, so they hold whatever font draws the text.
 */
async function narrowIsUsable(page, scope, where) {
  await noSidewaysScroll(page, where);
  const problems = await scope.evaluate((root) => {
    const shown = (element) => {
      const box = element.getBoundingClientRect();
      return box.width > 0 && box.height > 0 && window.getComputedStyle(element).visibility !== "hidden" && element.closest("[inert], [aria-hidden='true'], [hidden]") === null;
    };
    const name = (element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim().replace(/\s+/g, " ").slice(0, 60) || element.tagName.toLowerCase();
    const found = [];
    // A pane as wide as the window that scrolls down must not also scroll sideways: its text would be cut off.
    for (let pane = root; pane && pane !== document.documentElement; pane = pane.parentElement) {
      const style = window.getComputedStyle(pane);
      if ((style.overflowY === "auto" || style.overflowY === "scroll") && pane.clientWidth >= window.innerWidth * 0.8 && pane.scrollWidth > pane.clientWidth + 1) found.push({ problem: "its pane scrolls sideways", name: String(pane.className), width: pane.clientWidth, content: pane.scrollWidth });
    }
    for (const control of root.querySelectorAll('button, select, textarea, summary, input:not([type="hidden"]), [role="tab"], [role="radio"], [role="checkbox"], [role="spinbutton"]')) {
      const target = control.matches('input[type="radio"], input[type="checkbox"]') ? (control.closest("label") ?? control) : control.matches("input, textarea") ? (control.parentElement ?? control) : control;
      if (!shown(target)) continue;
      const box = target.getBoundingClientRect();
      const at = { name: name(target), x: Math.round(box.x), y: Math.round(box.y), width: Math.round(box.width * 10) / 10, height: Math.round(box.height * 10) / 10 };
      if (box.width < 24 || box.height < 24) found.push({ problem: "under 24 by 24", ...at });
      let scrolls = false;
      for (let parent = target.parentElement; parent && parent !== document.documentElement; parent = parent.parentElement) {
        const style = window.getComputedStyle(parent);
        const around = parent.getBoundingClientRect();
        if ((style.overflowX === "auto" || style.overflowX === "scroll") && parent.scrollWidth > parent.clientWidth) scrolls = true;
        else if ((style.overflowX === "hidden" || style.overflowX === "clip") && !scrolls && (box.left < around.left - 0.5 || box.right > around.right + 0.5)) {
          found.push({ problem: `cut off by .${parent.className}`, ...at });
          break;
        }
      }
      if (!scrolls && (box.left < -0.5 || box.right > window.innerWidth + 0.5)) found.push({ problem: "past the window", ...at });
    }
    return found;
  });
  assert.deepEqual(problems, [], `${where}: every control is whole, in reach and at least 24 by 24 CSS px`);
}

/** Scrolls a control into view and fails unless all of it is inside the window, where a press reaches it. */
async function reachable(page, control, where) {
  await control.scrollIntoViewIfNeeded();
  const box = await control.boundingBox();
  const size = page.viewportSize();
  assert.ok(box && box.x >= 0 && box.y >= 0 && box.x + box.width <= size.width + 0.5 && box.y + box.height <= size.height + 0.5, `${where} is inside the window: ${JSON.stringify(box)}`);
  // Nothing lies over its middle: the press would land on it.
  const hit = await control.evaluate((element) => {
    const at = element.getBoundingClientRect();
    const top = document.elementFromPoint(at.x + at.width / 2, at.y + at.height / 2);
    return top !== null && (element.contains(top) || top.contains(element));
  });
  assert.equal(hit, true, `${where} is not covered`);
}

test("the Variants view at phone width: nothing scrolls sideways, every control is whole, and a slot is picked and the pick applied", async ({ browser, base, api }) => {
  const { page, errors } = await openSpec(browser, base);
  await offerVariants(page, api);
  await mainView(page, "Variants").click();
  for (const id of ["current", "a", "b"]) await standing(page, id, "pass");
  await standing(page, "c", "fail");
  await shotNarrow(page, "variants");
  const variants = page.getByTestId("variants");
  await headerIsLaidOut(page, "the Variants view on a phone");
  await narrowIsUsable(page, variants, "the Variants view on a phone");
  // The pick: a slot from a variant, then Apply, both inside the window.
  const radio = pickRadio(page, "body", "Variant A");
  await radio.scrollIntoViewIfNeeded();
  await shot(page, "narrow-variants-picks-phone-light");
  await shotDark(page, "narrow-variants-picks-phone-dark");
  await radio.check();
  await page.waitForFunction(() => document.querySelector('[data-testid="variant-combination"]')?.getAttribute("data-standing") === "pass", null, { timeout: 90000 });
  await narrowIsUsable(page, variants, "the Variants view on a phone, with a pick");
  const apply = page.getByTestId("apply-pick");
  await reachable(page, apply, "Apply");
  await shot(page, "narrow-variants-apply-phone-light");
  await apply.click();
  await measured(page, 2);
  assert.equal((await report(page)).status, "pass");
  assert.deepEqual(errors, []);
});

test("the Proposals view and a review page at phone width: nothing scrolls sideways, every control is whole, a person's own proposal asks the agent for changes in its own words, and Accept is in reach", async ({ browser, base, api }) => {
  const { page, errors } = await openApp(browser, base);
  await measured(page, 1);
  await importNook(page, [
    { id: "booking-spec", name: "Booking", change: MORE_PRIMARIES(1) },
    { id: "two-questions", name: "Two questions", change: SECOND_QUESTION },
  ]);
  // One proposal by the agent, and one by the person, from a rule's card.
  await draftByAgent(page, api, toastDraft());
  await mainView(page, "Project").click();
  await ruleCard(page, "one-primary-per-page").getByRole("button", { name: /^Remove this rule…/ }).click();
  const dialog = page.getByRole("dialog", { name: "Remove this rule" });
  await dialog.getByTestId("rule-examples").waitFor({ timeout: 60000 });
  await dialog.getByRole("textbox", { name: "Why" }).fill("Booking early is a second primary action, and we want both.");
  await shotNarrow(page, "rule-remove");
  await narrowIsUsable(page, dialog, "the remove dialog on a phone");
  const open = dialog.getByRole("button", { name: "Open the proposal" });
  await reachable(page, open, "Open the proposal");
  await open.click();
  const own = page.locator('.review[data-proposal="remove-one-primary-per-page"]');
  await own.waitFor();
  // A removal carries no examples, so there is nothing to judge: the page settles once the project is measured.
  await page.waitForSelector('[data-testid="review-accept-note"][data-measured]', { timeout: 60000 });
  await own.getByTestId("review-impact").locator('[data-prototype="two-questions"]').waitFor({ timeout: 60000 });
  await shotNarrow(page, "review-own");
  await headerIsLaidOut(page, "a review page on a phone");
  await narrowIsUsable(page, own, "a person's own proposal on a phone");
  // The details open on a phone too, with every control whole.
  await openDetails(page);
  await narrowIsUsable(page, own, "a person's own proposal on a phone, with its details open");
  await page.getByRole("button", { name: "Details for engineers" }).click();
  // The top's button goes to the decision, and every action is in reach there.
  await reachable(page, page.getByRole("button", { name: "Go to the decision" }), "Go to the decision");
  const actions = page.getByTestId("review-actions");
  await reachable(page, actions.getByRole("button", { name: "Accept", exact: true }), "Accept");
  await reachable(page, actions.getByRole("button", { name: "Decline", exact: true }), "Decline");
  // The same words on every proposal; the message tells the agent whose it is (asserted below).
  const revise = actions.getByRole("button", { name: "Ask the agent for changes" });
  await reachable(page, revise, "Ask the agent for changes");
  await revise.click();
  await narrowIsUsable(page, own, "the note form on a phone");
  await shot(page, "narrow-review-own-note-phone-light");
  const note = "Keep the rule on the rooms page.";
  api.script([textReply("I will look at it.")]);
  await actions.getByLabel("What should the agent change?").fill(note);
  const send = actions.getByRole("button", { name: "Send to the agent" });
  await reachable(page, send, "Send to the agent");
  await send.click();
  assert.equal(await turnEnded(page), "done");
  assert.match(lastMessage(api.requests.at(-1).body), new RegExp(`^I started proposal "remove-one-primary-per-page" \\(.*\\) myself, and I am asking you to revise it from its review page\\. Revise it with revise_proposal, keeping its id\\. My note:\\n\\n${note}$`));
  // The list: both cards, the filters, and each card's way in. The chat took the screen for the turn; the view's button brings the list back.
  await mainView(page, "Proposals").click();
  const cards = page.locator(".proposal-cards > li");
  assert.equal(await cards.count(), 2);
  await shotNarrow(page, "proposals");
  await headerIsLaidOut(page, "the Proposals view on a phone");
  await narrowIsUsable(page, page.getByRole("main"), "the Proposals view on a phone");
  // The Project view's short history reads as these cards do, and fits a phone: each proposal's standing in words and its change in a plain sentence.
  await mainView(page, "Project").click();
  const projectHistory = page.getByTestId("project-history");
  await projectHistory.scrollIntoViewIfNeeded();
  assert.deepEqual(await projectHistory.locator(".history-line > li").evaluateAll((items) => items.map((item) => [item.dataset.proposal, item.querySelector('[data-testid="history-standing"]').textContent, item.querySelector('[data-testid="history-plain"]').textContent])), [
    ["remove-one-primary-per-page", "Waiting for you", "Stop checking: Each page holds at most 1 primary action."],
    ["booking-toast", "Waiting for you", "Add Toast to the parts screens can use. And 1 more change."],
  ]);
  await narrowIsUsable(page, projectHistory, "the Project view's proposals on a phone");
  await shot(page, "narrow-project-history-phone-light");
  await shotDark(page, "narrow-project-history-phone-dark");
  await mainView(page, "Proposals").click();
  const ownTitle = page.locator('.proposal-cards [data-proposal="remove-one-primary-per-page"]').getByRole("button", { name: /^Remove the rule/ });
  await reachable(page, ownTitle, "a card's title");
  await ownTitle.click();
  await own.waitFor();
  assert.match(await page.getByTestId("review-history").textContent(), new RegExp(`Drafted by you.*Revision asked by you.*${note}`, "s"));
  await page.getByRole("button", { name: "← All proposals" }).scrollIntoViewIfNeeded();
  await page.getByRole("button", { name: "← All proposals" }).click();
  await page.locator('.proposal-cards [data-proposal="booking-toast"]').getByRole("button", { name: /^A toast that confirms/ }).click();
  // The agent's proposal: sent back, as before.
  const agents = page.locator('.review[data-proposal="booking-toast"]');
  await agents.waitFor();
  await judged(page);
  await shotNarrow(page, "review-agent");
  await narrowIsUsable(page, agents, "the agent's proposal on a phone");
  await reachable(page, actions.getByRole("button", { name: "Accept", exact: true }), "Accept");
  await reachable(page, actions.getByRole("button", { name: "Ask the agent for changes" }), "Ask the agent for changes");
  await shot(page, "narrow-review-agent-decide-phone-light");
  // The details, opened, to the end of the page: the history is the last thing in them, and every control there is whole.
  await openDetails(page);
  await narrowIsUsable(page, agents, "the agent's proposal on a phone, with its details open");
  await agents.getByTestId("review-history").scrollIntoViewIfNeeded();
  await shot(page, "narrow-review-agent-end-phone-light");
  await reachable(page, actions.getByRole("button", { name: "Accept", exact: true }), "Accept, back from the end of the page");
  assert.deepEqual(errors, []);
});

test("the New project wizard at phone width: every step fits the screen with its way on in reach, and the project is created", async ({ browser, base }) => {
  const { page, errors, context } = await openApp(browser, base, { viewport: PHONE });
  await measured(page, 1);
  await page.getByRole("button", { name: "More actions" }).click();
  await page.getByRole("menuitem", { name: "New project" }).click();
  const wizard = page.getByTestId("project-wizard");
  const next = page.getByRole("button", { name: "Next" });
  const step = async (name, drawn) => {
    await shotNarrow(page, `wizard-${name}`, drawn);
    await narrowIsUsable(page, wizard, `the wizard's ${name} step on a phone`);
  };
  await page.getByLabel("Product name").fill("Ledger");
  await step("name");
  await reachable(page, next, "Next, on the name step");
  await next.click();
  await page.getByRole("radio", { name: /^Todae/ }).check();
  await page.getByTestId("library-facts").waitFor();
  await step("library");
  await reachable(page, next, "Next, on the library step");
  await next.click();
  await page.locator(".role-grid").waitFor();
  await step("roles", () => rolePreviewsDrawn(page));
  await reachable(page, page.getByTestId("accept-all"), "Accept all");
  await page.getByTestId("accept-all").click();
  await reachable(page, next, "Next, on the roles step");
  await next.click();
  await page.getByTestId("excluded-props").waitFor();
  await step("style-props");
  await reachable(page, page.getByTestId("exclusion-accept"), "the exclusion's accept");
  await page.getByTestId("exclusion-accept").click();
  await next.click();
  await page.getByLabel("Task 1", { exact: true }).fill("Pay an invoice");
  await page.getByLabel("Most steps").fill("2");
  await page.getByLabel("Rank 1, the primary action").fill("Pay now");
  await step("inputs");
  const review = page.getByRole("button", { name: "Review" });
  await reachable(page, review, "Review");
  await review.click();
  await page.getByTestId("review-summary").waitFor();
  await step("review");
  await createFromReview(page);
  assert.match((await page.getByTestId("notice").textContent()) ?? "", /Ledger was created/);
  await noSidewaysScroll(page, "the new project's board on a phone");
  assert.deepEqual(errors, []);
  await context.close();
});

// ---- runner ----------------------------------------------------------------

// The app is served with its production headers, its Content-Security-Policy included.
const server = await preview({ root, configFile: join(root, "vite.config.ts"), logLevel: "silent", preview: { port: 0, host: "127.0.0.1", headers: APP_HEADERS } });
const address = server.httpServer.address();
const base = `http://127.0.0.1:${address.port}/`;
// The fake Anthropic API answers at api.anthropic.com: Chromium resolves that host to it, with no proxy, so the
// built app talks to the API's real address and no request can reach the real API.
const api = await fakeAnthropic();
const browser = await chromium.launch({ ...executable, args: [`--host-resolver-rules=MAP api.anthropic.com:443 127.0.0.1:${api.port}`, "--no-proxy-server"] });
console.log(`e2e: Chromium ${browser.version()}${executable.executablePath ? ` from ${executable.executablePath}` : ", installed by Playwright"}`);
let failed = 0;
const selected = tests.filter((entry) => only.length === 0 || only.some((word) => entry.name.includes(word)));
for (const item of selected) {
  const started = Date.now();
  try {
    await item.fn({ browser, base, api });
    console.log(`ok   ${item.name} (${Date.now() - started} ms)`);
  } catch (error) {
    failed += 1;
    console.log(`FAIL ${item.name} (${Date.now() - started} ms)\n     ${error instanceof Error ? (error.stack ?? error.message).split("\n").slice(0, 30).join("\n     ") : String(error)}`);
  } finally {
    // Every context a test opened closes with it, failed or not. One left open keeps its app, its worker and its live
    // frames in memory and running for the rest of the suite: on CI's runner, a few dozen of them starve later tests'
    // frames past their settle time and run the machine out of memory.
    await Promise.all(browser.contexts().map((context) => context.close().catch(() => undefined)));
  }
}
await browser.close();
await api.close();
await new Promise((resolve) => server.httpServer.close(resolve));
console.log(failed === 0 ? `e2e: ${selected.length} tests passed` : `e2e: ${failed} of ${selected.length} failed`);
process.exit(failed === 0 ? 0 : 1);
