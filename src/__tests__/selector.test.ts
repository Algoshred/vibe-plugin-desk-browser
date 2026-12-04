import { describe, expect, test } from "bun:test";

import type { DeskSelectorTarget } from "@vibecontrols/plugin-sdk/desk";

import {
  cssString,
  plainCss,
  selectorScopeProblem,
  titleMatches,
  wildcardMatch,
} from "../selector.js";

const css = (extra: Partial<DeskSelectorTarget> = {}): DeskSelectorTarget => ({
  by: "selector",
  platform: "css",
  path: [{ role: "button", name: "Save" }],
  ...extra,
});

describe("wildcardMatch", () => {
  test("matches * and ? and nothing else", () => {
    expect(wildcardMatch("* - Orders", "Acme - Orders")).toBe(true);
    expect(wildcardMatch("Ord?rs", "Orders")).toBe(true);
    expect(wildcardMatch("Ord?rs", "Ordrs")).toBe(false);
    expect(wildcardMatch("*", "")).toBe(true);
    expect(wildcardMatch("a*b*c", "aXbYc")).toBe(true);
    expect(wildcardMatch("a*b*c", "aXbY")).toBe(false);
    expect(wildcardMatch("abc", "abcd")).toBe(false);
    expect(wildcardMatch("abc*", "abcd")).toBe(true);
    // No regular expression: dots and brackets are literal.
    expect(wildcardMatch("a.c", "abc")).toBe(false);
    expect(wildcardMatch("[x]", "[x]")).toBe(true);
  });

  test("stays fast on a long title with many stars", () => {
    const started = performance.now();
    expect(wildcardMatch("*a*a*a*a*a*a*a*a*b", "a".repeat(20_000))).toBe(false);
    expect(performance.now() - started).toBeLessThan(2_000);
  });
});

describe("titleMatches", () => {
  test("is exact unless wildcard is asked for", () => {
    expect(titleMatches("Orders", "Orders", undefined)).toBe(true);
    expect(titleMatches("Ord*", "Orders", "exact")).toBe(false);
    expect(titleMatches("Ord*", "Orders", "wildcard")).toBe(true);
  });
});

describe("selectorScopeProblem", () => {
  test("accepts a css selector without app or a matching title", () => {
    expect(selectorScopeProblem(css(), "Orders")).toBeNull();
    expect(
      selectorScopeProblem(
        css({ window: { title: "Ord*", titleMatch: "wildcard" } }),
        "Orders",
      ),
    ).toBeNull();
  });

  test("refuses other platforms, an app, a window class or process, and a title that differs", () => {
    expect(selectorScopeProblem(css({ platform: "uia" }), "x")).toContain(
      "not uia",
    );
    expect(selectorScopeProblem(css({ app: "chrome.exe" }), "x")).toContain(
      "no applications",
    );
    expect(
      selectorScopeProblem(
        css({ window: { class: "Chrome_WidgetWin_1" } }),
        "x",
      ),
    ).toContain("no window class");
    expect(
      selectorScopeProblem(css({ window: { processName: "chrome" } }), "x"),
    ).toContain("no window class");
    expect(
      selectorScopeProblem(css({ window: { title: "Other" } }), "Orders"),
    ).toContain("title does not match");
  });
});

describe("cssString", () => {
  test("escapes quotes, backslashes and control characters", () => {
    expect(cssString("save")).toBe('"save"');
    expect(cssString('a"b')).toBe('"a\\"b"');
    expect(cssString("a\\b")).toBe('"a\\\\b"');
    expect(cssString("a\nb")).toBe('"a\\a b"');
    expect(cssString("a\u007fb")).toBe('"a\\7f b"');
  });
});

describe("plainCss", () => {
  test("prefixes css= and refuses a chain into other engines", () => {
    expect(plainCss(" #save ")).toBe("css=#save");
    expect(plainCss("div >> text=Save")).toBeNull();
    expect(plainCss("   ")).toBeNull();
  });
});
