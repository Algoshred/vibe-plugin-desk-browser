/**
 * The browser desk backend (BOFF-16562): one persistent Chromium profile,
 * one page per desk id, driven by Playwright behind the common desk
 * contract (`@vibecontrols/plugin-sdk/desk`).
 *
 * The `vibe-plugin-desk` meta wraps this backend in the SDK desk guard, so
 * fencing, idempotency, timeouts, `UNTRUSTED` provenance, local consent and
 * the kill switch are not handled here. What this backend adds:
 *
 * - the URL guard (`url-guard.ts`) on every navigation, on the final URL
 *   after redirects, and on every request the page makes;
 * - refs from the last `snapshot`, re-resolved before each action;
 * - `secret_fill`: the page origin must equal `expectedOrigin` exactly, the
 *   value comes from a `desk-secret` provider, goes straight into the field,
 *   and never appears in a result, error, log or screenshot;
 * - screenshots mask every password field;
 * - the "Steward in control" indicator inside the browser, with a Stop
 *   button that presses the desk kill switch (`indicator.ts`);
 * - when an action is aborted (the kill switch, or the caller gave up), the
 *   page stops loading, so a navigation in flight does not finish;
 * - desk contract v3 (P2-05b): `selector` targets with `platform: "css"`
 *   (`selector.ts`), `find`, `get`, the pattern actions `invoke`,
 *   `set_value`, `toggle`, `select` and `expand`, `highlight`, `snapshot`
 *   options (the `desk-tree-v1` format) and `capabilities()`. The window
 *   actions (`list_windows`, `open_app`, `close_app`, `window_state`) are not
 *   implemented: a browser desk has no applications.
 *
 * The version 2 actions keep their results and messages byte for byte when
 * they get a version 2 target (`ref`, `point`, `window`): the desk meta of
 * today wraps this backend in a guard that passes results through unchanged.
 * Only a v3 action or a v3 target can answer `error.detail` or a v3 code,
 * and neither can reach this backend through a version 2 meta.
 *
 * Chromium runs with its sandbox on. `sandbox: false` turns it off, for a
 * host that cannot run it (some containers); the plugin reads that from the
 * `desk-browser.sandbox` setting.
 *
 * Downloads and service workers are off: a desk does not save files through
 * the browser (file actions go through the workspace folder), and a service
 * worker could fetch around the request guard.
 */
import { mkdir } from "node:fs/promises";

import type {
  DeskAction,
  DeskActionType,
  DeskBackend,
  DeskBackendResult,
  DeskErrorCode,
  DeskMatch,
  DeskProviderCapabilities,
  DeskSelectorTarget,
  DeskSnapshotOptions,
  DeskTarget,
  DeskTargetKind,
  DeskTreeSnapshot,
  DeskWindow,
} from "@vibecontrols/plugin-sdk/desk";
import {
  chromium,
  type BrowserContext,
  type Frame,
  type Locator,
  type Page,
  type Request,
  type Response,
} from "playwright-core";

import { BrowserIndicator, type DeskIndicatorState } from "./indicator.js";
import {
  deskPageV3,
  type ElementState,
  HIGHLIGHT_TAG,
  type PageV3Args,
  type PageV3Result,
} from "./page-v3.js";
import {
  cssString,
  SelectorError,
  selectorLocator,
  selectorScopeProblem,
  titleMatches,
} from "./selector.js";
import {
  collectInPage,
  newRefAttribute,
  type PageSnapshot,
  refSelector,
  SNAPSHOT_LIMITS,
} from "./snapshot.js";
import {
  checkNavigation,
  GuardError,
  type GuardOptions,
  quickBlockReason,
} from "./url-guard.js";

/** Provider type a secret store registers under to serve `secret_fill`. */
export const DESK_SECRET_PROVIDER_TYPE = "desk-secret";

/**
 * Resolves a `secretRef` to the value to type. Returning null refuses the
 * fill. Implementations decide whether `origin` may receive that secret.
 */
export interface DeskSecretResolver {
  resolve(
    secretRef: string,
    request: { origin: string; deskId: string },
  ): Promise<string | null>;
}

export const BROWSER_ACTIONS = [
  "screenshot",
  "snapshot",
  "click",
  "type",
  "secret_fill",
  "key",
  "scroll",
  "navigate",
] as const satisfies readonly DeskActionType[];

/** The desk contract v3 actions a browser desk adds (P2-05b). */
export const BROWSER_V3_ACTIONS = [
  "find",
  "get",
  "invoke",
  "set_value",
  "toggle",
  "select",
  "expand",
  "highlight",
] as const satisfies readonly DeskActionType[];

/**
 * Target kinds a browser desk takes. `window` stays listed so that a version
 * 2 caller who sends one keeps today's answer (`TARGET_NOT_FOUND`, "a
 * browser desk has no windows") instead of a routing refusal.
 */
export const BROWSER_TARGET_KINDS = [
  "ref",
  "point",
  "window",
  "selector",
] as const satisfies readonly DeskTargetKind[];

export const BROWSER_LIMITS = {
  viewport: { width: 1280, height: 800 },
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 10_000,
  /**
   * BOFF-17531: right after a cold start Chromium can answer the first
   * screenshot with "Unable to capture screenshot". It is retried this many
   * times, waiting `screenshotBackoffMs` times the attempt number between
   * tries.
   */
  screenshotRetries: 3,
  screenshotBackoffMs: 250,
  /**
   * Without the Navigation API (older browsers), how long a pattern action
   * waits for a navigation it may have started.
   */
  activationNavigationWaitMs: 250,
  /**
   * After a click that starts a navigation to another document, how long to
   * wait for its document request before deciding the page cancelled it.
   */
  navigationStartWaitMs: 1_000,
  /** Candidates listed when a target matches more than one element. */
  maxCandidates: 5,
} as const;

/** Chromium's answer when a fresh page cannot be captured yet (BOFF-17531). */
const SCREENSHOT_NOT_READY = /Unable to capture screenshot/i;

export interface LaunchOptions {
  headless: boolean;
  executablePath?: string;
  channel?: string;
  proxy?: string;
  /** Proxy sign-in (a cloud desk's id and egress token). Only with `proxy`. */
  proxyCredentials?: ProxyCredentials;
  /** Chromium's sandbox. On unless this is false. */
  sandbox?: boolean;
}

