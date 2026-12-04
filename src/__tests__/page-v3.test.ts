/**
 * `deskPageV3` runs inside the desk's browser (locator.evaluateAll), where
 * test coverage cannot see it. These tests run the same function against a
 * happy-dom document, with element boxes stubbed (happy-dom does no layout).
 * The real-browser behaviour is covered by v3.browser.test.ts.
 */
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Window } from "happy-dom";

import type { DeskMatch, DeskTreeNode } from "@vibecontrols/plugin-sdk/desk";

import {
  deskPageV3,
  type ElementState,
  HIGHLIGHT_TAG,
  type PageV3Args,
} from "../page-v3.js";

const win = new Window({ url: "https://shop.example/form" });
const saved: Record<string, unknown> = {};

beforeAll(() => {
  for (const key of ["document", "location", "CSS"] as const) {
    saved[key] = (globalThis as Record<string, unknown>)[key];
    (globalThis as Record<string, unknown>)[key] = (
      win as unknown as Record<string, unknown>
    )[key];
  }
  // Every element is 10x10 at (1.4, 2.6) unless it carries data-hidden.
  win.HTMLElement.prototype.getBoundingClientRect = function (this: {
    hasAttribute(n: string): boolean;
  }) {
    const size = this.hasAttribute("data-hidden") ? 0 : 10;
    return {
      width: size,
      height: size,
      x: 1.4,
      y: 2.6,
      top: 2.6,
      left: 1.4,
      right: 1.4 + size,
      bottom: 2.6 + size,
    } as DOMRect;
  } as never;
});

afterAll(() => {
  for (const [key, value] of Object.entries(saved))
    (globalThis as Record<string, unknown>)[key] = value;
  void win.happyDOM.close();
});

function render(html: string) {
  win.document.title = "Orders";
  win.document.body.innerHTML = html;
}

/** Elements as the page sees them (happy-dom's own element type). */
const all = (css: string): Element[] =>
  Array.from(win.document.querySelectorAll(css)) as unknown as Element[];
const one = (css: string): Element[] => all(css).slice(0, 1);

const describeArgs = (
  over: Partial<Extract<PageV3Args, { op: "describe" }>> = {},
): PageV3Args => ({
  op: "describe",
  attr: "data-vc-new",
  previousAttr: null,
  start: 1,
  max: 10,
  roleHint: null,
  withSelector: false,
  ...over,
});

function matches(elements: Element[], args: PageV3Args): DeskMatch[] {
  const r = deskPageV3(elements, args);
  if (r.op !== "describe") throw new Error("not a describe result");
  return r.matches;
}

function read(
  css: string,
  args: Omit<Extract<PageV3Args, { op: "read" }>, "op" | "refAttr"> & {
    refAttr?: string | null;
  },
) {
  const r = deskPageV3(one(css), { op: "read", refAttr: null, ...args });
  if (r.op !== "read") throw new Error("not a read result");
  return r.value;
}

function option(css: string, text: string, labelOnly = false) {
  const r = deskPageV3(one(css), { op: "option", text, labelOnly });
  if (r.op !== "option") throw new Error("not an option result");
  return r;
}

function state(css: string): ElementState | null {
  const r = deskPageV3(one(css), { op: "state" });
  if (r.op !== "state") throw new Error("not a state result");
  return r.state;
}

const FORM = `
  <h1>Orders</h1>
  <div role="toolbar" aria-label="Actions" id="toolbar">
    <button id="save" data-testid="save-btn" class="btn primary">Save</button>
    <button class="btn">Delete</button>
    <button class="btn" disabled>Delete</button>
  </div>
  <label for="cust">Customer</label><input id="cust" value="Acme">
  <label for="pw">Password</label><input id="pw" type="password" value="hunter2">
  <input id="otp" autocomplete="one-time-code" value="123456" aria-label="Code">
  <input type="checkbox" id="wrap" aria-label="Wrap" checked>
  <input type="radio" id="r1" aria-label="One">
  <select id="enc" aria-label="Encoding"><option value="u">UTF-8</option><option value="a" label="ANSI">x</option></select>
  <button id="menu" aria-expanded="false" aria-controls="fruits a2">Folders</button>
  <ul id="fruits" role="listbox" aria-label="Fruits"><li role="option" aria-selected="true">Apple</li></ul>
  <details id="more"><summary id="sum">More</summary><p>Inside</p></details>
  <div role="button" tabindex="0" aria-pressed="mixed" id="bold">Bold</div>
  <div role="slider" aria-valuenow="42" id="vol" aria-label="Volume"></div>
  <textarea id="notes" readonly>hello</textarea>
  <div id="ed" contenteditable="true">rich</div>
  <span id="hid" data-hidden>hidden</span>
  <p id="status">Ready</p>
  <a id="go" href="/x" aria-disabled="true">Go</a>
`;

