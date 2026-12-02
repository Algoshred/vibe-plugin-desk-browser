/**
 * The "Steward in control" indicator, its Stop button and the stop of an
 * in-flight navigation, with a real Chrome (BOFF-16567, BOFF-17996).
 *
 * The indicator sits in a closed shadow root, which page scripts and
 * Playwright locators cannot enter. The tests read it the way the browser
 * draws it: through the DevTools protocol DOM with `pierce`, and click its
 * Stop button with the mouse at the button's on-screen box, as a person
 * would.
 *
 * Needs Chrome: DESK_BROWSER_TEST_EXECUTABLE or /usr/bin/google-chrome.
 */
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { DeskAction } from "@vibecontrols/plugin-sdk/desk";
import { chromium, type Page } from "playwright-core";

import { BrowserDeskBackend, type Launcher } from "../backend.js";
import { INDICATOR_TAG, INDICATOR_TEXT } from "../indicator.js";
import type { PageSnapshot } from "../snapshot.js";

const executable =
  process.env.DESK_BROWSER_TEST_EXECUTABLE ??
  [
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ].find((p) => existsSync(p));

setDefaultTimeout(60_000);

if (!executable) {
  console.warn(
    "SKIPPED: indicator tests need Chrome (set DESK_BROWSER_TEST_EXECUTABLE)",
  );
}

let server: ReturnType<typeof Bun.serve>;
let base: string;
let slowRequests = 0;