export interface ProxyCredentials {
  username: string;
  password: string;
}

/**
 * Where the proxy credentials come from. Read at every launch and checked
 * before every action: when `version` changes (a renewed egress token), the
 * browser restarts with the new credentials and each desk's page is reopened
 * at its last address. The profile (cookies, storage) is kept.
 */
export interface ProxyCredentialSource {
  read(): Promise<{ credentials: ProxyCredentials; version: string }>;
}

export type Launcher = (
  profileFolder: string,
  options: LaunchOptions,
) => Promise<BrowserContext>;

/** The Playwright options `defaultLauncher` starts the browser with. */
export function persistentContextOptions(options: LaunchOptions) {
  return {
    headless: options.headless,
    // Playwright turns Chromium's sandbox off by default. A browser an AI
    // agent drives across arbitrary sites on a person's machine keeps it.
    chromiumSandbox: options.sandbox !== false,
    ...(options.executablePath
      ? { executablePath: options.executablePath }
      : {}),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.proxy
      ? {
          proxy: {
            server: options.proxy,
            ...(options.proxyCredentials ?? {}),
          },
        }
      : {}),
    viewport: BROWSER_LIMITS.viewport,
    acceptDownloads: false,
    serviceWorkers: "block" as const,
  };
}

export const defaultLauncher: Launcher = (profileFolder, options) =>
  chromium.launchPersistentContext(
    profileFolder,
    persistentContextOptions(options),
  );

/**
 * Chromium's own words when it cannot start its sandbox. The launch error is
 * then reported with the setting that turns the sandbox off.
 */
const SANDBOX_FAILURE =
  /no usable sandbox|setuid sandbox|zygote_host|namespace sandbox|--no-sandbox/i;

export interface BrowserDeskOptions extends LaunchOptions {
  /** Persistent profile folder (cookies, storage). Created with mode 0700. */
  profileFolder: string;
  guard?: GuardOptions;
  /** Looked up on every `secret_fill`, so a store installed later is used. */
  secrets?: () => DeskSecretResolver | undefined;
  launch?: Launcher;
  /** Proxy sign-in, read fresh at each launch. Used only with `proxy`. */
  readProxyCredentials?: ProxyCredentialSource;
  /**
   * The indicator's Stop button: press the desk kill switch. Resolves true
   * when it was pressed. Without it, Stop closes the browser.
   */
  onStop?: () => Promise<boolean> | boolean;
}

interface DeskPage {
  page: Page;
  refAttr: string | null;
  /** The number of the next ref under `refAttr`. */
  nextRef: number;
}

type Resolved =
  | { kind: "locator"; locator: Locator }
  | { kind: "point"; x: number; y: number };

const fail = (
  code: DeskErrorCode,
  message: string,
  detail?: Record<string, unknown>,
): DeskBackendResult => ({
  ok: false,
  error: detail ? { code, message, detail } : { code, message },
});

class ActionError extends Error {
  constructor(
    readonly code: DeskErrorCode,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Throw when the caller's signal fired (the kill switch, the person taking
 * control, or the caller giving up). Called right before every call that sends
 * input to the page, so an action resolving its target when it was stopped
 * never clicks, types or selects afterwards (BOFF-18393).
 */
function stopIfAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new ActionError(
      "TIMEOUT",
      "the action was stopped before it sent input",
    );
  }
}

/** True for a `snapshot` that asks for the v3 tree (any option given). */
function hasSnapshotOptions(action: DeskSnapshotOptions): boolean {
  return (
    action.scope !== undefined ||
    action.depth !== undefined ||
    action.attributes !== undefined ||
    action.maxNodes !== undefined
  );
}

const V3_ACTION_SET: ReadonlySet<DeskActionType> = new Set(BROWSER_V3_ACTIONS);

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Contract defaults and limits (sections 5 and 13). The SDK validators
 * enforce the limits on the wire; they are applied here again so that a
 * caller that skips validation still gets bounded work.
 */
const DEFAULT_FIND_MAX = 10;
const MAX_FIND = 50;
const DEFAULT_TREE_NODES = 2_000;
const MAX_TREE_NODES = 5_000;
const MAX_TREE_DEPTH = 64;
const DEFAULT_HIGHLIGHT_MS = 1_000;
const MAX_HIGHLIGHT_MS = 3_000;

/**
 * Follows the main frame's navigation from before an activation to after
 * it. Listeners are attached first, so a request sent while the click still
 * runs is not missed.
 */
interface NavigationWatch {
  /**
   * Resolves when no main-document request started within `startMs`, or when
   * the one that started has committed (the frame navigated, an error page
   * included), failed (a redirect the request guard refused) or was answered
   * 204 or 205 (no new document); at most the navigation timeout, and at once
   * when `signal` aborts.
   */
  settled(startMs: number, signal: AbortSignal): Promise<void>;
  dispose(): void;
}

