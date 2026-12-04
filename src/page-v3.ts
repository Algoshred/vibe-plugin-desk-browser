/**
 * Desk contract v3 work done INSIDE the page (P2-05b): describing matched
 * elements as `DeskMatch`es, the `desk-tree-v1` snapshot, `get`, the state
 * the pattern actions need, and the `highlight` outline.
 *
 * `deskPageV3` is passed to `locator.evaluateAll`, so it must stay
 * self-contained: no imports at run time, no closures over module scope. Its
 * role and name rules are the same as the version 2 snapshot's
 * (`snapshot.ts`, `collectInPage`), copied because each in-page function is
 * serialised on its own.
 *
 * Refs follow the version 2 scheme: an attribute whose NAME is random
 * (`data-vc-<nonce>`) holds `e<n>`. `find` and the tree snapshot start a new
 * attribute and remove the previous one, so their refs replace every earlier
 * ref (contract section 5.1: "usable until the next snapshot or find"). A
 * highlight, a point target or the candidates of an ambiguous selector add
 * refs under the current attribute and keep the earlier ones.
 *
 * Limits are literals here (the function cannot read module constants): names
 * and class strings 256 characters (the selector string limit), value hints
 * 200, `get` text and values 20,000, `get` attributes 32 names of at most
 * 1,024 characters, 100,000 elements visited by a tree snapshot.
 *
 * Password values never leave the page: no `value` in a match or a tree
 * node, `get` answers null for them, and `attributes` leaves their `value`
 * out. Text read from the page is untrusted (document 26 DR11).
 */
import type {
  DeskBounds,
  DeskGetValue,
  DeskGetWhat,
  DeskMatch,
  DeskSelectorTarget,
  DeskTreeNode,
} from "@vibecontrols/plugin-sdk/desk";

/** The custom element a highlight draws in, under `<html>` and outside `<body>`. */
export const HIGHLIGHT_TAG = "vibe-desk-highlight";

/** What the pattern actions need to know about an element. */
export interface ElementState {
  tag: string;
  /** A password or one-time-code field: never filled with set_value, never read. */
  secret: boolean;
  /** Takes text: an input that types, a textarea or contenteditable. */
  editable: boolean;
  /** Checkbox, radio, switch or toggle button state. Null: no on/off state. */
  checked: "on" | "off" | null;
  radio: boolean;
  expanded: "expanded" | "collapsed" | null;
  /** A `<details>` or its `<summary>`: expanded through the `open` property. */
  details: boolean;
  /** A native `<select>`. */
  select: boolean;
  /** Enabled: not `disabled` and not `aria-disabled="true"`. */
  enabled: boolean;
  /** An `<option>` inside a native `<select>`. */
  nativeOption: boolean;
  /** `aria-controls` / `aria-owns` ids, where a combobox keeps its options. */
  controls: string[];
}

export type PageV3Args =
  | {
      op: "describe";
      attr: string;
      /** Removed from the whole page first (a new ref generation). */
      previousAttr: string | null;
      /** The number of the next ref to hand out. */
      start: number;
      max: number;
      /** The selector node's role, used when the element's own role is unknown. */
      roleHint: string | null;
      /** Build a stand-alone css selector for each match. */
      withSelector: boolean;
    }
  | {
      op: "tree";
      attr: string;
      previousAttr: string | null;
      maxNodes: number;
      /** Nodes deeper than this are left out (depth starts at 0). Null: no limit. */
      depth: number | null;
      /** The first element is the scope root itself (true) or the page body (false). */
      rooted: boolean;
    }
  | {
      op: "read";
      what: DeskGetWhat;
      attributes: string[] | null;
      /** The desk's current ref attribute, left out of `attributes`. */
      refAttr: string | null;
    }
  | { op: "state" }
  | {
      op: "option";
      /** The option to pick in a native `<select>`. */
      text: string;
      /** Match labels only (`select.item`); else values first, then labels. */
      labelOnly: boolean;
    }
  | { op: "highlight"; durationMs: number; tag: string };