describe("describe", () => {
  test("describes matches with refs, bounds, ids, classes and safe values", () => {
    render(FORM);
    const [save, del, disabled] = matches(
      all("#toolbar button"),
      describeArgs(),
    );
    expect(save).toEqual({
      ref: "e1",
      role: "button",
      name: "Save",
      automationId: "save",
      className: "btn primary",
      enabled: true,
      visible: true,
      bounds: { x: 1, y: 3, w: 10, h: 10 },
    });
    expect(del?.ref).toBe("e2");
    expect(disabled?.enabled).toBe(false);
    expect(all("[data-vc-new]")).toHaveLength(3);
    const [cust, pw, otp] = matches(
      [...one("#cust"), ...one("#pw"), ...one("#otp")],
      describeArgs({ attr: "data-vc-two", previousAttr: "data-vc-new" }),
    );
    expect(cust?.value).toBe("Acme");
    expect(pw?.value).toBeUndefined();
    expect(otp?.value).toBeUndefined();
    // A new generation removes the previous attribute everywhere.
    expect(all("[data-vc-new]")).toHaveLength(0);
  });

  test("keeps an element's existing ref, honours max and the role hint", () => {
    render(FORM);
    matches(one("#save"), describeArgs({ start: 7 }));
    const again = matches(
      all("#toolbar button"),
      describeArgs({ start: 8, max: 2 }),
    );
    expect(again.map((m) => m.ref)).toEqual(["e7", "e8"]);
    const r = deskPageV3(
      one("#status"),
      describeArgs({ roleHint: "paragraph", start: 20 }),
    );
    expect(r).toMatchObject({ op: "describe", next: 21 });
    if (r.op === "describe") expect(r.matches[0]?.role).toBe("paragraph");
    const [hid] = matches(one("#hid"), describeArgs({ start: 30 }));
    expect(hid).toMatchObject({ role: "generic", visible: false });
  });

  test("builds stand-alone css selectors", () => {
    render(FORM);
    const [save, del] = matches(
      all("#toolbar button"),
      describeArgs({ withSelector: true }),
    );
    expect(save?.selector).toEqual({
      by: "selector",
      platform: "css",
      path: [{ role: "button", css: "#save", automationId: "save" }],
    });
    expect(del?.selector?.path[0]?.css).toBe(
      "#toolbar > button:nth-of-type(2)",
    );
    // Selectors are checked to find their element alone.
    expect(
      win.document.querySelectorAll(del?.selector?.path[0]?.css ?? ""),
    ).toHaveLength(1);
    render(
      `<div><span data-testid="t1">a</span><span data-testid="dup">b</span><span data-testid="dup">c</span></div>`,
    );
    const [t1, dup] = matches(
      all("span"),
      describeArgs({ withSelector: true }),
    );
    expect(t1?.selector?.path[0]?.css).toBe('[data-testid="t1"]');
    expect(dup?.selector?.path[0]?.css).toBe(
      "body > div:nth-of-type(1) > span:nth-of-type(2)",
    );
  });
});