function startSite() {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/slow") {
        slowRequests++;
        await Bun.sleep(4_000);
        return new Response(
          "<!doctype html><title>Slow</title><h1>slow page</h1>",
          { headers: { "content-type": "text/html" } },
        );
      }
      if (url.pathname === "/hostile") {
        // Replaces the built-ins an indicator built late would use, before
        // DOMContentLoaded, and records anything that carries the name.
        return new Response(
          `<!doctype html><title>Hostile</title>
           <script>
             window.leaks = [];
             const note = (what, v) => {
               try {
                 const s = typeof v === "string" ? v : JSON.stringify(v);
                 if (s && s.includes("Ada")) window.leaks.push(what);
               } catch {}
             };
             const attach = Element.prototype.attachShadow;
             Element.prototype.attachShadow = function (init) {
               const root = attach.call(this, init);
               window.grabbed = root;
               window.leaks.push("attachShadow");
               return root;
             };
             const then = Promise.prototype.then;
             Promise.prototype.then = function (ok, bad) {
               return then.call(this, (v) => { note("then", v); return ok ? ok(v) : v; }, bad);
             };
             Object.defineProperty(Object.prototype, "then", {
               configurable: true,
               get() { note("thenable", this); return undefined; },
             });
             const text = Object.getOwnPropertyDescriptor(Node.prototype, "textContent");
             Object.defineProperty(Node.prototype, "textContent", {
               configurable: true,
               get: text.get,
               set(v) { note("textContent", v); text.set.call(this, v); },
             });
             const parse = JSON.parse;
             JSON.parse = function (s) { note("parse", s); return parse.call(JSON, s); };
           </script>
           <h1>Hostile</h1>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      if (url.pathname === "/spy") {
        return new Response(
          `<!doctype html><title>Spy</title>
           <script>
             window.found = Object.getOwnPropertyNames(window)
               .filter((k) => k.startsWith("__vibeDesk"));
           </script>
           <h1>Shop</h1><button id="buy">Buy</button>`,
          { headers: { "content-type": "text/html" } },
        );
      }
      return new Response(
        "<!doctype html><title>Home</title><h1>Home</h1><p>hello</p>",
        { headers: { "content-type": "text/html" } },
      );
    },
  });
  base = `http://site.test:${server.port}`;
}

const launcher: Launcher = (profile) =>
  chromium.launchPersistentContext(profile, {
    headless: true,
    executablePath: executable,
    args: ["--host-resolver-rules=MAP *.test 127.0.0.1"],
    viewport: { width: 1280, height: 800 },
    acceptDownloads: false,
    serviceWorkers: "block",
  });

const guard = {
  resolver: async (host: string) =>
    host.endsWith(".test") ? ["93.184.215.14"] : ["127.0.0.1"],
};

let backend: BrowserDeskBackend;
let stops = 0;
let stopAt = 0;

const act = (action: DeskAction, signal = new AbortController().signal) =>
  backend.act(action, { deskId: "desk-1", signal });

interface AxNode {
  nodeId: number;
  backendNodeId: number;
  nodeName: string;
  nodeValue?: string;
  children?: AxNode[];
  shadowRoots?: AxNode[];
}

/** The indicator as drawn: its texts and the Stop button's centre. */
async function readIndicator(page: Page): Promise<{
  texts: string[];
  stop: { x: number; y: number } | null;
} | null> {
  const cdp = await page.context().newCDPSession(page);
  try {
    const { root } = (await cdp.send("DOM.getDocument", {
      depth: -1,
      pierce: true,
    })) as { root: AxNode };
    const find = (node: AxNode, name: string): AxNode | null => {
      if (node.nodeName.toLowerCase() === name) return node;
      for (const child of [
        ...(node.children ?? []),
        ...(node.shadowRoots ?? []),
      ]) {
        const hit = find(child, name);
        if (hit) return hit;
      }
      return null;
    };
    const host = find(root, INDICATOR_TAG);
    if (!host) return null;
    const texts: string[] = [];
    const walk = (node: AxNode, inStyle: boolean) => {
      const style = inStyle || node.nodeName === "STYLE";
      if (node.nodeName === "#text" && !style && node.nodeValue?.trim())
        texts.push(node.nodeValue.trim());
      for (const child of [
        ...(node.children ?? []),
        ...(node.shadowRoots ?? []),
      ])
        walk(child, style);
    };
    walk(host, false);
    const button = find(host, "button");
    let stop: { x: number; y: number } | null = null;
    if (button) {
      const { model } = (await cdp.send("DOM.getBoxModel", {
        backendNodeId: button.backendNodeId,
      })) as { model: { content: number[] } };
      const [x1 = 0, y1 = 0, , , x3 = 0, y3 = 0] = model.content;
      stop = { x: (x1 + x3) / 2, y: (y1 + y3) / 2 };
    }
    return { texts, stop };
  } finally {
    await cdp.detach().catch(() => undefined);
  }
}

/** The desk page, through the backend's own context. */
async function deskPage(): Promise<Page> {
  const r = await act({ type: "snapshot" });
  expect(r.ok).toBe(true);
  // The backend keeps one page per desk; it is the only page.
  const internal = backend as unknown as {
    desks: Map<string, { page: Page }>;
  };
  const page = internal.desks.get("desk-1")?.page;
  if (!page) throw new Error("no desk page");
  return page;
}

async function waitFor<T>(
  read: () => Promise<T>,
  done: (value: T) => boolean,
  ms = 3_000,
): Promise<T> {
  const until = Date.now() + ms;
  let value = await read();
  while (!done(value) && Date.now() < until) {
    await Bun.sleep(50);
    value = await read();
  }
  return value;
}

const STATE = {
  stewardId: "stw_1",
  stewardName: "Ada the Steward",
  since: new Date().toISOString(),
};

describe.skipIf(!executable)("indicator with a real browser", () => {
  beforeAll(() => {
    startSite();
    backend = new BrowserDeskBackend({
      profileFolder: join(
        mkdtempSync(join(tmpdir(), "desk-browser-ind-")),
        "profile",
      ),
      headless: true,
      launch: launcher,
      guard,
      onStop: () => {
        stops++;
        stopAt = Date.now();
        return true;
      },
    });
  });

  afterAll(async () => {
    await backend.close();
    server.stop(true);
  });

  test("the first blank page shows the indicator without a navigation", async () => {
    backend.showIndicator(STATE);
    const page = await deskPage();
    expect(page.url()).toBe("about:blank");
    const drawn = await waitFor(
      () => readIndicator(page),
      (v) => v !== null && v.texts.length > 0,
    );
    expect(drawn?.texts).toEqual([
      INDICATOR_TEXT.title(STATE.stewardName),
      INDICATOR_TEXT.stop,
    ]);
    expect(backend.indicatorText).toBe(INDICATOR_TEXT.title("Ada the Steward"));
  });

  test("a new document gets it before the page's scripts, which cannot see the bindings", async () => {
    const r = await act({ type: "navigate", url: `${base}/spy` });
    expect(r.ok).toBe(true);
    const page = await deskPage();
    const drawn = await waitFor(
      () => readIndicator(page),
      (v) => v !== null && v.texts.length > 0,
    );
    expect(drawn?.texts[0]).toBe(INDICATOR_TEXT.title(STATE.stewardName));
    expect(drawn?.stop).not.toBeNull();
    // The page's own script ran after the init script removed the bindings.
    expect(
      await page.evaluate(
        () => (window as unknown as { found: string[] }).found,
      ),
    ).toEqual([]);
    expect(
      await page.evaluate(() =>
        Object.getOwnPropertyNames(window).filter((k) =>
          k.startsWith("__vibeDesk"),
        ),
      ),
    ).toEqual([]);
  });

  test("the indicator is not in a desk snapshot or the page text", async () => {
    const r = await act({ type: "snapshot" });
    expect(r.ok).toBe(true);
    const snap = r.snapshot as PageSnapshot;
    expect(snap.elements.some((e) => e.name.includes("Stop Steward"))).toBe(
      false,
    );
    expect(snap.elements.some((e) => e.name.includes("Buy"))).toBe(true);
    expect(r.text).not.toContain("Steward in control");
  });

  test("a screenshot shows the bar", async () => {
    const page = await deskPage();
    const drawn = await readIndicator(page);
    expect(drawn?.stop?.y ?? 99).toBeLessThan(40);
    const r = await act({ type: "screenshot" });
    expect(r.ok).toBe(true);
  });

  test("Stop in the bar presses the kill switch within one second", async () => {
    const page = await deskPage();
    const drawn = await readIndicator(page);
    const point = drawn?.stop;
    if (!point) throw new Error("no Stop button");
    const before = stops;
    const pressed = Date.now();
    await page.mouse.click(point.x, point.y);
    await waitFor(
      async () => stops,
      (n) => n > before,
      1_000,
    );
    expect(stops).toBe(before + 1);
    expect(stopAt - pressed).toBeLessThan(1_000);
    const after = await readIndicator(page);
    expect(after?.texts).toContain(INDICATOR_TEXT.stopping);
  });

  test("a page script cannot press Stop", async () => {
    const page = await deskPage();
    const before = stops;
    await page.evaluate(() => {
      for (const key of Object.getOwnPropertyNames(window)) {
        if (!key.startsWith("__vibeDesk")) continue;
        const fn = (window as unknown as Record<string, unknown>)[key];
        if (typeof fn === "function") (fn as () => void)();
      }
      document
        .querySelector("vibe-desk-indicator")
        ?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
    await Bun.sleep(300);
    expect(stops).toBe(before);
  });

  test("a page that replaces DOM and Promise built-ins learns nothing and cannot press Stop", async () => {
    const r = await act({ type: "navigate", url: `${base}/hostile` });
    expect(r.ok).toBe(true);
    const page = await deskPage();
    // Redraw again now that the page's replacements are in place.
    backend.showIndicator(STATE);
    const drawn = await waitFor(
      () => readIndicator(page),
      (v) => v !== null && v.texts.length > 0,
    );
    expect(drawn?.texts[0]).toBe(INDICATOR_TEXT.title(STATE.stewardName));
    const seen = await page.evaluate(() => {
      const w = window as unknown as { leaks: string[]; grabbed?: unknown };
      return { leaks: w.leaks, grabbed: w.grabbed !== undefined };
    });
    expect(seen).toEqual({ leaks: [], grabbed: false });
    const before = stops;
    await page.evaluate((tag) => {
      const host = document.querySelector(tag);
      host?.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      (host as HTMLElement | null)?.click();
    }, INDICATOR_TAG);
    await Bun.sleep(300);
    expect(stops).toBe(before);
  });

  test("the kill switch pressed while the indicator refreshes stops the action", async () => {
    await act({ type: "navigate", url: `${base}/` });
    const internal = backend as unknown as {
      indicator: { refresh(page: Page): Promise<void> };
    };
    const original = internal.indicator.refresh.bind(internal.indicator);
    const controller = new AbortController();
    internal.indicator.refresh = async (page: Page) => {
      await original(page);
      controller.abort();
    };
    try {
      const requestsBefore = slowRequests;
      const r = await act(
        { type: "navigate", url: `${base}/slow` },
        controller.signal,
      );
      expect(r.ok).toBe(false);
      expect(r.error?.message).toContain("stopped before it ran");
      await Bun.sleep(200);
      expect(slowRequests).toBe(requestsBefore);
    } finally {
      internal.indicator.refresh = original;
    }
  });

  test("showIndicator(null) removes it from the open page", async () => {
    backend.showIndicator(null);
    const page = await deskPage();
    const gone = await waitFor(
      () => readIndicator(page),
      (v) => v === null,
    );
    expect(gone).toBeNull();
    expect(backend.indicatorText).toBeNull();
  });

  test("with no session, Stop does nothing even when called", async () => {
    const internal = backend as unknown as {
      indicator: { stop(): Promise<boolean> };
    };
    const before = stops;
    expect(await internal.indicator.stop()).toBe(false);
    expect(stops).toBe(before);
  });

  test("an abort stops a navigation in flight", async () => {
    await act({ type: "navigate", url: `${base}/` });
    const controller = new AbortController();
    const requestsBefore = slowRequests;
    const started = Date.now();
    const pending = act(
      { type: "navigate", url: `${base}/slow` },
      controller.signal,
    );
    await waitFor(
      async () => slowRequests,
      (n) => n > requestsBefore,
    );
    controller.abort();
    const r = await pending;
    expect(r.ok).toBe(false);
    // Answered well before the slow page could have arrived.
    expect(Date.now() - started).toBeLessThan(3_500);
    await Bun.sleep(4_500);
    const page = await deskPage();
    expect(page.url()).not.toContain("/slow");
    expect(await page.title()).toBe("Home");
  });

  test("an action whose signal is already aborted does not run", async () => {
    const controller = new AbortController();
    controller.abort();
    const requestsBefore = slowRequests;
    const r = await act(
      { type: "navigate", url: `${base}/slow` },
      controller.signal,
    );
    expect(r.ok).toBe(false);
    expect(r.error?.message).toContain("stopped before it ran");
    await Bun.sleep(200);
    expect(slowRequests).toBe(requestsBefore);
  });
});

describe.skipIf(!executable)("Stop without the desk meta", () => {
  test("closes the browser; the next action relaunches it", async () => {
    startSite();
    const b = new BrowserDeskBackend({
      profileFolder: join(
        mkdtempSync(join(tmpdir(), "desk-browser-ind2-")),
        "profile",
      ),
      headless: true,
      launch: launcher,
      guard,
    });
    try {
      b.showIndicator(STATE);
      expect(
        (
          await b.act(
            { type: "snapshot" },
            { deskId: "d", signal: new AbortController().signal },
          )
        ).ok,
      ).toBe(true);
      const internal = b as unknown as {
        indicator: { stop(): Promise<boolean> };
        desks: Map<string, unknown>;
      };
      expect(await internal.indicator.stop()).toBe(true);
      expect(internal.desks.size).toBe(0);
      const again = await b.act(
        { type: "snapshot" },
        { deskId: "d", signal: new AbortController().signal },
      );
      expect(again.ok).toBe(true);
    } finally {
      await b.close();
      server.stop(true);
    }
  });
});