export type PageV3Result =
  | { op: "describe"; matches: DeskMatch[]; next: number }
  | { op: "tree"; nodes: DeskTreeNode[]; truncated: boolean; next: number }
  | { op: "read"; value: DeskGetValue }
  | { op: "state"; state: ElementState | null }
  /** The chosen option's value; `matches` counts the options that fit. */
  | { op: "option"; value: string | null; matches: number }
  | { op: "highlight"; drawn: boolean };

/**
 * Runs INSIDE the page through `locator.evaluateAll`. Self-contained: see the
 * file comment.
 */
export function deskPageV3(
  elements: Element[],
  args: PageV3Args,
): PageV3Result {
  const SECRET_AUTOCOMPLETE = [
    "current-password",
    "new-password",
    "one-time-code",
    "cc-number",
    "cc-csc",
  ];
  const clip = (s: string, n: number) => {
    const t = s.replace(/\s+/g, " ").trim();
    return t.length > n ? `${t.slice(0, n - 1)}…` : t;
  };
  const tagOf = (el: Element) => el.tagName.toLowerCase();
  const isSecret = (el: Element): boolean => {
    if (tagOf(el) !== "input") return false;
    const field = el as HTMLInputElement;
    if ((field.type || "").toLowerCase() === "password") return true;
    const auto = (el.getAttribute("autocomplete") ?? "").toLowerCase();
    return SECRET_AUTOCOMPLETE.some((token) =>
      auto.split(/\s+/).includes(token),
    );
  };
  const visible = (el: Element): boolean => {
    const h = el as HTMLElement;
    const withCheck = h as HTMLElement & { checkVisibility?: () => boolean };
    if (
      typeof withCheck.checkVisibility === "function" &&
      !withCheck.checkVisibility()
    )
      return false;
    const r = h.getBoundingClientRect();
    return r.width > 0 && r.height > 0;
  };
  const textOf = (el: Element | null): string =>
    el ? ((el as HTMLElement).innerText ?? el.textContent ?? "") : "";
  const roleOf = (el: Element): string | null => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0] ?? null;
    const tag = tagOf(el);
    if (tag === "a" && el.hasAttribute("href")) return "link";
    if (tag === "button" || tag === "summary") return "button";
    if (tag === "select") return "combobox";
    if (tag === "textarea") return "textbox";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "img" && el.getAttribute("alt")) return "img";
    if (tag === "input") {
      const type = (el.getAttribute("type") ?? "text").toLowerCase();
      if (type === "hidden") return null;
      if (["button", "submit", "reset", "image"].includes(type))
        return "button";
      if (type === "checkbox") return "checkbox";
      if (type === "radio") return "radio";
      if (type === "range") return "slider";
      if (type === "search") return "searchbox";
      return "textbox";
    }
    if ((el as HTMLElement).isContentEditable) return "textbox";
    const tabindex = el.getAttribute("tabindex");
    if (tabindex !== null && Number(tabindex) >= 0) return "generic";
    return null;
  };
  const nameOf = (el: Element): string => {
    const label = el.getAttribute("aria-label");
    if (label) return label;
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const parts = labelledBy
        .split(/\s+/)
        .map((id) => textOf(document.getElementById(id)))
        .filter(Boolean);
      if (parts.length) return parts.join(" ");
    }
    const field = el as HTMLInputElement;
    if (field.labels && field.labels.length) {
      return Array.from(field.labels)
        .map((l) => textOf(l))
        .join(" ");
    }
    for (const a of ["placeholder", "alt", "title", "value"]) {
      const v = el.getAttribute(a);
      if (
        v &&
        !(
          a === "value" &&
          tagOf(el) === "input" &&
          field.type !== "submit" &&
          field.type !== "button"
        )
      )
        return v;
    }
    return textOf(el);
  };
  const boundsOf = (el: Element): DeskBounds => {
    const r = el.getBoundingClientRect();
    return {
      x: Math.round(r.x),
      y: Math.round(r.y),
      w: Math.round(r.width),
      h: Math.round(r.height),
    };
  };
  const enabledOf = (el: Element): boolean =>
    !(el as HTMLInputElement).disabled &&
    el.getAttribute("aria-disabled") !== "true";
  const automationIdOf = (el: Element): string | undefined => {
    const id = el.id || el.getAttribute("data-testid") || "";
    return id ? id.slice(0, 256) : undefined;
  };
  const valueHint = (el: Element): string | undefined => {
    const tag = tagOf(el);
    if (tag !== "input" && tag !== "textarea" && tag !== "select")
      return undefined;
    if (isSecret(el)) return undefined;
    const f = el as HTMLInputElement;
    const type = (f.type || "").toLowerCase();
    if (type === "checkbox" || type === "radio" || type === "hidden")
      return undefined;
    return f.value ? clip(f.value, 200) : undefined;
  };
  const checkedOf = (el: Element): "on" | "off" | null => {
    const tag = tagOf(el);
    if (tag === "input") {
      const f = el as HTMLInputElement;
      const type = (f.type || "").toLowerCase();
      if (type === "checkbox" || type === "radio")
        return f.checked ? "on" : "off";
    }
    for (const a of ["aria-checked", "aria-pressed"]) {
      const v = el.getAttribute(a);
      if (v === "true" || v === "mixed") return "on";
      if (v === "false") return "off";
    }
    return null;
  };
  const escapeCss = (value: string): string =>
    typeof CSS !== "undefined" && typeof CSS.escape === "function"
      ? CSS.escape(value)
      : value.replace(
          /[^a-zA-Z0-9_-]/g,
          (c) => `\\${c.charCodeAt(0).toString(16)} `,
        );
  const unique = (css: string, el: Element): boolean => {
    try {
      const found = document.querySelectorAll(css);
      return found.length === 1 && found[0] === el;
    } catch {
      return false;
    }
  };
  /** A css selector that finds `el` alone, or null. */
  const cssFor = (el: Element): string | null => {
    if (el.id) {
      const css = `#${escapeCss(el.id)}`;
      if (unique(css, el)) return css;
    }
    const testId = el.getAttribute("data-testid");
    if (testId) {
      const css = `[data-testid="${testId.replace(/["\\]/g, "\\$&")}"]`;
      if (unique(css, el)) return css;
    }
    const parts: string[] = [];
    let node: Element | null = el;
    for (let level = 0; node && level < 12; level++) {
      const tag = tagOf(node);
      if (tag === "body" || tag === "html") {
        parts.unshift(tag);
        break;
      }
      if (node !== el && node.id) {
        const anchor = `#${escapeCss(node.id)}`;
        if (unique(anchor, node)) {
          parts.unshift(anchor);
          break;
        }
      }
      let index = 1;
      for (
        let s = node.previousElementSibling;
        s;
        s = s.previousElementSibling
      ) {
        if (tagOf(s) === tag) index++;
      }
      parts.unshift(`${tag}:nth-of-type(${index})`);
      node = node.parentElement;
    }
    const css = parts.join(" > ");
    return css && unique(css, el) ? css : null;
  };
  const tag = (el: Element, attr: string, next: () => string): string => {
    const existing = el.getAttribute(attr);
    if (existing && /^e\d{1,6}$/.test(existing)) return existing;
    const ref = next();
    el.setAttribute(attr, ref);
    return ref;
  };
  const clearAttr = (attr: string | null, keep: string) => {
    if (!attr || attr === keep) return;
    for (const el of Array.from(document.querySelectorAll(`[${attr}]`))) {
      el.removeAttribute(attr);
    }
  };
  const matchOf = (
    el: Element,
    ref: string,
    roleHint: string | null,
  ): DeskMatch => {
    const match: DeskMatch = {
      ref,
      role: roleOf(el) ?? roleHint ?? "generic",
      enabled: enabledOf(el),
      visible: visible(el),
      bounds: boundsOf(el),
    };
    const name = clip(nameOf(el), 256);
    if (name) match.name = name;
    const automationId = automationIdOf(el);
    if (automationId) match.automationId = automationId;
    const className = clip(el.getAttribute("class") ?? "", 256);
    if (className) match.className = className;
    const value = valueHint(el);
    if (value !== undefined) match.value = value;
    return match;
  };

  switch (args.op) {
    case "describe": {
      clearAttr(args.previousAttr, args.attr);
      let n = args.start;
      const next = () => `e${n++}`;
      const matches: DeskMatch[] = [];
      for (const el of elements.slice(0, args.max)) {
        const match = matchOf(el, tag(el, args.attr, next), args.roleHint);
        if (args.withSelector) {
          const css = cssFor(el);
          if (css) {
            const node: DeskSelectorTarget["path"][number] = {
              role: match.role,
              css,
            };
            if (match.automationId) node.automationId = match.automationId;
            match.selector = { by: "selector", platform: "css", path: [node] };
          }
        }
        matches.push(match);
      }
      return { op: "describe", matches, next: n };
    }

    case "tree": {
      clearAttr(args.previousAttr, args.attr);
      let n = 1;
      const nodes: DeskTreeNode[] = [];
      let truncated = false;
      let visited = 0;
      const walk = (
        el: Element,
        depth: number,
        parentRef: string | undefined,
      ): void => {
        if (truncated) return;
        if (++visited > 100_000) {
          truncated = true;
          return;
        }
        const role = roleOf(el);
        let childDepth = depth;
        let childParent = parentRef;
        if (role && visible(el)) {
          if (args.depth === null || depth < args.depth) {
            if (nodes.length >= args.maxNodes) {
              truncated = true;
              return;
            }
            const ref = `e${n++}`;
            el.setAttribute(args.attr, ref);
            const node: DeskTreeNode = { ...matchOf(el, ref, null), depth };
            if (parentRef !== undefined) node.parentRef = parentRef;
            nodes.push(node);
            childParent = ref;
          }
          childDepth = depth + 1;
        }
        for (const child of Array.from(el.children))
          walk(child, childDepth, childParent);
      };
      const root = elements[0];
      if (root) {
        if (args.rooted) walk(root, 0, undefined);
        else
          for (const child of Array.from(root.children))
            walk(child, 0, undefined);
      }
      return { op: "tree", nodes, truncated, next: n };
    }

    case "read": {
      const el = elements[0];
      if (!el) return { op: "read", value: null };
      const secret = isSecret(el);
      const tagName = tagOf(el);
      const field = el as HTMLInputElement;
      switch (args.what) {
        case "text": {
          if (secret) return { op: "read", value: null };
          if (tagName === "input" || tagName === "textarea")
            return { op: "read", value: field.value.slice(0, 20_000) };
          return { op: "read", value: textOf(el).slice(0, 20_000) };
        }
        case "value": {
          if (secret) return { op: "read", value: null };
          const type = (field.type || "").toLowerCase();
          if (tagName === "input" && (type === "checkbox" || type === "radio"))
            return { op: "read", value: field.checked };
          if (
            tagName === "input" ||
            tagName === "textarea" ||
            tagName === "select"
          )
            return { op: "read", value: field.value.slice(0, 20_000) };
          if ((el as HTMLElement).isContentEditable)
            return { op: "read", value: textOf(el).slice(0, 20_000) };
          const now = el.getAttribute("aria-valuenow");
          if (now !== null && now !== "" && Number.isFinite(Number(now)))
            return { op: "read", value: Number(now) };
          const checked = checkedOf(el);
          return {
            op: "read",
            value: checked === null ? null : checked === "on",
          };
        }
        case "name":
          return { op: "read", value: clip(nameOf(el), 256) };
        case "bounds":
          return { op: "read", value: boundsOf(el) };
        case "state": {
          const state: Record<string, string> = {
            enabled: String(enabledOf(el)),
            visible: String(visible(el)),
            focused: String(document.activeElement === el),
          };
          const checked = checkedOf(el);
          if (checked !== null) state["checked"] = checked;
          const expanded = el.getAttribute("aria-expanded");
          if (expanded === "true" || expanded === "false")
            state["expanded"] = expanded;
          if (tagName === "details")
            state["expanded"] = String((el as HTMLDetailsElement).open);
          const selected = el.getAttribute("aria-selected");
          if (selected === "true" || selected === "false")
            state["selected"] = selected;
          if (tagName === "option")
            state["selected"] = String((el as HTMLOptionElement).selected);
          if (
            field.readOnly === true ||
            el.getAttribute("aria-readonly") === "true"
          )
            state["readonly"] = "true";
          return { op: "read", value: state };
        }
        case "attributes": {
          const out: Record<string, string> = {};
          const wanted = args.attributes;
          const names = wanted ?? el.getAttributeNames();
          let count = 0;
          for (const name of names) {
            if (count >= 32) break;
            const lower = name.toLowerCase();
            // The ref attribute is the desk's own; a secret field's value never leaves.
            if (args.refAttr !== null && lower === args.refAttr.toLowerCase())
              continue;
            if (secret && lower === "value") continue;
            const v = el.getAttribute(name);
            if (v === null) continue;
            out[name] = v.slice(0, 1_024);
            count++;
          }
          return { op: "read", value: out };
        }
      }
      return { op: "read", value: null };
    }

    case "state": {
      const el = elements[0];
      if (!el) return { op: "state", state: null };
      const tagName = tagOf(el);
      const field = el as HTMLInputElement;
      const type = (field.type || "").toLowerCase();
      const editable =
        (el as HTMLElement).isContentEditable ||
        tagName === "textarea" ||
        (tagName === "input" &&
          ![
            "button",
            "submit",
            "reset",
            "image",
            "checkbox",
            "radio",
            "file",
            "hidden",
            "range",
            "color",
          ].includes(type));
      const ariaExpanded = el.getAttribute("aria-expanded");
      const detailsEl =
        tagName === "details"
          ? (el as HTMLDetailsElement)
          : tagName === "summary" &&
              el.parentElement?.tagName.toLowerCase() === "details"
            ? (el.parentElement as HTMLDetailsElement)
            : null;
      const expanded =
        ariaExpanded === "true"
          ? "expanded"
          : ariaExpanded === "false"
            ? "collapsed"
            : detailsEl
              ? detailsEl.open
                ? "expanded"
                : "collapsed"
              : null;
      const controls = ["aria-controls", "aria-owns"]
        .flatMap((a) => (el.getAttribute(a) ?? "").split(/\s+/))
        .filter(Boolean)
        .slice(0, 8);
      return {
        op: "state",
        state: {
          tag: tagName,
          secret: isSecret(el),
          editable,
          checked: checkedOf(el),
          radio:
            (tagName === "input" && type === "radio") ||
            el.getAttribute("role") === "radio",
          expanded,
          details: detailsEl !== null,
          select: tagName === "select",
          enabled: enabledOf(el),
          nativeOption: tagName === "option" && el.closest("select") !== null,
          controls,
        },
      };
    }

    case "option": {
      const el = elements[0];
      if (!el || tagOf(el) !== "select")
        return { op: "option", value: null, matches: 0 };
      const options = Array.from((el as HTMLSelectElement).options);
      if (!args.labelOnly) {
        const byValue = options.filter((o) => o.value === args.text);
        if (byValue.length > 0)
          return { op: "option", value: byValue[0]?.value ?? null, matches: 1 };
      }
      const byLabel = options.filter(
        (o) => (o.getAttribute("label") || o.text).trim() === args.text,
      );
      const values = new Set(byLabel.map((o) => o.value));
      if (byLabel.length === 0 || values.size > 1)
        return { op: "option", value: null, matches: values.size };
      return { op: "option", value: byLabel[0]?.value ?? null, matches: 1 };
    }

    case "highlight": {
      const el = elements[0];
      if (!el) return { op: "highlight", drawn: false };
      for (const old of Array.from(document.getElementsByTagName(args.tag)))
        old.remove();
      const r = el.getBoundingClientRect();
      const host = document.createElement(args.tag);
      const shadow = host.attachShadow({ mode: "closed" });
      const box = document.createElement("div");
      // System colours, not raw ones: the outline follows the machine's theme.
      box.setAttribute(
        "style",
        [
          "position: fixed",
          `left: ${Math.round(r.left) - 3}px`,
          `top: ${Math.round(r.top) - 3}px`,
          `width: ${Math.round(r.width) + 6}px`,
          `height: ${Math.round(r.height) + 6}px`,
          "box-sizing: border-box",
          "border: 3px solid Highlight",
          "outline: 1px solid HighlightText",
          "pointer-events: none",
          "z-index: 2147483647",
        ].join("; "),
      );
      shadow.appendChild(box);
      document.documentElement.appendChild(host);
      setTimeout(() => host.remove(), args.durationMs);
      return { op: "highlight", drawn: true };
    }
  }
}
