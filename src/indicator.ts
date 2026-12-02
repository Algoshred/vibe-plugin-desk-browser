/**
 * The on-screen "Steward in control" indicator of the browser desk
 * (BOFF-16567, BOFF-17996).
 *
 * The desk meta (`vibe-plugin-desk`) calls `showIndicator(state)` on every
 * provider when a Steward session starts and `showIndicator(null)` when it
 * ends. Desktop providers draw an OS-level indicator; the browser desk draws
 * it inside the browser it drives, because that window is all the Steward
 * touches:
 *
 * - a frame around the page and a bar at the top that names the Steward;
 * - a "Stop Steward" button in the bar that presses the desk kill switch
 *   in-process, so the stop does not wait for a CLI to start.
 *
 * How it reaches the page. Two Playwright bindings are exposed on the
 * browser context: one returns what to show, the other presses stop. An init
 * script runs in every new document **before the page's own scripts**,
 * keeps private references to both bindings and deletes them from `window`,
 * so the website cannot read the Steward's name or press stop through them.
 * The indicator lives in a closed shadow root under `<html>`, outside
 * `<body>`, so it is not part of a desk snapshot or the page text. It is
 * built in the init script, before the page's scripts run, and every
 * built-in it uses later is kept from that moment, so a page that replaces
 * DOM or Promise methods cannot reach the shadow root or the Steward's name.
 * Stop acts only on a trusted (real) click.
 *
 * Limits. The page is untrusted: a hostile site can remove or cover the
 * element. The indicator is a convenience for the person at the machine; the
 * authoritative state stays in `vibe desk status` and `GET /api/desk/session`,
 * and the kill switch is also available from the CLI and the local API.
 */
import { randomBytes } from "node:crypto";

import type { BrowserContext, Page } from "playwright-core";

/** What the desk meta passes to `showIndicator`; null hides the indicator. */
export interface DeskIndicatorState {
  stewardId: string;
  stewardName: string;
  /** ISO time the session started. */
  since: string;
}

/** What the page draws. Text only: it is set with `textContent`. */
export interface IndicatorView {
  title: string;
  stopLabel: string;
  stoppingLabel: string;
}

/** Names the init script needs, random per browser launch. */
export interface IndicatorScriptArgs {
  stateBinding: string;
  stopBinding: string;
  refreshEvent: string;
}

export const INDICATOR_TEXT = {
  title: (name: string) => `Steward in control: ${name}`,
  stop: "Stop Steward",
  stopping: "Stopping…",
  /** Longest Steward name shown; longer names are cut with an ellipsis. */
  maxName: 60,
} as const;

/** The element name of the indicator's host, under `<html>`. */
export const INDICATOR_TAG = "vibe-desk-indicator";

export function indicatorView(
  state: DeskIndicatorState | null,
): IndicatorView | null {
  if (!state) return null;
  const raw = state.stewardName.trim() || state.stewardId;
  const name =
    raw.length > INDICATOR_TEXT.maxName
      ? `${raw.slice(0, INDICATOR_TEXT.maxName - 1)}…`
      : raw;
  return {
    title: INDICATOR_TEXT.title(name),
    stopLabel: INDICATOR_TEXT.stop,
    stoppingLabel: INDICATOR_TEXT.stopping,
  };
}

export function newIndicatorScriptArgs(): IndicatorScriptArgs {
  const id = () => randomBytes(9).toString("hex");
  return {
    stateBinding: `__vibeDeskState_${id()}`,
    stopBinding: `__vibeDeskStop_${id()}`,
    refreshEvent: `vibe-desk-indicator-${id()}`,
  };
}

/**
 * Runs inside the page (serialised by Playwright), once per document. It
 * must not reference anything outside its own body.
 */
