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
 *   page stops loading, so a navigation in flight does not finish.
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
  DeskTarget,
} from "@vibecontrols/plugin-sdk/desk";
import {
  chromium,
  type BrowserContext,
  type Locator,
  type Page,
} from "playwright-core";

import { BrowserIndicator, type DeskIndicatorState } from "./indicator.js";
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

export const BROWSER_LIMITS = {
  viewport: { width: 1280, height: 800 },
  navigationTimeoutMs: 30_000,
  actionTimeoutMs: 10_000,
} as const;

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
}

type Resolved =
  | { kind: "locator"; locator: Locator }
  | { kind: "point"; x: number; y: number };

const fail = (code: DeskErrorCode, message: string): DeskBackendResult => ({
  ok: false,
  error: { code, message },
});

class ActionError extends Error {
  constructor(
    readonly code: DeskErrorCode,
    message: string,
  ) {
    super(message);
  }
}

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
  readonly actions: readonly DeskActionType[] = BROWSER_ACTIONS;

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
      return await this.run(desk, action, context.deskId);
    } catch (err) {
      if (err instanceof ActionError) return fail(err.code, err.message);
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
    const desk: DeskPage = { page, refAttr: null };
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
  ): Promise<DeskBackendResult> {
    const { page } = desk;
    switch (action.type) {
      case "screenshot": {
        const png = await page.screenshot({
          type: "png",
          animations: "disabled",
          caret: "hide",
          mask: [page.locator('input[type="password"]')],
        });
        return { ok: true, screenshotPng: new Uint8Array(png) };
      }

      case "snapshot": {
        const attr = newRefAttribute();
        const snapshot: PageSnapshot = await page.evaluate(collectInPage, {
          attr,
          previousAttr: desk.refAttr,
          maxElements: SNAPSHOT_LIMITS.maxElements,
          maxName: SNAPSHOT_LIMITS.maxName,
          maxValue: SNAPSHOT_LIMITS.maxValue,
        });
        desk.refAttr = attr;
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
        if (target.kind === "point")
          await page.mouse.click(target.x, target.y, { button, clickCount });
        else await target.locator.click({ button, clickCount });
        await page.waitForLoadState("domcontentloaded").catch(() => undefined);
        await this.afterNavigationCheck(page);
        return { ok: true, text: page.url() };
      }

      case "type": {
        if (action.target) {
          const target = await this.resolve(desk, action.target);
          if (target.kind === "point")
            await page.mouse.click(target.x, target.y);
          else await target.locator.focus();
        }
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
        await target.locator.fill(value);
        return { ok: true };
      }

      case "key": {
        for (const key of action.keys) {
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
          if (target.kind === "point")
            await page.mouse.move(target.x, target.y);
          else await target.locator.hover();
        }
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
        return { ok: true, text: `${page.url()}\n${await page.title()}` };
      }

      default:
        return fail("DESK_OFFLINE", `a browser desk cannot ${action.type}`);
    }
  }
}