function watchNavigation(page: Page): NavigationWatch {
  const main = page.mainFrame();
  const isMainDocument = (request: Request) =>
    request.isNavigationRequest() && request.frame() === main;
  let started = false;
  let ended = false;
  const wakers = new Set<() => void>();
  const wake = () => {
    for (const w of wakers) w();
  };
  const onRequest = (request: Request) => {
    if (isMainDocument(request)) {
      started = true;
      wake();
    }
  };
  const onFrame = (frame: Frame) => {
    if (frame === main && started) {
      ended = true;
      wake();
    }
  };
  const onFailed = (request: Request) => {
    if (isMainDocument(request)) {
      ended = true;
      wake();
    }
  };
  const onResponse = (response: Response) => {
    if (
      isMainDocument(response.request()) &&
      (response.status() === 204 || response.status() === 205)
    ) {
      ended = true;
      wake();
    }
  };
  page.on("request", onRequest);
  page.on("framenavigated", onFrame);
  page.on("requestfailed", onFailed);
  page.on("response", onResponse);

  /** Wait until `done()` holds, `ms` passes or `signal` aborts. */
  const until = (done: () => boolean, ms: number, signal: AbortSignal) =>
    new Promise<void>((resolve) => {
      if (done() || signal.aborted) return resolve();
      const finish = () => {
        clearTimeout(timer);
        wakers.delete(check);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      const check = () => {
        if (done()) finish();
      };
      const timer = setTimeout(finish, ms);
      wakers.add(check);
      signal.addEventListener("abort", finish, { once: true });
    });

  return {
    async settled(startMs, signal) {
      await until(() => started, startMs, signal);
      if (!started) return;
      await until(() => ended, BROWSER_LIMITS.navigationTimeoutMs, signal);
    },
    dispose() {
      page.off("request", onRequest);
      page.off("framenavigated", onFrame);
      page.off("requestfailed", onFailed);
      page.off("response", onResponse);
      wake();
      wakers.clear();
    },
  };
}

/**
 * A selector written for another accessibility interface is a request this
 * desk cannot serve at all, not a missing element. The guard refuses it
 * first (`selectorPlatforms`); this covers a caller without the guard.
 */
function refuseOtherPlatform(target: DeskSelectorTarget): void {
  if (target.platform !== "css") {
    throw new ActionError(
      "UNSUPPORTED_ON_DESK",
      `a browser desk resolves css selectors, not ${target.platform}`,
    );
  }
}

const clamp = (value: number, low: number, high: number) =>
  Number.isFinite(value)
    ? Math.min(Math.max(Math.trunc(value), low), high)
    : low;

/** First line of a Playwright error, without its call log. */
function shortMessage(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return (text.split("\n")[0] ?? "browser action failed").slice(0, 200);
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && err.name === "TimeoutError";
}

export class BrowserDeskBackend implements DeskBackend {
  readonly kind = "browser";
  readonly actions: readonly DeskActionType[] = [
    ...BROWSER_ACTIONS,
    ...BROWSER_V3_ACTIONS,
  ];

  private contextPromise: Promise<BrowserContext> | null = null;
  private readonly desks = new Map<string, DeskPage>();
  private closed = false;
  /** Version of the proxy credentials the running browser signed in with. */
  private credentialVersion: string | null = null;
  /** Pages to reopen after a restart for new proxy credentials. */
  private readonly reopen = new Map<string, string>();
  /** Bumped per launch and per replacement, so a stale close event is ignored. */
  private generation = 0;
  private readonly indicator: BrowserIndicator;

  constructor(private readonly options: BrowserDeskOptions) {
    this.indicator = new BrowserIndicator({
      onStop: () => this.pressStop(),
    });
  }

  /**
   * Desk safety hook (`vibe-plugin-desk`): show the "Steward in control"
   * indicator in every desk page, or hide it with null. Never throws.
   */
  showIndicator(state: DeskIndicatorState | null): void {
    this.indicator.set(state);
    for (const desk of this.desks.values()) {
      void this.indicator.refresh(desk.page);
    }
  }

  /** Desk contract v3 section 6: what this provider implements. */
  capabilities(): DeskProviderCapabilities {
    return {
      actions: [...this.actions],
      targetKinds: [...BROWSER_TARGET_KINDS],
      selectorPlatforms: ["css"],
    };
  }

  /** What the indicator shows now, or null. */
  get indicatorText(): string | null {
    return this.indicator.current?.title ?? null;
  }

  async act(
    action: DeskAction,
    context: { deskId: string; signal: AbortSignal },
  ): Promise<DeskBackendResult> {
    if (this.closed) return fail("DESK_OFFLINE", "the browser desk is stopped");
    let stopOnAbort: (() => void) | null = null;
    try {
      await this.renewProxyCredentials();
      const desk = await this.deskPage(context.deskId);
      // Already stopped (the kill switch pressed while the browser started).
      if (context.signal.aborted)
        return fail("TIMEOUT", "the action was stopped before it ran");
      // The kill switch (or the caller giving up) aborts the signal: stop the
      // page loading at once, so a navigation in flight does not complete.
      const page = desk.page;
      stopOnAbort = () => {
        void this.stopLoading(page);
      };
      context.signal.addEventListener("abort", stopOnAbort, { once: true });
      if (this.indicator.active) await this.indicator.refresh(page);
      // The refresh awaits the page: the kill switch may have been pressed
      // meanwhile. Check again so no input starts after Stop.
      if (context.signal.aborted)
        return fail("TIMEOUT", "the action was stopped before it ran");
      return await this.run(desk, action, context.deskId, context.signal);
    } catch (err) {
      if (err instanceof ActionError)
        return fail(err.code, err.message, err.detail);
      // A Playwright action cancelled by the stop signal (BOFF-18393).
      if (context.signal.aborted)
        return fail("TIMEOUT", "the action was stopped before it sent input");
      if (isTimeout(err)) return fail("TIMEOUT", shortMessage(err));
      // Never echo a secret_fill error: Playwright messages can include input.
      if (action.type === "secret_fill")
        return fail("DESK_OFFLINE", "secret fill failed");
      return fail("DESK_OFFLINE", shortMessage(err));
    } finally {
      if (stopOnAbort) context.signal.removeEventListener("abort", stopOnAbort);
    }
  }

  /**
   * Stop the page loading, like the browser's Stop button. Uses the DevTools
   * protocol, which works while a navigation is pending; falls back to
   * `window.stop()`. Never throws.
   */
  private async stopLoading(page: Page): Promise<void> {
    if (page.isClosed()) return;
    try {
      const session = await page.context().newCDPSession(page);
      try {
        await session.send("Page.stopLoading");
      } finally {
        await session.detach().catch(() => undefined);
      }
    } catch {
      await page.evaluate(() => window.stop()).catch(() => undefined);
    }
  }

  /** The indicator's Stop button. */
  private async pressStop(): Promise<boolean> {
    for (const desk of this.desks.values()) void this.stopLoading(desk.page);
    if (this.options.onStop) return this.options.onStop();
    // No desk meta to tell: stop everything here. The next action relaunches.
    await this.closeBrowser();
    return true;
  }

  private async closeBrowser(): Promise<void> {
    const pending = this.contextPromise;
    this.generation++;
    this.contextPromise = null;
    this.credentialVersion = null;
    this.desks.clear();
    this.indicator.detach();
    if (!pending) return;
    try {
      await (await pending).close();
    } catch {
      /* already gone */
    }
  }

  /** Close the browser. Safe to call twice; later actions are refused. */
  async close(): Promise<void> {
    this.closed = true;
    const pending = this.contextPromise;
    this.contextPromise = null;
    this.desks.clear();
    this.indicator.detach();
    if (!pending) return;
    try {
      const context = await pending;
      await context.close();
    } catch {
      /* the browser never started or is already gone */
    }
  }

  // -------------------------------------------------------------------------

  private context(): Promise<BrowserContext> {
    if (!this.contextPromise) {
      this.contextPromise = this.launchContext().catch((err: unknown) => {
        this.contextPromise = null;
        throw err;
      });
    }
    return this.contextPromise;
  }

  private async proxyCredentials(): Promise<
    { credentials: ProxyCredentials; version: string } | undefined
  > {
    const source = this.options.proxy
      ? this.options.readProxyCredentials
      : undefined;
    if (!source) return undefined;
    try {
      return await source.read();
    } catch {
      // Never the reason: it could quote the credential file.
      throw new ActionError(
        "DESK_OFFLINE",
        "the egress proxy credentials are unavailable",
      );
    }
  }

  /**
   * Restart the browser when the proxy credentials changed since it started
   * (a renewed egress token), remembering each desk's page to reopen.
   */
  private async renewProxyCredentials(): Promise<void> {
    if (!this.contextPromise || this.credentialVersion === null) return;
    const current = await this.proxyCredentials();
    if (!current || current.version === this.credentialVersion) return;
    for (const [deskId, desk] of this.desks) {
      const url = desk.page.isClosed() ? "" : desk.page.url();
      if (/^https?:/i.test(url)) this.reopen.set(deskId, url);
    }
    await this.closeBrowser();
  }

  private async launchContext(): Promise<BrowserContext> {
    await mkdir(this.options.profileFolder, { recursive: true, mode: 0o700 });
    const launch = this.options.launch ?? defaultLauncher;
    const credentials = await this.proxyCredentials();
    let context: BrowserContext;
    try {
      context = await launch(this.options.profileFolder, {
        headless: this.options.headless,
        executablePath: this.options.executablePath,
        channel: this.options.channel,
        proxy: this.options.proxy,
        sandbox: this.options.sandbox,
        ...(credentials ? { proxyCredentials: credentials.credentials } : {}),
      });
    } catch (err) {
      if (this.options.sandbox !== false && SANDBOX_FAILURE.test(String(err))) {
        throw new ActionError(
          "DESK_OFFLINE",
          "Chromium could not start its sandbox on this machine; set desk-browser.sandbox to off only where the platform cannot run it",
        );
      }
      throw err;
    }
    this.credentialVersion = credentials?.version ?? "";
    context.setDefaultTimeout(BROWSER_LIMITS.actionTimeoutMs);
    context.setDefaultNavigationTimeout(BROWSER_LIMITS.navigationTimeoutMs);
    await context.route("**/*", async (route) => {
      const reason = quickBlockReason(
        route.request().url(),
        this.options.guard,
      );
      if (reason) await route.abort("blockedbyclient");
      else await route.continue();
    });
    await this.indicator.attach(context);
    // A crashed or closed browser is relaunched on the next action.
    const generation = ++this.generation;
    context.on("close", () => {
      // A browser replaced for new credentials closing late changes nothing.
      if (generation !== this.generation) return;
      this.contextPromise = null;
      this.credentialVersion = null;
      this.desks.clear();
      this.indicator.detach();
    });
    return context;
  }

  private async deskPage(deskId: string): Promise<DeskPage> {
    const existing = this.desks.get(deskId);
    if (existing && !existing.page.isClosed()) return existing;
    const context = await this.context();
    const taken = new Set([...this.desks.values()].map((d) => d.page));
    const spare = context.pages().find((p) => !p.isClosed() && !taken.has(p));
    const page = spare ?? (await context.newPage());
    const desk: DeskPage = { page, refAttr: null, nextRef: 1 };
    this.desks.set(deskId, desk);
    page.on("close", () => {
      if (this.desks.get(deskId)?.page === page) this.desks.delete(deskId);
    });
    await this.indicator.adopt(page);
    const url = this.reopen.get(deskId);
    this.reopen.delete(deskId);
    if (url) await this.reopenPage(page, url);
    return desk;
  }

  private async resolve(desk: DeskPage, target: DeskTarget): Promise<Resolved> {
    if (target.by === "point") {
      const { width, height } = BROWSER_LIMITS.viewport;
      if (
        target.x < 0 ||
        target.y < 0 ||
        target.x >= width ||
        target.y >= height
      ) {
        throw new ActionError(
          "TARGET_NOT_FOUND",
          `point ${target.x},${target.y} is outside the ${width}x${height} page`,
        );
      }
      return { kind: "point", x: target.x, y: target.y };
    }
    if (target.by === "window") {
      throw new ActionError(
        "TARGET_NOT_FOUND",
        "a browser desk has no windows; use a ref or a point",
      );
    }
    if (target.by === "selector") {
      return {
        kind: "locator",
        locator: await this.resolveSelector(desk, target),
      };
    }
    if (target.by !== "ref") {
      throw new ActionError(
        "UNSUPPORTED_ON_DESK",
        `a browser desk cannot resolve a ${target.by} target`,
      );
    }
    const selector = desk.refAttr
      ? refSelector(desk.refAttr, target.ref)
      : null;
    if (!selector) {
      throw new ActionError(
        "TARGET_NOT_FOUND",
        `ref ${target.ref} is unknown; take a snapshot first`,
      );
    }
    const locator = desk.page.locator(selector);
    const count = await locator.count();
    if (count !== 1 || !(await locator.isVisible())) {
      throw new ActionError(
        "TARGET_NOT_FOUND",
        `ref ${target.ref} is no longer on the page; take a new snapshot`,
      );
    }
    return { kind: "locator", locator };
  }

  // ---- desk contract v3 (P2-05b) -------------------------------------------

  /** Run the in-page v3 helper over every element a locator matches. */
  private pageOp(locator: Locator, args: PageV3Args): Promise<PageV3Result> {
    return locator.evaluateAll(deskPageV3, args);
  }

  /** Describe elements as matches, handing out refs (see `page-v3.ts`). */
  private async describe(
    desk: DeskPage,
    locator: Locator,
    options: {
      fresh: boolean;
      max: number;
      roleHint?: string | null;
      withSelector?: boolean;
    },
  ): Promise<DeskMatch[]> {
    const fresh = options.fresh || desk.refAttr === null;
    const attr = fresh
      ? newRefAttribute()
      : (desk.refAttr ?? newRefAttribute());
    const result = await this.pageOp(locator, {
      op: "describe",
      attr,
      previousAttr: fresh ? desk.refAttr : null,
      start: fresh ? 1 : desk.nextRef,
      max: options.max,
      roleHint: options.roleHint ?? null,
      withSelector: options.withSelector ?? false,
    });
    if (result.op !== "describe") return [];
    desk.refAttr = attr;
    desk.nextRef = result.next;
    return result.matches;
  }

  /**
   * Resolve a css selector to exactly one element. Zero or several matches
   * are `TARGET_NOT_FOUND` with `detail.matches`, and the candidates (up to
   * five) when there are several (contract section 4). Nothing is acted on.
   */
  private async resolveSelector(
    desk: DeskPage,
    target: DeskSelectorTarget,
  ): Promise<Locator> {
    refuseOtherPlatform(target);
    const problem = selectorScopeProblem(target, await desk.page.title());
    if (problem)
      throw new ActionError("TARGET_NOT_FOUND", problem, { matches: 0 });
    const locator = this.selectorLocatorOrThrow(desk.page, target);
    const count = await this.countOrThrow(locator);
    if (count === 1) return locator;
    if (count === 0) {
      throw new ActionError(
        "TARGET_NOT_FOUND",
        "no element on the page matches the selector",
        { matches: 0 },
      );
    }
    const candidates = await this.describe(desk, locator, {
      fresh: false,
      max: BROWSER_LIMITS.maxCandidates,
      roleHint: target.path[target.path.length - 1]?.role ?? null,
    });
    throw new ActionError(
      "TARGET_NOT_FOUND",
      `${count} elements on the page match the selector`,
      { matches: count, candidates },
    );
  }

  private selectorLocatorOrThrow(
    page: Page,
    target: DeskSelectorTarget,
  ): Locator {
    try {
      return selectorLocator(page, target);
    } catch (err) {
      if (err instanceof SelectorError)
        throw new ActionError("TARGET_NOT_FOUND", err.message, { matches: 0 });
      throw err;
    }
  }

  /** `locator.count()`, with an invalid stored css reported as not found. */
  private async countOrThrow(locator: Locator): Promise<number> {
    try {
      return await locator.count();
    } catch (err) {
      if (isTimeout(err)) throw err;
      throw new ActionError(
        "TARGET_NOT_FOUND",
        `the selector cannot be used: ${shortMessage(err)}`,
        { matches: 0 },
      );
    }
  }

  /**
   * One element for a v3 action: a ref, a selector or the element at a point.
   * Unlike the version 2 resolution, every refusal carries `detail.matches`.
   */
  private async resolveElement(
    desk: DeskPage,
    target: DeskTarget,
  ): Promise<Locator> {
    switch (target.by) {
      case "selector":
        return this.resolveSelector(desk, target);
      case "ref": {
        const selector = desk.refAttr
          ? refSelector(desk.refAttr, target.ref)
          : null;
        if (!selector) {
          throw new ActionError(
            "TARGET_NOT_FOUND",
            `ref ${target.ref} is unknown; take a snapshot or find first`,
            { matches: 0 },
          );
        }
        const locator = desk.page.locator(selector);
        if ((await locator.count()) !== 1 || !(await locator.isVisible())) {
          throw new ActionError(
            "TARGET_NOT_FOUND",
            `ref ${target.ref} is no longer on the page; take a new snapshot`,
            { matches: 0 },
          );
        }
        return locator;
      }
      case "point": {
        const resolved = await this.resolve(desk, target).catch(
          (err: unknown) => {
            if (err instanceof ActionError && !err.detail)
              throw new ActionError(err.code, err.message, { matches: 0 });
            throw err;
          },
        );
        if (resolved.kind !== "point") return resolved.locator;
        return this.elementAtPoint(desk, resolved.x, resolved.y);
      }
      case "window":
        throw new ActionError(
          "TARGET_NOT_FOUND",
          "a browser desk has no windows; use a ref, a point or a selector",
          { matches: 0 },
        );
      default:
        throw new ActionError(
          "UNSUPPORTED_ON_DESK",
          `a browser desk cannot resolve a ${target.by} target`,
        );
    }
  }

  /** The element under a page point, given a ref so a locator can reach it. */
  private async elementAtPoint(
    desk: DeskPage,
    x: number,
    y: number,
  ): Promise<Locator> {
    if (desk.refAttr === null) {
      desk.refAttr = newRefAttribute();
      desk.nextRef = 1;
    }
    const attr = desk.refAttr;
    const ref = await desk.page.evaluate(
      (args: { x: number; y: number; attr: string; next: number }) => {
        const el = document.elementFromPoint(args.x, args.y);
        if (!el || el === document.documentElement || el === document.body)
          return null;
        const existing = el.getAttribute(args.attr);
        if (existing && /^e\d{1,6}$/.test(existing)) return existing;
        const value = `e${args.next}`;
        el.setAttribute(args.attr, value);
        return value;
      },
      { x, y, attr, next: desk.nextRef },
    );
    const selector = ref ? refSelector(attr, ref) : null;
    if (!selector) {
      throw new ActionError("TARGET_NOT_FOUND", `no element at ${x},${y}`, {
        matches: 0,
      });
    }
    if (ref === `e${desk.nextRef}`) desk.nextRef++;
    return desk.page.locator(selector);
  }

  private async elementState(locator: Locator): Promise<ElementState> {
    const result = await this.pageOp(locator, { op: "state" });
    if (result.op !== "state" || !result.state) {
      throw new ActionError("TARGET_NOT_FOUND", "the element left the page", {
        matches: 0,
      });
    }
    return result.state;
  }

  /**
   * The element's own activation (`HTMLElement.click()`): the direct input of
   * contract section 5, without moving the pointer. When the click starts a
   * navigation to another document, wait until it commits or ends, so the
   * next action does not race it and `afterNavigationCheck` sees where the
   * page went.
   */
  private async activate(
    page: Page,
    locator: Locator,
    signal: AbortSignal,
  ): Promise<void> {
    stopIfAborted(signal);
    const watch = watchNavigation(page);
    try {
      // The Navigation API's `navigate` event fires while the click runs when
      // it starts a navigation (a link, a form, a script that sets location).
      // A same-document one (a fragment, `history.pushState`) has finished by
      // then. Null: the browser has no Navigation API.
      const navigated = await locator.evaluate(
        (el: Element) => {
          // The Navigation API's event type is not in the DOM library this
          // repository compiles with; only `destination.sameDocument` is read.
          interface NavigateEvent extends Event {
            destination?: { sameDocument?: boolean };
          }
          const nav = (window as Window & { navigation?: EventTarget })
            .navigation;
          const seen: { kind: "none" | "same" | "document" } = { kind: "none" };
          const onNavigate = (event: Event) => {
            const same =
              (event as NavigateEvent).destination?.sameDocument === true;
            if (!same) seen.kind = "document";
            else if (seen.kind === "none") seen.kind = "same";
          };
          nav?.addEventListener("navigate", onNavigate);
          try {
            (el as HTMLElement).click();
          } finally {
            nav?.removeEventListener("navigate", onNavigate);
          }
          return nav ? seen.kind : null;
        },
        undefined,
        { signal },
      );
      if (navigated === "document" || navigated === null) {
        await watch.settled(
          navigated === null
            ? BROWSER_LIMITS.activationNavigationWaitMs
            : BROWSER_LIMITS.navigationStartWaitMs,
          signal,
        );
      }
    } finally {
      watch.dispose();
    }
    await this.settle(page);
  }

  /** Refuse a disabled element: its activation would do nothing (contract: one enabled element). */
  private async enabledState(locator: Locator): Promise<ElementState> {
    const state = await this.elementState(locator);
    if (!state.enabled) {
      throw new ActionError("TARGET_NOT_FOUND", "the element is disabled", {
        matches: 0,
        reason: "disabled",
      });
    }
    return state;
  }

  /** The value of the native option to pick, or a TARGET_NOT_FOUND refusal. */
  private async nativeOption(
    locator: Locator,
    text: string,
    labelOnly: boolean,
  ): Promise<string> {
    const result = await this.pageOp(locator, {
      op: "option",
      text,
      labelOnly,
    });
    if (result.op === "option" && result.value !== null) return result.value;
    const matches = result.op === "option" ? result.matches : 0;
    throw new ActionError(
      "TARGET_NOT_FOUND",
      matches > 1
        ? `${matches} options of the list are labelled like that`
        : "the list has no such option",
      { matches },
    );
  }

  private async settle(page: Page): Promise<void> {
    await page.waitForLoadState("domcontentloaded").catch(() => undefined);
    await this.afterNavigationCheck(page);
  }

  /** `snapshot` with options: the `desk-tree-v1` format (contract section 5.2). */
  private async treeSnapshot(
    desk: DeskPage,
    action: DeskSnapshotOptions,
  ): Promise<DeskBackendResult> {
    const { page } = desk;
    let root: Locator = page.locator("body");
    let rooted = false;
    let window: DeskWindow | undefined;
    const scope = action.scope;
    if (scope && "target" in scope) {
      root = await this.resolveElement(desk, scope.target);
      rooted = true;
    } else if (scope) {
      const title = await page.title();
      if (
        scope.app !== undefined ||
        (scope.title !== undefined &&
          !titleMatches(scope.title, title, "exact"))
      ) {
        return fail("TARGET_NOT_FOUND", "no page matches the snapshot scope", {
          matches: 0,
        });
      }
      window = this.pageWindow(title);
    }
    const attr = newRefAttribute();
    const result = await this.pageOp(root, {
      op: "tree",
      attr,
      previousAttr: desk.refAttr,
      maxNodes: clamp(action.maxNodes ?? DEFAULT_TREE_NODES, 1, MAX_TREE_NODES),
      depth:
        action.depth === undefined
          ? null
          : clamp(action.depth, 1, MAX_TREE_DEPTH),
      rooted,
    });
    if (result.op !== "tree")
      return fail("DESK_OFFLINE", "the page did not answer");
    desk.refAttr = attr;
    desk.nextRef = result.next;
    const snapshot: DeskTreeSnapshot = {
      format: "desk-tree-v1",
      nodes: result.nodes,
      truncated: result.truncated,
    };
    if (window) snapshot.window = window;
    return { ok: true, snapshot };
  }

  /** The desk page as a contract window. */
  private pageWindow(title: string): DeskWindow {
    const { width, height } = BROWSER_LIMITS.viewport;
    return {
      app: "browser",
      title,
      bounds: { x: 0, y: 0, w: width, h: height },
      state: "normal",
      focused: true,
    };
  }

  /** BOFF-17531: retry a screenshot Chromium cannot capture yet. */
  private async screenshot(page: Page, signal: AbortSignal): Promise<Buffer> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await page.screenshot({
          type: "png",
          animations: "disabled",
          caret: "hide",
          mask: [page.locator('input[type="password"]')],
        });
      } catch (err) {
        if (
          attempt >= BROWSER_LIMITS.screenshotRetries ||
          signal.aborted ||
          !SCREENSHOT_NOT_READY.test(String(err))
        )
          throw err;
        await sleep(BROWSER_LIMITS.screenshotBackoffMs * (attempt + 1));
      }
    }
  }

  /** The v3 actions (contract section 5). */
  private async runV3(
    desk: DeskPage,
    action: DeskAction,
    signal: AbortSignal,
  ): Promise<DeskBackendResult> {
    const { page } = desk;
    switch (action.type) {
      case "find": {
        const max = clamp(action.max ?? DEFAULT_FIND_MAX, 1, MAX_FIND);
        let locator: Locator;
        let roleHint: string | null = null;
        if (action.target.by === "selector") {
          refuseOtherPlatform(action.target);
          const problem = selectorScopeProblem(
            action.target,
            await page.title(),
          );
          if (problem) return { ok: true, matches: [], truncated: false };
          locator = this.selectorLocatorOrThrow(page, action.target);
          roleHint =
            action.target.path[action.target.path.length - 1]?.role ?? null;
        } else {
          try {
            locator = await this.resolveElement(desk, action.target);
          } catch (err) {
            // Zero matches is a result for find, not an error.
            if (err instanceof ActionError && err.code === "TARGET_NOT_FOUND")
              return { ok: true, matches: [], truncated: false };
            throw err;
          }
        }
        const count = await this.countOrThrow(locator);
        if (count === 0) return { ok: true, matches: [], truncated: false };
        const matches = await this.describe(desk, locator, {
          fresh: true,
          max,
          roleHint,
          withSelector: true,
        });
        return {
          ok: true,
          matches: await this.selfResolving(page, matches),
          truncated: count > max,
        };
      }

      case "get": {
        const locator = await this.resolveElement(desk, action.target);
        const result = await this.pageOp(locator, {
          op: "read",
          what: action.what,
          attributes: action.attributes ?? null,
          refAttr: desk.refAttr,
        });
        return { ok: true, value: result.op === "read" ? result.value : null };
      }

      case "invoke": {
        const locator = await this.resolveElement(desk, action.target);
        await this.enabledState(locator);
        await this.activate(page, locator, signal);
        return { ok: true };
      }

      case "set_value": {
        const locator = await this.resolveElement(desk, action.target);
        const state = await this.enabledState(locator);
        if (state.secret) {
          return fail(
            "UNSUPPORTED_ON_DESK",
            "set_value never fills a password field; use secret_fill",
          );
        }
        if (state.select) {
          const value = await this.nativeOption(locator, action.value, false);
          stopIfAborted(signal);
          await locator.selectOption({ value }, { signal });
        } else if (state.editable) {
          stopIfAborted(signal);
          await locator.fill(action.value, { signal });
        } else {
          return fail(
            "UNSUPPORTED_ON_DESK",
            `a ${state.tag} element does not take a value`,
          );
        }
        await this.settle(page);
        return { ok: true };
      }

      case "toggle": {
        const locator = await this.resolveElement(desk, action.target);
        const state = await this.enabledState(locator);
        if (state.checked === null) {
          return fail(
            "UNSUPPORTED_ON_DESK",
            `a ${state.tag} element has no on/off state`,
          );
        }
        const wanted = action.state ?? (state.checked === "on" ? "off" : "on");
        if (wanted !== state.checked) {
          if (state.radio && wanted === "off") {
            return fail(
              "UNSUPPORTED_ON_DESK",
              "a radio button cannot be switched off; select another one",
            );
          }
          await this.activate(page, locator, signal);
        }
        const after =
          (await locator.count()) === 1
            ? await this.elementState(locator)
            : null;
        return { ok: true, value: after?.checked ?? wanted };
      }

      case "select": {
        const locator = await this.resolveElement(desk, action.target);
        const state = await this.enabledState(locator);
        if (action.item === undefined) {
          if (state.nativeOption) {
            stopIfAborted(signal);
            await locator.evaluate(
              (el: Element) => {
                const option = el as HTMLOptionElement;
                const list = option.closest("select");
                option.selected = true;
                list?.dispatchEvent(new Event("input", { bubbles: true }));
                list?.dispatchEvent(new Event("change", { bubbles: true }));
              },
              undefined,
              { signal },
            );
            await this.settle(page);
          } else {
            await this.activate(page, locator, signal);
          }
          return { ok: true };
        }
        if (state.select) {
          const value = await this.nativeOption(locator, action.item, true);
          stopIfAborted(signal);
          await locator.selectOption({ value }, { signal });
          await this.settle(page);
          return { ok: true };
        }
        let item = await this.itemIn(page, locator, state, action.item);
        if (!item && state.expanded === "collapsed") {
          // Most combo boxes show (or build) their list only when open.
          await this.activate(page, locator, signal);
          item = await this.itemIn(page, locator, state, action.item);
        }
        if (!item) {
          return fail("TARGET_NOT_FOUND", "the list has no such item", {
            matches: 0,
          });
        }
        await this.activate(page, item, signal);
        return { ok: true };
      }

      case "expand": {
        const locator = await this.resolveElement(desk, action.target);
        const state = await this.enabledState(locator);
        const wanted = action.state ?? "expanded";
        if (state.expanded === null) {
          return fail(
            "UNSUPPORTED_ON_DESK",
            `a ${state.tag} element does not expand`,
          );
        }
        if (state.expanded !== wanted) {
          if (state.details) {
            stopIfAborted(signal);
            await locator.evaluate(
              (el: Element, open: boolean) => {
                const details = (
                  el.tagName.toLowerCase() === "details" ? el : el.parentElement
                ) as HTMLDetailsElement | null;
                if (details) details.open = open;
              },
              wanted === "expanded",
              { signal },
            );
            await this.settle(page);
          } else {
            await this.activate(page, locator, signal);
          }
        }
        return { ok: true };
      }

      case "highlight": {
        const locator = await this.resolveElement(desk, action.target);
        const [match] = await this.describe(desk, locator, {
          fresh: false,
          max: 1,
        });
        await this.pageOp(locator, {
          op: "highlight",
          durationMs: clamp(
            action.durationMs ?? DEFAULT_HIGHLIGHT_MS,
            1,
            MAX_HIGHLIGHT_MS,
          ),
          tag: HIGHLIGHT_TAG,
        });
        return { ok: true, matches: match ? [match] : [] };
      }

      default:
        return fail(
          "UNSUPPORTED_ON_DESK",
          `a browser desk cannot ${action.type}`,
        );
    }
  }

  /**
   * The one option named `name` inside a list or combo box: within the
   * element, else within the element its `aria-controls` or `aria-owns`
   * names (a combo box keeps its list there). Null when there is none;
   * several are refused.
   */
  private async itemIn(
    page: Page,
    container: Locator,
    state: ElementState,
    name: string,
  ): Promise<Locator | null> {
    const scopes = [
      container,
      ...state.controls.map((id) => page.locator(`css=[id=${cssString(id)}]`)),
    ];
    for (const scope of scopes) {
      const items = scope.getByRole("option", { name, exact: true });
      const count = await items.count();
      if (count === 1) return items;
      if (count > 1) {
        throw new ActionError(
          "TARGET_NOT_FOUND",
          `${count} items are named like that`,
          {
            matches: count,
          },
        );
      }
    }
    return null;
  }

  /**
   * Keep a match's `selector` only when it finds that element alone through
   * the same resolution `act` uses (the role engine can read a role
   * differently from the snapshot's rules).
   */
  private async selfResolving(
    page: Page,
    matches: DeskMatch[],
  ): Promise<DeskMatch[]> {
    const out: DeskMatch[] = [];
    for (const match of matches) {
      if (match.selector && !(await this.findsAlone(page, match.selector))) {
        const kept: DeskMatch = { ...match };
        delete kept.selector;
        out.push(kept);
      } else {
        out.push(match);
      }
    }
    return out;
  }

  private async findsAlone(
    page: Page,
    selector: DeskSelectorTarget,
  ): Promise<boolean> {
    try {
      return (await selectorLocator(page, selector).count()) === 1;
    } catch {
      return false;
    }
  }

  /** Best effort: a page that no longer loads or passes the guard stays blank. */
  private async reopenPage(page: Page, url: string): Promise<void> {
    try {
      await checkNavigation(url, this.options.guard);
      await page.goto(url);
      await this.afterNavigationCheck(page);
    } catch {
      await page.goto("about:blank").catch(() => undefined);
    }
  }

  private async afterNavigationCheck(page: Page): Promise<void> {
    const current = page.url();
    if (current === "about:blank") return;
    try {
      await checkNavigation(current, this.options.guard);
    } catch (err) {
      await page.goto("about:blank").catch(() => undefined);
      throw new ActionError(
        "URL_BLOCKED",
        err instanceof Error
          ? `redirected to a blocked URL: ${err.message}`
          : "redirected to a blocked URL",
      );
    }
  }

  private async run(
    desk: DeskPage,
    action: DeskAction,
    deskId: string,
    signal: AbortSignal,
  ): Promise<DeskBackendResult> {
    const { page } = desk;
    switch (action.type) {
      case "screenshot": {
        const png = await this.screenshot(page, signal);
        return { ok: true, screenshotPng: new Uint8Array(png) };
      }

      case "snapshot": {
        if (hasSnapshotOptions(action)) return this.treeSnapshot(desk, action);
        const attr = newRefAttribute();
        const snapshot: PageSnapshot = await page.evaluate(collectInPage, {
          attr,
          previousAttr: desk.refAttr,
          maxElements: SNAPSHOT_LIMITS.maxElements,
          maxName: SNAPSHOT_LIMITS.maxName,
          maxValue: SNAPSHOT_LIMITS.maxValue,
        });
        desk.refAttr = attr;
        desk.nextRef = snapshot.elements.length + 1;
        const text = await page
          .evaluate(() => document.body?.innerText ?? "")
          .catch(() => "");
        return {
          ok: true,
          snapshot,
          text: text.slice(0, SNAPSHOT_LIMITS.maxText),
        };
      }

      case "click": {
        const target = await this.resolve(desk, action.target);
        const button = action.button ?? "left";
        const clickCount = action.count ?? 1;
        stopIfAborted(signal);
        // The locator click waits for its target with the stop signal: a stop
        // while it waits (disabled, covered, animating) sends no click.
        if (target.kind === "point")
          await page.mouse.click(target.x, target.y, { button, clickCount });
        else {
          try {
            await target.locator.click({ button, clickCount, signal });
          } catch (err) {
            // Stopped: the click may already have been sent (Playwright can
            // reject while it waits for a navigation the click started), so
            // the page is checked before the stop is reported.
            if (!signal.aborted) throw err;
            await this.afterNavigationCheck(page);
            throw new ActionError(
              "TIMEOUT",
              "the action was stopped; the click may have been sent",
            );
          }
        }
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        await this.afterNavigationCheck(page);
        return { ok: true, text: page.url() };
      }

      case "type": {
        if (action.target) {
          const target = await this.resolve(desk, action.target);
          stopIfAborted(signal);
          if (target.kind === "point")
            await page.mouse.click(target.x, target.y);
          else await target.locator.focus({ signal });
        }
        stopIfAborted(signal);
        await page.keyboard.type(action.text);
        return { ok: true };
      }

      case "secret_fill": {
        let expected: string;
        try {
          expected = new URL(action.expectedOrigin).origin;
        } catch {
          return fail(
            "ORIGIN_MISMATCH",
            "expectedOrigin is not a valid origin",
          );
        }
        const actual = (() => {
          try {
            return new URL(page.url()).origin;
          } catch {
            return "null";
          }
        })();
        if (actual !== expected) {
          return fail(
            "ORIGIN_MISMATCH",
            `the page is on ${actual}, not ${expected}`,
          );
        }
        const target = await this.resolve(desk, action.target);
        if (target.kind !== "locator") {
          return fail(
            "TARGET_NOT_FOUND",
            "secret_fill needs a ref target, not a point",
          );
        }
        const resolver = this.options.secrets?.();
        if (!resolver)
          return fail(
            "DESK_OFFLINE",
            "no secret store is installed on this desk",
          );
        const value = await resolver.resolve(action.secretRef, {
          origin: expected,
          deskId,
        });
        if (value === null)
          return fail(
            "DESK_OFFLINE",
            "the secret is not available for this origin",
          );
        // Re-check the origin: the page may have navigated while we waited.
        if (new URL(page.url()).origin !== expected) {
          return fail("ORIGIN_MISMATCH", "the page left the expected origin");
        }
        stopIfAborted(signal);
        await target.locator.fill(value, { signal });
        return { ok: true };
      }

      case "key": {
        let sent = 0;
        for (const key of action.keys) {
          if (signal.aborted) {
            // The keys already sent may have navigated: the page is still
            // checked before the stop is reported.
            if (sent > 0) await this.afterNavigationCheck(page);
            stopIfAborted(signal);
          }
          sent += 1;
          try {
            await page.keyboard.press(key);
          } catch (err) {
            if (isTimeout(err)) throw err;
            throw new ActionError(
              "TARGET_NOT_FOUND",
              `unknown key ${JSON.stringify(key).slice(0, 40)}`,
            );
          }
        }
        await this.afterNavigationCheck(page);
        return { ok: true };
      }

      case "scroll": {
        if (action.target) {
          const target = await this.resolve(desk, action.target);
          stopIfAborted(signal);
          if (target.kind === "point")
            await page.mouse.move(target.x, target.y);
          else await target.locator.hover({ signal });
        }
        stopIfAborted(signal);
        await page.mouse.wheel(action.dx, action.dy);
        return { ok: true };
      }

      case "navigate": {
        try {
          await checkNavigation(action.url, this.options.guard);
        } catch (err) {
          if (err instanceof GuardError)
            return fail("URL_BLOCKED", err.message);
          throw err;
        }
        await page.goto(action.url, { waitUntil: "domcontentloaded" });
        await this.afterNavigationCheck(page);
        desk.refAttr = null;
        desk.nextRef = 1;
        return { ok: true, text: `${page.url()}\n${await page.title()}` };
      }

      default:
        if (V3_ACTION_SET.has(action.type))
          return this.runV3(desk, action, signal);
        return fail("DESK_OFFLINE", `a browser desk cannot ${action.type}`);
    }
  }
}