export function indicatorInPage(args: IndicatorScriptArgs): void {
  const scope = window as unknown as Record<string, unknown>;
  const getState = scope[args.stateBinding];
  const pressStop = scope[args.stopBinding];
  // Hide the bindings from the page's own scripts. Done in every frame.
  try {
    delete scope[args.stateBinding];
    delete scope[args.stopBinding];
  } catch {
    /* a non-configurable property: leave it */
  }
  if (typeof getState !== "function" || typeof pressStop !== "function") return;
  if (window.top !== window) return;

  // This runs before the page's own scripts. Keep the built-ins the
  // indicator needs after that point, so a page that later replaces
  // `attachShadow`, `Promise.prototype.then`, the `textContent` setter or
  // similar sees neither the shadow root nor the Steward's name.
  const apply = Reflect.apply;
  const parse = JSON.parse;
  const then = Promise.prototype.then;
  const appendChild = Node.prototype.appendChild;
  const removeElement = Element.prototype.remove;
  const setText = Object.getOwnPropertyDescriptor(
    Node.prototype,
    "textContent",
  )?.set;
  const setDisabled = Object.getOwnPropertyDescriptor(
    HTMLButtonElement.prototype,
    "disabled",
  )?.set;
  const isConnected = Object.getOwnPropertyDescriptor(
    Node.prototype,
    "isConnected",
  )?.get;
  const documentElement = Object.getOwnPropertyDescriptor(
    Document.prototype,
    "documentElement",
  )?.get;
  if (!setText || !setDisabled || !isConnected || !documentElement) return;

  // The binding answers with JSON text (or null): a string resolves its
  // promise without the `then` lookup a page could hook on an object.
  const readState = getState as () => Promise<string | null>;
  const stop = pressStop as () => Promise<boolean>;
  const ignore = (): undefined => undefined;
  let current: IndicatorView | null = null;

  // Built now, before any page script can intercept its construction.
  const host = document.createElement("vibe-desk-indicator");
  // Inline !important wins over the page's own style sheets.
  host.style.setProperty("all", "initial", "important");
  host.style.setProperty("display", "block", "important");
  const root = host.attachShadow({ mode: "closed" });
  const title = document.createElement("span");
  const button = document.createElement("button");
  {
    const style = document.createElement("style");
    // CSS system colours: the page's colour scheme decides, nothing is
    // hard-coded.
    style.textContent = `
      :host { all: initial; }
      .frame { position: fixed; inset: 0; border: 3px solid Highlight;
        pointer-events: none; z-index: 2147483647; box-sizing: border-box; }
      .bar { position: fixed; top: 0; left: 50%; transform: translateX(-50%);
        display: flex; align-items: center; gap: 12px; padding: 4px 6px 4px 12px;
        background: Highlight; color: HighlightText; z-index: 2147483647;
        font: 600 13px/1.4 system-ui, sans-serif; border-radius: 0 0 8px 8px;
        pointer-events: auto; max-width: 90vw; box-sizing: border-box; }
      .title { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
      button { font: inherit; cursor: pointer; padding: 2px 10px;
        border-radius: 6px; border: 1px solid HighlightText;
        background: Canvas; color: CanvasText; }
      button:disabled { cursor: default; opacity: 0.7; }
    `;
    const frame = document.createElement("div");
    frame.className = "frame";
    const bar = document.createElement("div");
    bar.className = "bar";
    bar.setAttribute("role", "status");
    title.className = "title";
    button.type = "button";
    button.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      // Only a real click by the person: `isTrusted` cannot be forged by a
      // page script (a synthetic event or `button.click()` is untrusted).
      if (!event.isTrusted || !current) return;
      apply(setDisabled, button, [true]);
      apply(setText, button, [current.stoppingLabel]);
      apply(then, stop(), [ignore, ignore]);
    });
    bar.append(title, button);
    root.append(style, frame, bar);
  }

  const render = (raw: unknown) => {
    let view: IndicatorView | null = null;
    if (typeof raw === "string") {
      try {
        view = apply(parse, JSON, [raw]) as IndicatorView | null;
      } catch {
        view = null;
      }
    }
    current = view;
    if (!view) {
      apply(removeElement, host, []);
      return;
    }
    apply(setText, title, [view.title]);
    apply(setDisabled, button, [false]);
    apply(setText, button, [view.stopLabel]);
    // Re-attached on every refresh: a page that rewrites <html> drops it.
    if (!apply(isConnected, host, [])) {
      const html = apply(documentElement, document, []) as Element | null;
      if (html) apply(appendChild, html, [host]);
    }
  };

  const refresh = () => {
    apply(then, readState(), [render, ignore]);
  };
  document.addEventListener(args.refreshEvent, refresh);
  if (document.readyState === "loading")
    document.addEventListener("DOMContentLoaded", refresh, { once: true });
  else refresh();
}

/** Tells the indicator script in a page to read the state again. */
function dispatchRefresh(event: string): void {
  document.dispatchEvent(new Event(event));
}

export interface BrowserIndicatorOptions {
  /** Press the desk kill switch. Resolves true when it was pressed. */
  onStop: () => Promise<boolean> | boolean;
}

/**
 * Keeps the indicator state for one browser desk and pushes changes to its
 * pages. One instance per backend; `attach` is called once per launch.
 */
export class BrowserIndicator {
  private view: IndicatorView | null = null;
  private args: IndicatorScriptArgs | null = null;

  constructor(private readonly options: BrowserIndicatorOptions) {}

  get active(): boolean {
    return this.view !== null;
  }

  /** What the page shows now, or null. */
  get current(): IndicatorView | null {
    return this.view;
  }

  /** Install the bindings and the init script on a newly launched context. */
  async attach(context: BrowserContext): Promise<void> {
    const args = newIndicatorScriptArgs();
    await context.exposeBinding(args.stateBinding, () =>
      this.view ? JSON.stringify(this.view) : null,
    );
    await context.exposeBinding(args.stopBinding, () => this.stop());
    await context.addInitScript(indicatorInPage, args);
    this.args = args;
  }

  /**
   * Install the script on a page that was open before `attach` (the first
   * blank page of a persistent profile) and draw the current state. On a page
   * where the init script already ran this is a no-op apart from the refresh.
   */
  async adopt(page: Page): Promise<void> {
    const args = this.args;
    if (!args || page.isClosed()) return;
    if (page.url() === "about:blank") {
      await page.evaluate(indicatorInPage, args).catch(() => undefined);
    }
    await this.refresh(page);
  }

  /** Update the state; pages redraw on their next refresh. */
  set(state: DeskIndicatorState | null): void {
    this.view = indicatorView(state);
  }

  /** Ask one page to redraw from the current state. Never throws. */
  async refresh(page: Page): Promise<void> {
    const args = this.args;
    if (!args || page.isClosed()) return;
    await page
      .evaluate(dispatchRefresh, args.refreshEvent)
      .catch(() => undefined);
  }

  /** The browser closed: a new launch installs new bindings. */
  detach(): void {
    this.args = null;
  }

  private async stop(): Promise<boolean> {
    if (!this.view) return false;
    try {
      return await this.options.onStop();
    } catch {
      return false;
    }
  }
}