describe("tree", () => {
  const tree = (
    elements: Element[],
    over: Partial<Extract<PageV3Args, { op: "tree" }>> = {},
  ) => {
    const r = deskPageV3(elements, {
      op: "tree",
      attr: "data-vc-tree",
      previousAttr: null,
      maxNodes: 2_000,
      depth: null,
      rooted: false,
      ...over,
    });
    if (r.op !== "tree") throw new Error("not a tree result");
    return r;
  };

  test("lists role nodes with depth and parent refs", () => {
    render(FORM);
    const r = tree(one("body"));
    expect(r.truncated).toBe(false);
    const byName = (name: string): DeskTreeNode | undefined =>
      r.nodes.find((n) => n.name === name);
    const toolbar = r.nodes.find((n) => n.role === "toolbar");
    expect(toolbar).toMatchObject({
      depth: 0,
      ref: expect.stringMatching(/^e\d+$/),
    });
    expect(toolbar?.parentRef).toBeUndefined();
    expect(byName("Save")).toMatchObject({ depth: 1, parentRef: toolbar?.ref });
    expect(byName("Password")?.value).toBeUndefined();
    expect(r.nodes.some((n) => n.name === "hidden")).toBe(false);
    expect(r.next).toBe(r.nodes.length + 1);
  });

  test("honours depth, maxNodes, a scope root and a previous attribute", () => {
    render(FORM);
    tree(one("body"), { attr: "data-vc-old" });
    expect(
      tree(one("body"), { depth: 1 }).nodes.every((n) => n.depth === 0),
    ).toBe(true);
    const few = tree(one("body"), { maxNodes: 2, previousAttr: "data-vc-old" });
    expect(few.nodes).toHaveLength(2);
    expect(few.truncated).toBe(true);
    expect(all("[data-vc-old]")).toHaveLength(0);
    const scoped = tree(one("#toolbar"), { rooted: true });
    expect(scoped.nodes.map((n) => n.name)).toEqual([
      "Actions",
      "Save",
      "Delete",
      "Delete",
    ]);
    expect(tree([]).nodes).toEqual([]);
  });

  test("stops at 100,000 visited elements", () => {
    render(`<div>${"<span></span>".repeat(100_001)}</div>`);
    expect(tree(one("body")).truncated).toBe(true);
  });
});

describe("read", () => {
  test("reads text, value, name and bounds", () => {
    render(FORM);
    expect(read("#cust", { what: "text", attributes: null })).toBe("Acme");
    expect(read("#status", { what: "text", attributes: null })).toBe("Ready");
    expect(read("#cust", { what: "value", attributes: null })).toBe("Acme");
    expect(read("#wrap", { what: "value", attributes: null })).toBe(true);
    expect(read("#enc", { what: "value", attributes: null })).toBe("u");
    expect(read("#ed", { what: "value", attributes: null })).toBe("rich");
    expect(read("#vol", { what: "value", attributes: null })).toBe(42);
    expect(read("#bold", { what: "value", attributes: null })).toBe(true);
    expect(read("#status", { what: "value", attributes: null })).toBeNull();
    expect(read("#save", { what: "name", attributes: null })).toBe("Save");
    expect(read("#save", { what: "bounds", attributes: null })).toEqual({
      x: 1,
      y: 3,
      w: 10,
      h: 10,
    });
    expect(
      deskPageV3([], {
        op: "read",
        what: "name",
        attributes: null,
        refAttr: null,
      }),
    ).toEqual({ op: "read", value: null });
  });

  test("never reads a secret field", () => {
    render(FORM);
    for (const css of ["#pw", "#otp"]) {
      expect(read(css, { what: "text", attributes: null })).toBeNull();
      expect(read(css, { what: "value", attributes: null })).toBeNull();
      const attrs = read(css, {
        what: "attributes",
        attributes: null,
      }) as Record<string, string>;
      expect(attrs["value"]).toBeUndefined();
      expect(attrs["id"]).toBe(css.slice(1));
    }
  });

  test("reads state records", () => {
    render(FORM);
    expect(read("#menu", { what: "state", attributes: null })).toEqual({
      enabled: "true",
      visible: "true",
      focused: "false",
      expanded: "false",
    });
    expect(read("#wrap", { what: "state", attributes: null })).toMatchObject({
      checked: "on",
    });
    expect(read("#more", { what: "state", attributes: null })).toMatchObject({
      expanded: "false",
    });
    expect(
      read("#fruits li", { what: "state", attributes: null }),
    ).toMatchObject({ selected: "true" });
    expect(
      read("#enc option", { what: "state", attributes: null }),
    ).toMatchObject({ selected: "true" });
    expect(read("#notes", { what: "state", attributes: null })).toMatchObject({
      readonly: "true",
    });
    expect(read("#go", { what: "state", attributes: null })).toMatchObject({
      enabled: "false",
    });
  });

  test("reads attributes, without the desk's ref attributes", () => {
    render(FORM);
    matches(one("#save"), describeArgs({ attr: "data-vc-zzz" }));
    win.document.getElementById("save")?.setAttribute("data-vc-id", "42");
    const attrs = read("#save", {
      what: "attributes",
      attributes: null,
      refAttr: "data-vc-zzz",
    }) as Record<string, string>;
    expect(attrs).toEqual({
      id: "save",
      "data-testid": "save-btn",
      class: "btn primary",
      // The page's own attribute with a similar name is not the desk's.
      "data-vc-id": "42",
    });
    expect(
      read("#save", {
        what: "attributes",
        attributes: ["class", "nope", "data-vc-zzz"],
        refAttr: "data-vc-zzz",
      }),
    ).toEqual({
      class: "btn primary",
    });
    render(
      `<div ${Array.from({ length: 40 }, (_, i) => `a${i}="${"v".repeat(2_000)}"`).join(" ")}></div>`,
    );
    const many = read("div", {
      what: "attributes",
      attributes: null,
    }) as Record<string, string>;
    expect(Object.keys(many)).toHaveLength(32);
    expect(many["a0"]).toHaveLength(1_024);
  });
});

