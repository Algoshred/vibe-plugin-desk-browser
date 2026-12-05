/**
 * Desk contract v3 on the browser desk (P2-05b) against a real Chrome:
 * the SDK's shared contract suite, css selectors, find, get, the pattern
 * actions, highlight, tree snapshots, the version 2 compatibility rules and
 * the BOFF-17531 screenshot retry.
 *
 * Needs a Chrome or Chromium binary: DESK_BROWSER_TEST_EXECUTABLE, or
 * /usr/bin/google-chrome. Without one these tests are skipped, loudly.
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

import {
  createDeskGuard,
  DESK_CONTRACT_VERSION,
  type DeskAction,
  type DeskActResult,
  type DeskGuard,
  type DeskMatch,
  type DeskSelectorTarget,
  type DeskTreeSnapshot,
} from "@vibecontrols/plugin-sdk/desk";
import {
  guardContractSubject,
  isDeskTreeSnapshot,
  runDeskContractSuite,
} from "@vibecontrols/plugin-sdk/desk/testing";
import { chromium, type Page } from "playwright-core";

import {
  BROWSER_ACTIONS,
  BROWSER_V3_ACTIONS,
  BrowserDeskBackend,
  type Launcher,
} from "../backend.js";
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
    "SKIPPED: desk contract v3 browser tests need Chrome (set DESK_BROWSER_TEST_EXECUTABLE)",
  );
}

const FORM = `<!doctype html><html><head><title>Orders - Acme</title></head><body>
<h1>Orders</h1>
<div role="toolbar" aria-label="Actions" id="toolbar">
  <button id="save" data-testid="save-btn" class="btn primary">Save</button>
  <button class="btn">Delete</button>
  <button class="btn">Delete</button>
</div>
<label for="cust">Customer</label><input id="cust" value="Acme">
<label for="pw">Password</label><input id="pw" type="password" value="hunter2">
<label><input type="checkbox" id="wrap"> Word wrap</label>
<label><input type="radio" name="r" id="r1" checked> One</label>
<label><input type="radio" name="r" id="r2"> Two</label>
<label for="enc">Encoding</label>
<select id="enc"><option value="u">UTF-8</option><option value="a">ANSI</option></select>
<button id="menu" aria-expanded="false" aria-controls="fruits">Folders</button>
<ul id="fruits" role="listbox" aria-label="Fruits">
  <li role="option" aria-selected="false">Apple</li>
  <li role="option" aria-selected="false">Pear</li>
</ul>
<details id="more"><summary>More</summary><p>Inside</p></details>
<div role="button" tabindex="0" aria-pressed="false" id="bold">Bold</div>
<p id="status">Ready</p>
<a href="/to-private">Leave</a>
<a href="#more" id="frag">Jump</a>
<button id="push">Route</button>
<button id="off" disabled>Off</button>
<input role="combobox" aria-label="Fruit picker" aria-expanded="false" aria-controls="pop" id="combo">
<ul id="pop" role="listbox" hidden><li role="option">Banana</li></ul>
<script>
  document.getElementById("push").addEventListener("click", () => {
    history.pushState({}, "", "/form?route=1");
  });
  const combo = document.getElementById("combo");
  const pop = document.getElementById("pop");
  combo.addEventListener("click", () => {
    pop.hidden = !pop.hidden;
    combo.setAttribute("aria-expanded", String(!pop.hidden));
  });
  pop.querySelector("li").addEventListener("click", (e) => {
    combo.value = e.target.textContent;
    pop.hidden = true;
    combo.setAttribute("aria-expanded", "false");
  });
  document.getElementById("save").addEventListener("click", () => {
    document.getElementById("status").textContent = "Saved";
  });
  const menu = document.getElementById("menu");
  menu.addEventListener("click", () => {
    menu.setAttribute("aria-expanded", menu.getAttribute("aria-expanded") === "true" ? "false" : "true");
  });
  const bold = document.getElementById("bold");
  bold.addEventListener("click", () => {
    bold.setAttribute("aria-pressed", bold.getAttribute("aria-pressed") === "true" ? "false" : "true");
  });
  for (const li of document.querySelectorAll("#fruits li")) {
    li.addEventListener("click", () => {
      for (const o of document.querySelectorAll("#fruits li")) o.setAttribute("aria-selected", "false");
      li.setAttribute("aria-selected", "true");
    });
  }
</script>
</body></html>`;

let server: ReturnType<typeof Bun.serve>;
let base: string;
/** Requests that reached the server by its private address (the guard failed). */
let privateHits = 0;

