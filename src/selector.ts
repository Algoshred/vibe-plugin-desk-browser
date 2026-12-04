/**
 * Desk contract v3 `selector` targets on the browser desk (P2-05b,
 * fluidgrids-specs `product/specs/rpa/contracts/desk-contract-v3.md`
 * section 4).
 *
 * A browser desk resolves `platform: "css"` selectors only. The path runs
 * from the page down to the element; each node becomes a Playwright locator
 * chained under the previous one:
 *
 * - `role` and `name`: `getByRole(role, { name, exact: true })`, Playwright's
 *   WAI-ARIA role and accessible-name engine, which the UI engine's web
 *   targets follow too. Hidden elements never match.
 * - `automationId`: the element's DOM `id` or its `data-testid`.
 * - `className`: every class token listed must be on the element.
 * - `css`: the CSS selector the phase 1 generator stored for the node; the
 *   element must match it as well.
 * - `index`: the 0-based position among the elements that match the node's
 *   other conditions under the previous node, in document order. This is
 *   what the SDK's reference desk (`createMemoryDeskBackend`) does: the
 *   position counts every match of the node, not each parent's separately.
 *
 * Every condition is exact (document 05 section 3.3): fuzzy, anchor and model
 * methods belong to the engine, and the desk never guesses. The main frame
 * only, as for snapshots.
 *
 * A browser desk has no applications, window classes or processes, so a
 * selector that names any of them never matches. `window.title` matches the
 * page title, exactly or with `*` and `?` wildcards (never a regular
 * expression).
 */
import type { DeskSelectorTarget } from "@vibecontrols/plugin-sdk/desk";
import type { Locator, Page } from "playwright-core";

/** The role names Playwright's `getByRole` accepts. */
type AriaRole = Parameters<Page["getByRole"]>[0];

/**
 * True when `text` matches `pattern`, where `*` stands for any run of
 * characters and `?` for exactly one. Linear-time matching without a regular
 * expression, so a long page title and a pattern with many stars cannot make
 * it backtrack.
 */
export function wildcardMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let resume = 0;
  while (t < text.length) {
    const c = pattern[p];
    if (c === "?" || (c !== undefined && c !== "*" && c === text[t])) {
      p++;
      t++;
    } else if (c === "*") {
      star = p++;
      resume = t;
    } else if (star !== -1) {
      p = star + 1;
      t = ++resume;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") p++;
  return p === pattern.length;
}

/** Whether a page title matches a selector's `window.title`. */
export function titleMatches(
  pattern: string,
  title: string,
  mode: "exact" | "wildcard" | undefined,
): boolean {
  return mode === "wildcard"
    ? wildcardMatch(pattern, title)
    : pattern === title;
}

/**
 * Why a selector cannot match anything on this page, or null when its scope
 * fits. Checked before any locator is built.
 */
export function selectorScopeProblem(
  target: DeskSelectorTarget,
  pageTitle: string,
): string | null {
  if (target.platform !== "css") {
    return `a browser desk resolves css selectors, not ${target.platform}`;
  }
  if (target.app !== undefined) {
    return "a browser desk has no applications; leave app out of a css selector";
  }
  const window = target.window;
  if (window?.class !== undefined || window?.processName !== undefined) {
    return "a browser desk has no window class or process; match the page by its title";
  }
  if (
    window?.title !== undefined &&
    !titleMatches(window.title, pageTitle, window.titleMatch)
  ) {
    return "the page title does not match the selector's window title";
  }
  return null;
}

/**
 * A CSS string literal for an attribute value: backslashes, quotes and
 * control characters are escaped, so a stored value cannot end the string.
 */
export function cssString(value: string): string {
  let out = '"';
  for (const ch of value) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"' || ch === "\\") out += `\\${ch}`;
    else if (code < 0x20 || code === 0x7f) out += `\\${code.toString(16)} `;
    else out += ch;
  }
  return `${out}"`;
}

/**
 * The stored CSS of a node, or null when it would leave CSS. Playwright reads
 * `>>` as a chain into its other selector engines (text, xpath, frames); a
 * stored selector stays plain CSS on the page it names.
 */
export function plainCss(css: string): string | null {
  const trimmed = css.trim();
  if (!trimmed || trimmed.includes(">>")) return null;
  return `css=${trimmed}`;
}

export class SelectorError extends Error {}

/** A WAI-ARIA or DPUB role name. */
const ROLE_NAME = /^[A-Za-z][A-Za-z-]{0,63}$/;

/** The Playwright locator for a css selector's path. Throws SelectorError for an unusable `css`. */
export function selectorLocator(
  page: Page,
  target: DeskSelectorTarget,
): Locator {
  let scope: Page | Locator = page;
  let current: Locator | null = null;
  for (const node of target.path) {
    // Playwright puts the role into its selector text unescaped, so only a
    // role name may pass (letters and hyphens, as WAI-ARIA and DPUB roles
    // are); anything else could chain into another selector engine.
    if (!ROLE_NAME.test(node.role)) {
      throw new SelectorError("a selector node's role is not a role name");
    }
    if (
      node.index !== undefined &&
      (!Number.isInteger(node.index) || node.index < 0)
    ) {
      throw new SelectorError("a selector node's index must be 0 or more");
    }
    // A checked role name from the wire; Playwright's role engine compares
    // it with the element's computed role, so an unknown role matches
    // nothing.
    const role = node.role as AriaRole;
    let next: Locator = scope.getByRole(
      role,
      node.name !== undefined ? { name: node.name, exact: true } : undefined,
    );
    if (node.automationId !== undefined) {
      const id = cssString(node.automationId);
      next = next.and(page.locator(`css=[id=${id}], [data-testid=${id}]`));
    }
    if (node.className !== undefined) {
      for (const token of node.className.split(/\s+/).filter(Boolean)) {
        next = next.and(page.locator(`css=[class~=${cssString(token)}]`));
      }
    }
    if (node.css !== undefined) {
      const css = plainCss(node.css);
      if (!css)
        throw new SelectorError(
          "the css of a selector node is empty or not plain CSS",
        );
      next = next.and(page.locator(css));
    }
    if (node.index !== undefined) next = next.nth(node.index);
    scope = next;
    current = next;
  }
  if (!current) throw new SelectorError("a selector needs at least one node");
  return current;
}