describe("state", () => {
  test("describes what the pattern actions can do", () => {
    render(FORM);
    expect(state("#cust")).toMatchObject({
      tag: "input",
      editable: true,
      secret: false,
      checked: null,
    });
    expect(state("#pw")).toMatchObject({ secret: true, editable: true });
    expect(state("#wrap")).toMatchObject({
      editable: false,
      checked: "on",
      radio: false,
    });
    expect(state("#r1")).toMatchObject({ checked: "off", radio: true });
    expect(state("#bold")).toMatchObject({ checked: "on" });
    expect(state("#enc")).toMatchObject({ select: true, enabled: true });
    expect(state("#toolbar button:nth-of-type(3)")).toMatchObject({
      enabled: false,
    });
    expect(state("#enc option")).toMatchObject({ nativeOption: true });
    expect(state("#menu")).toMatchObject({
      expanded: "collapsed",
      controls: ["fruits", "a2"],
    });
    expect(state("#more")).toMatchObject({
      details: true,
      expanded: "collapsed",
    });
    expect(state("#sum")).toMatchObject({
      details: true,
      expanded: "collapsed",
    });
    expect(state("#notes")).toMatchObject({ editable: true });
    expect(state("#status")).toMatchObject({
      editable: false,
      expanded: null,
      details: false,
    });
    expect(deskPageV3([], { op: "state" })).toEqual({
      op: "state",
      state: null,
    });
  });
});

describe("option", () => {
  test("picks a native option by value first, then by an unambiguous label", () => {
    render(`
      <select id="s">
        <option value="2">1</option>
        <option value="1">2</option>
        <option value="x">Same</option>
        <option value="y">Same</option>
        <option value="z" label="Zed">ignored text</option>
      </select>
      ${`<select id="big">${Array.from({ length: 700 }, (_, i) => `<option value="v${i}">L${i}</option>`).join("")}</select>`}
      <div id="d"></div>`);
    expect(option("#s", "1")).toEqual({ op: "option", value: "1", matches: 1 });
    expect(option("#s", "1", true)).toEqual({
      op: "option",
      value: "2",
      matches: 1,
    });
    expect(option("#s", "Zed")).toEqual({
      op: "option",
      value: "z",
      matches: 1,
    });
    expect(option("#s", "Same")).toEqual({
      op: "option",
      value: null,
      matches: 2,
    });
    expect(option("#s", "nope")).toEqual({
      op: "option",
      value: null,
      matches: 0,
    });
    // Past the 500th option.
    expect(option("#big", "L650", true)).toEqual({
      op: "option",
      value: "v650",
      matches: 1,
    });
    expect(option("#d", "x")).toEqual({
      op: "option",
      value: null,
      matches: 0,
    });
  });
});

describe("highlight", () => {
  test("draws one outline outside <body> and removes it after the duration", async () => {
    render(FORM);
    expect(
      deskPageV3(one("#save"), {
        op: "highlight",
        durationMs: 20,
        tag: HIGHLIGHT_TAG,
      }),
    ).toEqual({
      op: "highlight",
      drawn: true,
    });
    deskPageV3(one("#save"), {
      op: "highlight",
      durationMs: 20,
      tag: HIGHLIGHT_TAG,
    });
    expect(win.document.getElementsByTagName(HIGHLIGHT_TAG)).toHaveLength(1);
    expect(win.document.body.getElementsByTagName(HIGHLIGHT_TAG)).toHaveLength(
      0,
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(win.document.getElementsByTagName(HIGHLIGHT_TAG)).toHaveLength(0);
    expect(
      deskPageV3([], { op: "highlight", durationMs: 20, tag: HIGHLIGHT_TAG }),
    ).toEqual({
      op: "highlight",
      drawn: false,
    });
  });
});