function startSite() {
  server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req) {
      const url = new URL(req.url);
      if (url.pathname === "/form") {
        return new Response(FORM, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      }
      if (!(req.headers.get("host") ?? "").startsWith("shop.test")) {
        privateHits++;
        return new Response("private");
      }
      if (url.pathname === "/to-private") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${url.port}/secret` },
        });
      }
      return new Response("not found", { status: 404 });
    },
  });
  base = `http://shop.test:${server.port}`;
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

const guardOptions = {
  resolver: async (host: string) =>
    host.endsWith(".test") ? ["93.184.215.14"] : ["127.0.0.1"],
};

function newBackend(launch: Launcher = launcher): BrowserDeskBackend {
  return new BrowserDeskBackend({
    profileFolder: join(mkdtempSync(join(tmpdir(), "desk-v3-")), "profile"),
    headless: true,
    launch,
    guard: guardOptions,
  });
}

const sel = (
  path: DeskSelectorTarget["path"],
  extra: Partial<DeskSelectorTarget> = {},
): DeskSelectorTarget => ({ by: "selector", platform: "css", path, ...extra });

const SAVE = sel([{ role: "button", name: "Save" }]);
const MISSING = sel([{ role: "button", name: "No such button" }]);

let backend: BrowserDeskBackend;
let guard: DeskGuard;
let seq = 0;

/** A v3 request through the SDK guard, as the desk meta sends it. */
const act = (action: DeskAction, deskId = "desk-1"): Promise<DeskActResult> =>
  guard.act({
    deskId,
    fencingToken: "1",
    idempotencyKey: `v3-${++seq}`,
    timeoutMs: 20_000,
    action,
    deskContractVersion: DESK_CONTRACT_VERSION,
  });

/** Straight to the backend, without a guard (what a version 2 meta passes through). */
const raw = (action: DeskAction, deskId = "desk-1") =>
  backend.act(action, { deskId, signal: new AbortController().signal });

async function open(deskId = "desk-1") {
  const r = await act({ type: "navigate", url: `${base}/form` }, deskId);
  expect(r.error).toBeUndefined();
}

async function read(target: DeskAction & { type: "get" }) {
  const r = await act(target);
  expect(r.ok).toBe(true);
  return r.value;
}

describe.skipIf(!executable)("browser desk, desk contract v3", () => {
  beforeAll(async () => {
    startSite();
    backend = newBackend();
    guard = createDeskGuard(backend, {
      workspaceFolder: mkdtempSync(join(tmpdir(), "desk-v3-ws-")),
    });
    const warm = await guard.act({
      deskId: "desk-1",
      fencingToken: "1",
      idempotencyKey: "warm-up",
      timeoutMs: 90_000,
      action: { type: "navigate", url: `${base}/form` },
    });
    if (!warm.ok)
      throw new Error(`browser warm-up failed: ${JSON.stringify(warm.error)}`);
  }, 120_000);

  afterAll(async () => {
    await backend?.close();
    server?.stop(true);
  });

  test("reports its capabilities", () => {
    expect(backend.capabilities()).toEqual({
      actions: [...BROWSER_ACTIONS, ...BROWSER_V3_ACTIONS],
      targetKinds: ["ref", "point", "window", "selector"],
      selectorPlatforms: ["css"],
    });
    expect(backend.actions).not.toContain("list_windows");
  });

  describe("shared desk contract suite", () => {
    runDeskContractSuite(
      async () => {
        await open("contract-desk");
        return guardContractSubject(backend, {
          workspaceFolder: mkdtempSync(join(tmpdir(), "desk-v3-c-")),
          targets: { one: SAVE, none: MISSING },
        });
      },
      (name, fn) => test(name, fn),
    );
  });

  describe("css selectors", () => {
    test("resolve by role and name, css, automation id, class and index", async () => {
      await open();
      for (const target of [
        SAVE,
        sel([{ role: "button", css: "#save" }]),
        sel([{ role: "button", automationId: "save-btn" }]),
        sel([{ role: "button", automationId: "save" }]),
        sel([{ role: "button", className: "primary btn" }]),
        sel([
          { role: "toolbar", name: "Actions" },
          { role: "button", name: "Save" },
        ]),
        sel([{ role: "button", name: "Delete", index: 1 }]),
        sel([{ role: "button", name: "Save" }], {
          window: { title: "Orders*", titleMatch: "wildcard" },
        }),
      ]) {
        const r = await act({ type: "get", target, what: "name" });
        expect({ target, r: r.ok }).toEqual({ target, r: true });
      }
    });

    test("an ambiguous selector lists its candidates and does not act", async () => {
      await open();
      const r = await act({
        type: "invoke",
        target: sel([{ role: "button", name: "Delete" }]),
      });
      expect(r.ok).toBe(false);
      expect(r.error?.code).toBe("TARGET_NOT_FOUND");
      expect(r.error?.detail?.["matches"]).toBe(2);
      const candidates = r.error?.detail?.["candidates"] as DeskMatch[];
      expect(candidates.map((c) => c.name)).toEqual(["Delete", "Delete"]);
      expect(candidates.every((c) => /^e\d+$/.test(c.ref))).toBe(true);
      // A candidate's ref can be used right away.
      const click = await act({
        type: "click",
        target: { by: "ref", ref: candidates[1]?.ref ?? "" },
      });
      expect(click.ok).toBe(true);
    });

    test("scope mismatches, bad css and other platforms are refused", async () => {
      await open();
      for (const target of [
        sel([{ role: "button", name: "Save" }], { app: "chrome.exe" }),
        sel([{ role: "button", name: "Save" }], { window: { title: "Other" } }),
        sel([{ role: "button", css: "div >> text=Save" }]),
        sel([{ role: "button", css: "#save[" }]),
        sel([{ role: "notarole", name: "Save" }]),
        sel([{ role: "button >> xpath=//button", name: "Save" }]),
        sel([{ role: "button", name: "Save", index: -1 }]),
      ]) {
        const r = await act({ type: "invoke", target });
        expect(r.error?.code).toBe("TARGET_NOT_FOUND");
        expect(r.error?.detail?.["matches"]).toBe(0);
      }
      const uia = await act({
        type: "invoke",
        target: sel([{ role: "Button", name: "Save" }], { platform: "uia" }),
      });
      expect(uia.error?.code).toBe("UNSUPPORTED_ON_DESK");
    });

    test("version 2 actions take a selector target", async () => {
      await open();
      const r = await act({ type: "click", target: SAVE });
      expect(r.ok).toBe(true);
      expect((await findText("Saved")).name).toBe("Saved");
      const status = await act({
        type: "get",
        target: {
          by: "ref",
          ref: (await findOne(sel([{ role: "button", name: "Save" }]))).ref,
        },
        what: "name",
      });
      expect(status.value).toBe("Save");
    });
  });

  async function findOne(target: DeskSelectorTarget): Promise<DeskMatch> {
    const r = await act({ type: "find", target });
    expect(r.ok).toBe(true);
    const [m] = r.matches ?? [];
    if (!m) throw new Error("no match");
    return m;
  }

  describe("find", () => {
    test("returns matches with refs, bounds and a stand-alone selector", async () => {
      await open();
      const r = await act({
        type: "find",
        target: sel([{ role: "button", name: "Delete" }]),
      });
      expect(r.ok).toBe(true);
      expect(r.truncated).toBe(false);
      expect(r.matches).toHaveLength(2);
      const [first, second] = r.matches ?? [];
      expect(first).toMatchObject({
        ref: "e1",
        role: "button",
        name: "Delete",
        enabled: true,
        visible: true,
        className: "btn",
      });
      expect(first?.bounds.w).toBeGreaterThan(0);
      expect(second?.ref).toBe("e2");
      // Each selector finds its element alone.
      for (const m of r.matches ?? []) {
        expect(m.selector?.platform).toBe("css");
        const again = await act({
          type: "find",
          target: m.selector ?? MISSING,
        });
        expect(again.matches).toHaveLength(1);
        expect(again.matches?.[0]?.bounds).toEqual(m.bounds);
      }
    });

    test("never returns a password value, honours max and answers zero matches with an empty list", async () => {
      await open();
      const pw = await findOne(sel([{ role: "textbox", name: "Password" }]));
      expect(pw.value).toBeUndefined();
      const cust = await findOne(sel([{ role: "textbox", name: "Customer" }]));
      expect(cust.value).toBe("Acme");
      expect(cust.automationId).toBe("cust");
      const some = await act({
        type: "find",
        target: sel([{ role: "button" }]),
        max: 1,
      });
      // Limits hold without the wire validator too.
      const raw50 = await raw({
        type: "find",
        target: sel([{ role: "button" }]),
        max: 999,
      });
      expect(raw50.matches?.length).toBeLessThanOrEqual(50);
      const rawTree = await raw({ type: "snapshot", maxNodes: 0, depth: 0 });
      expect((rawTree.snapshot as DeskTreeSnapshot).nodes).toHaveLength(1);
      expect(some.matches).toHaveLength(1);
      expect(some.truncated).toBe(true);
      const none = await act({ type: "find", target: MISSING });
      expect(none).toMatchObject({ ok: true, matches: [], truncated: false });
      const outOfScope = await act({
        type: "find",
        target: sel([{ role: "button" }], { app: "x" }),
      });
      expect(outOfScope.matches).toEqual([]);
    });

    test("a find replaces the refs of the last snapshot; ref and point targets work", async () => {
      await open();
      const snap = await act({ type: "snapshot" });
      const save = (snap.snapshot as PageSnapshot).elements.find(
        (e) => e.name === "Save",
      );
      expect(save).toBeDefined();
      const byRef = await act({
        type: "find",
        target: { by: "ref", ref: save?.ref ?? "" },
      });
      expect(byRef.matches?.[0]?.name).toBe("Save");
      const elements = (snap.snapshot as PageSnapshot).elements;
      const last = elements[elements.length - 1]?.ref ?? "e999";
      expect(last).not.toBe("e1");
      const stale = await act({
        type: "get",
        target: { by: "ref", ref: last },
        what: "name",
      });
      expect(stale.error?.code).toBe("TARGET_NOT_FOUND");
      const { x, y, w, h } = byRef.matches?.[0]?.bounds ?? {
        x: 0,
        y: 0,
        w: 0,
        h: 0,
      };
      const byPoint = await act({
        type: "find",
        target: {
          by: "point",
          x: x + Math.floor(w / 2),
          y: y + Math.floor(h / 2),
        },
      });
      expect(byPoint.matches?.[0]?.name).toBe("Save");
      const nothing = await act({
        type: "find",
        target: { by: "ref", ref: "e999" },
      });
      expect(nothing.matches).toEqual([]);
      const uia = await raw({
        type: "find",
        target: sel([{ role: "Button" }], { platform: "uia" }),
      });
      expect(uia.error?.code).toBe("UNSUPPORTED_ON_DESK");
      const offPage = await act({
        type: "get",
        target: { by: "point", x: 5000, y: 5 },
        what: "name",
      });
      expect(offPage.error).toMatchObject({
        code: "TARGET_NOT_FOUND",
        detail: { matches: 0 },
      });
    });
  });

  describe("get", () => {
    test("reads text, value, name, bounds, state and attributes", async () => {
      await open();
      expect(
        await read({
          type: "get",
          target: sel([{ role: "textbox", name: "Customer" }]),
          what: "value",
        }),
      ).toBe("Acme");
      expect(
        await read({
          type: "get",
          target: sel([{ role: "textbox", name: "Customer" }]),
          what: "text",
        }),
      ).toBe("Acme");
      expect(await read({ type: "get", target: SAVE, what: "text" })).toBe(
        "Save",
      );
      expect(await read({ type: "get", target: SAVE, what: "name" })).toBe(
        "Save",
      );
      expect(
        await read({
          type: "get",
          target: sel([{ role: "checkbox", name: "Word wrap" }]),
          what: "value",
        }),
      ).toBe(false);
      expect(
        await read({
          type: "get",
          target: sel([{ role: "combobox", name: "Encoding" }]),
          what: "value",
        }),
      ).toBe("u");
      expect(
        await read({
          type: "get",
          target: sel([{ role: "button", name: "Bold" }]),
          what: "value",
        }),
      ).toBe(false);
      expect(
        await read({
          type: "get",
          target: sel([{ role: "heading", name: "Orders" }]),
          what: "value",
        }),
      ).toBeNull();
      const bounds = await read({ type: "get", target: SAVE, what: "bounds" });
      expect(bounds).toMatchObject({
        x: expect.any(Number),
        w: expect.any(Number),
      });
      const state = await read({
        type: "get",
        target: sel([{ role: "button", name: "Folders" }]),
        what: "state",
      });
      expect(state).toMatchObject({
        enabled: "true",
        visible: "true",
        expanded: "false",
      });
      const attrs = await read({
        type: "get",
        target: SAVE,
        what: "attributes",
      });
      expect(attrs).toMatchObject({
        id: "save",
        "data-testid": "save-btn",
        class: "btn primary",
      });
      expect(
        Object.keys(attrs as Record<string, string>).some((k) =>
          k.startsWith("data-vc-"),
        ),
      ).toBe(false);
      const some = await read({
        type: "get",
        target: SAVE,
        what: "attributes",
        attributes: ["id", "missing"],
      });
      expect(some).toEqual({ id: "save" });
    });

    test("never reads a password field", async () => {
      await open();
      const pw = sel([{ role: "textbox", name: "Password" }]);
      expect(await read({ type: "get", target: pw, what: "value" })).toBeNull();
      expect(await read({ type: "get", target: pw, what: "text" })).toBeNull();
      const attrs = await read({ type: "get", target: pw, what: "attributes" });
      expect(attrs).toMatchObject({ id: "pw", type: "password" });
      expect((attrs as Record<string, string>)["value"]).toBeUndefined();
    });
  });

  describe("pattern actions", () => {
    test("invoke activates the element without the pointer", async () => {
      await open();
      expect((await act({ type: "invoke", target: SAVE })).ok).toBe(true);
      const status = await findText("Saved");
      expect(
        await read({
          type: "get",
          target: { by: "ref", ref: status.ref },
          what: "text",
        }),
      ).toBe("Saved");
    });

    test("a stop while the target resolves sends no input afterwards (BOFF-18393)", async () => {
      await open();
      const internal = backend as unknown as {
        resolveElement: (...args: unknown[]) => Promise<unknown>;
      };
      const original = internal.resolveElement.bind(backend);
      const controller = new AbortController();
      internal.resolveElement = async (...args: unknown[]) => {
        const found = await original(...args);
        controller.abort();
        return found;
      };
      try {
        const r = await backend.act(
          { type: "invoke", target: SAVE },
          { deskId: "desk-1", signal: controller.signal },
        );
        expect(r).toMatchObject({ ok: false, error: { code: "TIMEOUT" } });
      } finally {
        internal.resolveElement = original;
      }
      // The button was never pressed: the status line does not say Saved.
      const status = await findOne(
        sel([{ role: "paragraph", css: "#status" }]),
      );
      expect(status.name).not.toBe("Saved");
    });

    test("invoke on a link is still held to the URL guard", async () => {
      await open();
      const before = privateHits;
      const r = await act({
        type: "invoke",
        target: sel([{ role: "link", name: "Leave" }]),
      });
      // The final URL after the redirect is a private address: refused and
      // the page is sent back to about:blank, as a version 2 click is. Chrome
      // follows a redirect before the request guard sees it (the documented
      // limit in backend.browser.test.ts), so the hit count may rise by one.
      expect(r.error?.code).toBe("URL_BLOCKED");
      expect(privateHits - before).toBeLessThanOrEqual(1);
      await open();
      expect(
        (await act({ type: "get", target: SAVE, what: "name" })).value,
      ).toBe("Save");
    });

    test("invoke on a same-document link returns without waiting for a navigation", async () => {
      await open();
      for (const name of ["Jump", "Route"]) {
        const started = Date.now();
        const target = sel([
          { role: name === "Jump" ? "link" : "button", name },
        ]);
        expect((await act({ type: "invoke", target })).ok).toBe(true);
        expect(Date.now() - started).toBeLessThan(5_000);
      }
    });

    test("pattern actions refuse a disabled element", async () => {
      await open();
      const off = sel([{ role: "button", name: "Off" }]);
      const r = await act({ type: "invoke", target: off });
      expect(r.error).toMatchObject({
        code: "TARGET_NOT_FOUND",
        message: "the element is disabled",
        detail: { matches: 0, reason: "disabled" },
      });
      expect((await act({ type: "expand", target: off })).error?.code).toBe(
        "TARGET_NOT_FOUND",
      );
    });

    test("select opens a collapsed combo box to reach its list", async () => {
      await open();
      const combo = sel([{ role: "combobox", name: "Fruit picker" }]);
      expect(
        (await act({ type: "select", target: combo, item: "Banana" })).ok,
      ).toBe(true);
      expect(await read({ type: "get", target: combo, what: "value" })).toBe(
        "Banana",
      );
      expect(
        (await act({ type: "select", target: combo, item: "Cherry" })).error
          ?.code,
      ).toBe("TARGET_NOT_FOUND");
    });

    test("set_value fills text and lists, and refuses passwords and plain elements", async () => {
      await open();
      const cust = sel([{ role: "textbox", name: "Customer" }]);
      expect(
        (await act({ type: "set_value", target: cust, value: "Globex" })).ok,
      ).toBe(true);
      expect(await read({ type: "get", target: cust, what: "value" })).toBe(
        "Globex",
      );
      const enc = sel([{ role: "combobox", name: "Encoding" }]);
      expect(
        (await act({ type: "set_value", target: enc, value: "ANSI" })).ok,
      ).toBe(true);
      expect(await read({ type: "get", target: enc, what: "value" })).toBe("a");
      expect(
        (await act({ type: "set_value", target: enc, value: "EBCDIC" })).error
          ?.code,
      ).toBe("TARGET_NOT_FOUND");
      const pw = await act({
        type: "set_value",
        target: sel([{ role: "textbox", name: "Password" }]),
        value: "x",
      });
      expect(pw.error?.code).toBe("UNSUPPORTED_ON_DESK");
      expect(
        await read({
          type: "get",
          target: sel([{ role: "textbox", name: "Password" }]),
          what: "attributes",
          attributes: ["type"],
        }),
      ).toEqual({ type: "password" });
      const plain = await act({ type: "set_value", target: SAVE, value: "x" });
      expect(plain.error?.code).toBe("UNSUPPORTED_ON_DESK");
    });

    test("toggle switches check boxes and toggle buttons, and refuses the rest", async () => {
      await open();
      const wrap = sel([{ role: "checkbox", name: "Word wrap" }]);
      expect(await act({ type: "toggle", target: wrap })).toMatchObject({
        ok: true,
        value: "on",
      });
      expect(
        await act({ type: "toggle", target: wrap, state: "on" }),
      ).toMatchObject({ ok: true, value: "on" });
      expect(
        await act({ type: "toggle", target: wrap, state: "off" }),
      ).toMatchObject({ ok: true, value: "off" });
      const bold = sel([{ role: "button", name: "Bold" }]);
      expect(await act({ type: "toggle", target: bold })).toMatchObject({
        ok: true,
        value: "on",
      });
      const one = sel([{ role: "radio", name: "One" }]);
      expect(
        (await act({ type: "toggle", target: one, state: "off" })).error?.code,
      ).toBe("UNSUPPORTED_ON_DESK");
      expect(
        await act({
          type: "toggle",
          target: sel([{ role: "radio", name: "Two" }]),
          state: "on",
        }),
      ).toMatchObject({ ok: true, value: "on" });
      expect((await act({ type: "toggle", target: SAVE })).error?.code).toBe(
        "UNSUPPORTED_ON_DESK",
      );
    });

    test("select picks an item in a native list or a listbox", async () => {
      await open();
      const enc = sel([{ role: "combobox", name: "Encoding" }]);
      expect(
        (await act({ type: "select", target: enc, item: "ANSI" })).ok,
      ).toBe(true);
      expect(await read({ type: "get", target: enc, what: "value" })).toBe("a");
      expect(
        (await act({ type: "select", target: enc, item: "Latin" })).error?.code,
      ).toBe("TARGET_NOT_FOUND");
      const fruits = sel([{ role: "listbox", name: "Fruits" }]);
      expect(
        (await act({ type: "select", target: fruits, item: "Pear" })).ok,
      ).toBe(true);
      const pear = sel([{ role: "option", name: "Pear" }]);
      expect(
        await read({ type: "get", target: pear, what: "state" }),
      ).toMatchObject({ selected: "true" });
      expect(
        (await act({ type: "select", target: fruits, item: "Plum" })).error
          ?.code,
      ).toBe("TARGET_NOT_FOUND");
      // Through the combo box's aria-controls.
      expect(
        (
          await act({
            type: "select",
            target: sel([{ role: "button", name: "Folders" }]),
            item: "Apple",
          })
        ).ok,
      ).toBe(true);
      expect(
        await read({
          type: "get",
          target: sel([{ role: "option", name: "Apple" }]),
          what: "state",
        }),
      ).toMatchObject({ selected: "true" });
      // Without an item: the target itself.
      expect((await act({ type: "select", target: pear })).ok).toBe(true);
      expect(
        await read({ type: "get", target: pear, what: "state" }),
      ).toMatchObject({ selected: "true" });
    });

    test("expand opens aria-expanded controls and details, and refuses the rest", async () => {
      await open();
      const menu = sel([{ role: "button", name: "Folders" }]);
      expect((await act({ type: "expand", target: menu })).ok).toBe(true);
      expect(
        await read({ type: "get", target: menu, what: "state" }),
      ).toMatchObject({ expanded: "true" });
      expect((await act({ type: "expand", target: menu })).ok).toBe(true);
      expect(
        await read({ type: "get", target: menu, what: "state" }),
      ).toMatchObject({ expanded: "true" });
      expect(
        (await act({ type: "expand", target: menu, state: "collapsed" })).ok,
      ).toBe(true);
      expect(
        await read({ type: "get", target: menu, what: "state" }),
      ).toMatchObject({ expanded: "false" });
      // A details element (role group): expanded through its open property.
      const more = sel([{ role: "group", css: "#more" }]);
      expect(
        await read({ type: "get", target: more, what: "state" }),
      ).toMatchObject({ expanded: "false" });
      expect((await act({ type: "expand", target: more })).ok).toBe(true);
      expect(
        await read({ type: "get", target: more, what: "state" }),
      ).toMatchObject({ expanded: "true" });
      expect(
        (await act({ type: "expand", target: more, state: "collapsed" })).ok,
      ).toBe(true);
      expect(
        await read({ type: "get", target: more, what: "state" }),
      ).toMatchObject({ expanded: "false" });
      expect(
        (
          await act({
            type: "expand",
            target: sel([{ role: "heading", name: "Orders" }]),
          })
        ).error?.code,
      ).toBe("UNSUPPORTED_ON_DESK");
    });

    test("highlight returns the element and acts on nothing", async () => {
      await open();
      const before = await act({ type: "snapshot" });
      const r = await act({
        type: "highlight",
        target: SAVE,
        durationMs: 2_000,
      });
      expect(r.ok).toBe(true);
      expect(r.matches).toHaveLength(1);
      expect(r.matches?.[0]?.name).toBe("Save");
      expect(
        await read({
          type: "get",
          target: { by: "ref", ref: (await findText("Ready")).ref },
          what: "text",
        }),
      ).toBe("Ready");
      // The outline is outside <body>: not part of a snapshot.
      const after = await act({ type: "snapshot" });
      expect((after.snapshot as PageSnapshot).elements.length).toBe(
        (before.snapshot as PageSnapshot).elements.length,
      );
    });
  });

  /**
   * The status paragraph, found by its css (a paragraph takes no accessible
   * name from its content), checked to read `text`.
   */
  async function findText(text: string): Promise<DeskMatch> {
    const match = await findOne(sel([{ role: "paragraph", css: "#status" }]));
    expect(match.name).toBe(text);
    return match;
  }

  describe("snapshot options", () => {
    test("answer the desk-tree-v1 format with depth, parents and limits", async () => {
      await open();
      const all = await act({ type: "snapshot", maxNodes: 5_000 });
      expect(isDeskTreeSnapshot(all.snapshot)).toBe(true);
      const tree = all.snapshot as DeskTreeSnapshot;
      expect(tree.truncated).toBe(false);
      const toolbar = tree.nodes.find((n) => n.role === "toolbar");
      expect(toolbar).toMatchObject({ depth: 0, name: "Actions" });
      const save = tree.nodes.find((n) => n.name === "Save");
      expect(save).toMatchObject({ depth: 1, parentRef: toolbar?.ref });
      expect(
        tree.nodes.find((n) => n.name === "Password")?.value,
      ).toBeUndefined();
      // Refs from the tree work for actions.
      expect(
        (
          await act({
            type: "invoke",
            target: { by: "ref", ref: save?.ref ?? "" },
          })
        ).ok,
      ).toBe(true);

      const few = await act({ type: "snapshot", maxNodes: 2 });
      expect((few.snapshot as DeskTreeSnapshot).nodes).toHaveLength(2);
      expect((few.snapshot as DeskTreeSnapshot).truncated).toBe(true);

      const shallow = await act({ type: "snapshot", depth: 1 });
      expect(
        (shallow.snapshot as DeskTreeSnapshot).nodes.every(
          (n) => n.depth === 0,
        ),
      ).toBe(true);
    });

    test("scope to a target or to the page", async () => {
      await open();
      const scoped = await act({
        type: "snapshot",
        scope: { target: sel([{ role: "toolbar", name: "Actions" }]) },
      });
      const nodes = (scoped.snapshot as DeskTreeSnapshot).nodes;
      expect(nodes.map((n) => n.name)).toEqual([
        "Actions",
        "Save",
        "Delete",
        "Delete",
      ]);
      expect(nodes[0]?.depth).toBe(0);
      expect(nodes.slice(1).every((n) => n.parentRef === nodes[0]?.ref)).toBe(
        true,
      );

      const page = await act({
        type: "snapshot",
        scope: { title: "Orders - Acme" },
      });
      expect((page.snapshot as DeskTreeSnapshot).window).toMatchObject({
        app: "browser",
        title: "Orders - Acme",
        focused: true,
      });
      const other = await act({ type: "snapshot", scope: { title: "Other" } });
      expect(other.error).toMatchObject({
        code: "TARGET_NOT_FOUND",
        detail: { matches: 0 },
      });
      const app = await act({
        type: "snapshot",
        scope: { app: "notepad.exe" },
      });
      expect(app.error?.code).toBe("TARGET_NOT_FOUND");
      const missing = await act({
        type: "snapshot",
        scope: { target: MISSING },
      });
      expect(missing.error?.code).toBe("TARGET_NOT_FOUND");
    });
  });

  describe("version 2 compatibility", () => {
    test("a snapshot without options keeps its shape", async () => {
      await open();
      const r = await raw({ type: "snapshot" });
      expect(r.ok).toBe(true);
      expect(Object.keys(r.snapshot as PageSnapshot).sort()).toEqual([
        "elements",
        "title",
        "truncated",
        "url",
      ]);
    });

    test("version 2 answers carry no detail and keep their messages", async () => {
      await open();
      expect((await raw({ type: "snapshot" })).ok).toBe(true);
      expect(
        await raw({ type: "click", target: { by: "ref", ref: "e999" } }),
      ).toEqual({
        ok: false,
        error: {
          code: "TARGET_NOT_FOUND",
          message: "ref e999 is no longer on the page; take a new snapshot",
        },
      });
      expect(
        await raw({
          type: "click",
          target: { by: "window", app: "notepad.exe" },
        }),
      ).toEqual({
        ok: false,
        error: {
          code: "TARGET_NOT_FOUND",
          message: "a browser desk has no windows; use a ref or a point",
        },
      });
      expect(
        await raw({ type: "click", target: { by: "point", x: 5000, y: 1 } }),
      ).toEqual({
        ok: false,
        error: {
          code: "TARGET_NOT_FOUND",
          message: "point 5000,1 is outside the 1280x800 page",
        },
      });
      const fresh = newBackend();
      try {
        const unknown = await fresh.act(
          { type: "click", target: { by: "ref", ref: "e1" } },
          { deskId: "d", signal: new AbortController().signal },
        );
        expect(unknown).toEqual({
          ok: false,
          error: {
            code: "TARGET_NOT_FOUND",
            message: "ref e1 is unknown; take a snapshot first",
          },
        });
        const image = await fresh.act(
          { type: "click", target: { by: "image", pngBase64: "AAAA" } },
          { deskId: "d", signal: new AbortController().signal },
        );
        expect(image.error?.code).toBe("UNSUPPORTED_ON_DESK");
        const notBrowser = await fresh.act(
          { type: "list_windows" },
          { deskId: "d", signal: new AbortController().signal },
        );
        expect(notBrowser.error?.code).toBe("DESK_OFFLINE");
      } finally {
        await fresh.close();
      }
    });
  });

  describe("BOFF-17531: the first screenshot after a cold start", () => {
    function flakyLauncher(failures: number): {
      launch: Launcher;
      calls: () => number;
    } {
      let left = failures;
      let calls = 0;
      const launch: Launcher = async (profile, options) => {
        const context = await launcher(profile, options);
        const patch = (p: Page) => {
          const real = p.screenshot.bind(p);
          p.screenshot = async (opts) => {
            calls++;
            if (left > 0) {
              left--;
              throw new Error(
                "page.screenshot: Protocol error (Page.captureScreenshot): Unable to capture screenshot",
              );
            }
            return real(opts);
          };
        };
        context.pages().forEach(patch);
        context.on("page", patch);
        return context;
      };
      return { launch, calls: () => calls };
    }

    test("is retried with a back-off and then succeeds", async () => {
      const flaky = flakyLauncher(3);
      const desk = newBackend(flaky.launch);
      try {
        const started = Date.now();
        const r = await desk.act(
          { type: "screenshot" },
          { deskId: "d", signal: new AbortController().signal },
        );
        expect(r.ok).toBe(true);
        expect(r.screenshotPng?.byteLength).toBeGreaterThan(100);
        expect(flaky.calls()).toBe(4);
        // 250 + 500 + 750 ms of back-off.
        expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
      } finally {
        await desk.close();
      }
    });

    test("gives up after three retries, and never retries other errors", async () => {
      const flaky = flakyLauncher(10);
      const desk = newBackend(flaky.launch);
      try {
        const r = await desk.act(
          { type: "screenshot" },
          { deskId: "d", signal: new AbortController().signal },
        );
        expect(r.error?.code).toBe("DESK_OFFLINE");
        expect(r.error?.message).toContain("Unable to capture screenshot");
        expect(flaky.calls()).toBe(4);
      } finally {
        await desk.close();
      }
    });
  });
});
