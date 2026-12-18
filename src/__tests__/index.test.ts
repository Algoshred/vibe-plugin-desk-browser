import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type {
  HostServices,
  ProfileContext,
} from "@vibecontrols/plugin-sdk/contract";
import type { DeskBackend } from "@vibecontrols/plugin-sdk/desk";
import type { BrowserContext } from "playwright-core";

import createPlugin, {
  BROWSER_ACTIONS,
  BROWSER_V3_ACTIONS,
  createDeskBrowserPlugin,
  defaultHeadless,
  DESK_BROWSER_CONFIG,
  fileProxyCredentials,
  DESK_PROVIDER_TYPE,
  parseProxy,
  parseResolveHosts,
  parseSandbox,
} from "../index.js";
import {
  BrowserDeskBackend,
  type LaunchOptions,
  persistentContextOptions,
} from "../backend.js";
import { indicatorView, INDICATOR_TEXT } from "../indicator.js";
import { newRefAttribute, refSelector } from "../snapshot.js";

const quietLogger = { info() {}, warn() {}, error() {}, debug() {} };

function profile(): ProfileContext {
  return {
    dataDir: mkdtempSync(join(tmpdir(), "desk-browser-idx-")),
    logger: quietLogger,
  } as unknown as ProfileContext;
}

function host(
  config: Record<string, string> = {},
  registered: Record<string, unknown> = {},
) {
  const providers: Array<{ type: string; name: string; provider: unknown }> =
    [];
  const services: HostServices = {
    serviceRegistry: {
      registerProvider: (type, provider, name) =>
        void providers.push({ type, name, provider }),
      getService: <T>(plugin: string, name: string) =>
        registered[`${plugin}/${name}`] as T | undefined,
    },
    getConfig: async (key) => config[key],
  } as HostServices;
  return { services, providers };
}

const warnings: string[] = [];
const recordingLogger = {
  info() {},
  // BoundLogger calls warn(source, message, meta).
  warn(_source: string, message: string) {
    warnings.push(message);
  },
  error() {},
  debug() {},
};

/** A launcher that records its options and hands back a context that is already closed for business. */
function recordingLauncher() {
  const calls: Array<{ profile: string; options: LaunchOptions }> = [];
  let closed = 0;
  const launch = async (profileFolder: string, options: LaunchOptions) => {
    calls.push({ profile: profileFolder, options });
    const context = {
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      async route() {},
      async exposeBinding() {},
      async addInitScript() {},
      on() {},
      pages: () => [],
      async newPage() {
        throw new Error("no pages in this fake");
      },
      async close() {
        closed++;
      },
    };
    return context as unknown as BrowserContext;
  };
  return { launch, calls, closed: () => closed };
}

describe("plugin", () => {
  test("default export is the factory and describes the provider", () => {
    const plugin = createPlugin(profile());
    expect(plugin.name).toBe("desk-browser");
    expect(plugin.tags).toContain("provider");
    expect(typeof plugin.onServerStart).toBe("function");
    expect(typeof plugin.onServerStop).toBe("function");
  });

  test("registers a browser DeskBackend under the desk type with config applied", async () => {
    const rec = recordingLauncher();
    const ctx = profile();
    const plugin = createDeskBrowserPlugin({ launch: rec.launch })(ctx);
    const h = host({
      [DESK_BROWSER_CONFIG.headless]: "on",
      [DESK_BROWSER_CONFIG.proxy]: "http://172.20.0.200:3128",
      [DESK_BROWSER_CONFIG.channel]: "chrome",
      [DESK_BROWSER_CONFIG.executablePath]: " /opt/chrome ",
      [DESK_BROWSER_CONFIG.allowedHosts]: "example.com",
    });
    await plugin.onServerStart?.({}, h.services);

    expect(h.providers).toHaveLength(1);
    const reg = h.providers[0];
    expect(reg?.type).toBe(DESK_PROVIDER_TYPE);
    expect(reg?.name).toBe("desk-browser");
    const backend = reg?.provider as DeskBackend;
    expect(backend.kind).toBe("browser");
    expect([...backend.actions]).toEqual([
      ...BROWSER_ACTIONS,
      ...BROWSER_V3_ACTIONS,
    ]);

    // The browser starts lazily: nothing launched yet.
    expect(rec.calls).toHaveLength(0);
    const r = await backend.act(
      { type: "screenshot" },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );
    expect(r.ok).toBe(false);
    expect(r.error?.code).toBe("DESK_OFFLINE");
    expect(rec.calls[0]?.profile).toBe(
      join(ctx.dataDir, "desk-browser-profile"),
    );
    expect(rec.calls[0]?.options).toEqual({
      headless: true,
      proxy: "http://172.20.0.200:3128",
      channel: "chrome",
      executablePath: "/opt/chrome",
      sandbox: true,
    });

    await plugin.onServerStop?.({ reason: "shutdown" });
    expect(rec.closed()).toBe(1);
    const after = await backend.act(
      { type: "screenshot" },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );
    expect(after.error?.code).toBe("DESK_OFFLINE");
    expect(after.error?.message).toContain("stopped");
  });

  test("hands the allow-list and the blocked-site list to the URL guard (BOFF-22076)", async () => {
    const plugin = createDeskBrowserPlugin({
      launch: recordingLauncher().launch,
    })(profile());
    const h = host({
      [DESK_BROWSER_CONFIG.allowedHosts]: "example.com",
      [DESK_BROWSER_CONFIG.blockedHosts]:
        "bad.example, *.tracker.example nope_",
    });
    await plugin.onServerStart?.({}, h.services);
    // The guard options are private to the backend; reading them is the only way to
    // check the configuration reached it without launching a real browser.
    const backend = h.providers[0]?.provider as unknown as {
      options: { guard?: { allowedHosts?: string[]; blockedHosts?: string[] } };
    };
    expect(backend.options.guard?.allowedHosts).toEqual(["example.com"]);
    expect(backend.options.guard?.blockedHosts).toEqual([
      "bad.example",
      "*.tracker.example",
    ]);
    await plugin.onServerStop?.({ reason: "shutdown" });
  });

  test("a launch failure is reported and retried on the next action", async () => {
    let attempts = 0;
    const plugin = createDeskBrowserPlugin({
      launch: async () => {
        attempts++;
        throw new Error("Executable doesn't exist at /nope\nlong call log");
      },
    })(profile());
    const h = host({ [DESK_BROWSER_CONFIG.proxy]: "socks5://x:1" });
    await plugin.onServerStart?.({}, h.services);
    const backend = h.providers[0]?.provider as DeskBackend;
    const ctx = {
      deskId: "d",
      signal: new AbortController().signal,
      paths: {},
    };
    const first = await backend.act({ type: "snapshot" }, ctx);
    expect(first.error).toEqual({
      code: "DESK_OFFLINE",
      message: "Executable doesn't exist at /nope",
    });
    await backend.act({ type: "snapshot" }, ctx);
    expect(attempts).toBe(2);
    await plugin.onServerStop?.();
  });
});

describe("config parsing", () => {
  test("parseProxy accepts http(s) without credentials only", () => {
    expect(parseProxy("http://172.20.0.200:3128")).toBe(
      "http://172.20.0.200:3128",
    );
    expect(parseProxy("https://proxy.example:8443/path")).toBe(
      "https://proxy.example:8443",
    );
    expect(parseProxy("http://user:pw@proxy:1")).toBeUndefined();
    expect(parseProxy("socks5://proxy:1")).toBeUndefined();
    expect(parseProxy("nonsense")).toBeUndefined();
    expect(parseProxy(undefined)).toBeUndefined();
  });

  test("defaultHeadless is on only for Linux without a display", () => {
    expect(defaultHeadless("linux", {})).toBe(true);
    expect(defaultHeadless("linux", { DISPLAY: ":0" })).toBe(false);
    expect(defaultHeadless("linux", { WAYLAND_DISPLAY: "wayland-0" })).toBe(
      false,
    );
    expect(defaultHeadless("darwin", {})).toBe(false);
    expect(defaultHeadless("win32", {})).toBe(false);
    expect(typeof defaultHeadless()).toBe("boolean");
  });
});

describe("snapshot refs", () => {
  test("ref attributes are random and well formed", () => {
    const a = newRefAttribute();
    const b = newRefAttribute();
    expect(a).toMatch(/^data-vc-[a-z0-9]{16}$/);
    expect(a).not.toBe(b);
    expect(newRefAttribute(() => "AB-cd")).toBe("data-vc-abcd");
  });

  test("refSelector only accepts e<number>", () => {
    expect(refSelector("data-vc-x", "e12")).toBe('[data-vc-x="e12"]');
    expect(refSelector("data-vc-x", 'e1"]*')).toBeNull();
    expect(refSelector("data-vc-x", "x1")).toBeNull();
  });
});

describe("proxy sign-in config (BOFF-16574)", () => {
  const act = (backend: DeskBackend) =>
    backend.act(
      { type: "screenshot" },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );

  test("passes the desk id and the token file's contents to the launcher", async () => {
    const rec = recordingLauncher();
    const ctx = profile();
    const tokenFile = join(ctx.dataDir, "egress-token");
    writeFileSync(tokenFile, "vdk1.payload.sig\n");
    const plugin = createDeskBrowserPlugin({ launch: rec.launch })(ctx);
    const h = host({
      [DESK_BROWSER_CONFIG.proxy]: "http://172.20.0.200:3128",
      [DESK_BROWSER_CONFIG.proxyUsername]: "desk-7",
      [DESK_BROWSER_CONFIG.proxyPasswordFile]: tokenFile,
    });
    await plugin.onServerStart?.({}, h.services);
    await act(h.providers[0]?.provider as DeskBackend);
    expect(rec.calls[0]?.options.proxyCredentials).toEqual({
      username: "desk-7",
      password: "vdk1.payload.sig",
    });
    await plugin.onServerStop?.();
  });

  test("credentials without a proxy, or half the credentials, are not used", async () => {
    const configs: Array<Record<string, string>> = [
      {
        [DESK_BROWSER_CONFIG.proxyUsername]: "desk-7",
        [DESK_BROWSER_CONFIG.proxyPasswordFile]: "/nope",
      },
      {
        [DESK_BROWSER_CONFIG.proxy]: "http://172.20.0.200:3128",
        [DESK_BROWSER_CONFIG.proxyUsername]: "desk-7",
      },
    ];
    for (const config of configs) {
      const rec = recordingLauncher();
      const plugin = createDeskBrowserPlugin({ launch: rec.launch })(profile());
      const h = host(config);
      await plugin.onServerStart?.({}, h.services);
      await act(h.providers[0]?.provider as DeskBackend);
      expect(rec.calls).toHaveLength(1);
      expect(rec.calls[0]?.options.proxyCredentials).toBeUndefined();
      await plugin.onServerStop?.();
    }
  });

  test("an unreadable token file keeps the browser from starting", async () => {
    const rec = recordingLauncher();
    const plugin = createDeskBrowserPlugin({ launch: rec.launch })(profile());
    const h = host({
      [DESK_BROWSER_CONFIG.proxy]: "http://172.20.0.200:3128",
      [DESK_BROWSER_CONFIG.proxyUsername]: "desk-7",
      [DESK_BROWSER_CONFIG.proxyPasswordFile]: "/nonexistent/egress-token",
    });
    await plugin.onServerStart?.({}, h.services);
    const r = await act(h.providers[0]?.provider as DeskBackend);
    expect(r.error).toEqual({
      code: "DESK_OFFLINE",
      message: "the egress proxy credentials are unavailable",
    });
    expect(rec.calls).toHaveLength(0);
    await plugin.onServerStop?.();
  });

  test("fileProxyCredentials versions change when the file is rewritten", async () => {
    const dir = mkdtempSync(join(tmpdir(), "desk-browser-cred-"));
    const file = join(dir, "t");
    writeFileSync(file, "one");
    const source = fileProxyCredentials("d", file);
    const a = await source.read();
    expect(a.credentials).toEqual({ username: "d", password: "one" });
    writeFileSync(file, "two-longer");
    const b = await source.read();
    expect(b.credentials.password).toBe("two-longer");
    expect(b.version).not.toBe(a.version);
    writeFileSync(file, "  \n");
    await expect(source.read()).rejects.toThrow("empty");
  });
});

describe("desk-browser.resolve-hosts (BOFF-16574)", () => {
  test("only an explicit off behind a proxy stops the lookup", () => {
    expect(parseResolveHosts(undefined, true)).toBe(true);
    expect(parseResolveHosts("on", true)).toBe(true);
    expect(parseResolveHosts("no", true)).toBe(true);
    expect(parseResolveHosts("off", true)).toBe(false);
    expect(parseResolveHosts("OFF", true)).toBe(false);
  });

  test("off without a proxy is ignored and reported", () => {
    const messages: string[] = [];
    expect(parseResolveHosts("off", false, (m) => messages.push(m))).toBe(true);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain("desk-browser.proxy");
    expect(parseResolveHosts(undefined, false, (m) => messages.push(m))).toBe(
      true,
    );
    expect(messages).toHaveLength(1);
  });
});

describe("Chromium sandbox (BOFF-17996)", () => {
  test("parseSandbox turns it off only for an explicit off", () => {
    expect(parseSandbox(undefined)).toBe(true);
    expect(parseSandbox("on")).toBe(true);
    expect(parseSandbox("OFF")).toBe(false);
    expect(parseSandbox("off")).toBe(false);
    expect(parseSandbox("no")).toBe(true);
  });

  test("the default launcher keeps the sandbox on unless told otherwise", () => {
    expect(persistentContextOptions({ headless: true }).chromiumSandbox).toBe(
      true,
    );
    expect(
      persistentContextOptions({ headless: true, sandbox: true })
        .chromiumSandbox,
    ).toBe(true);
    expect(
      persistentContextOptions({ headless: true, sandbox: false })
        .chromiumSandbox,
    ).toBe(false);
    const withProxy = persistentContextOptions({
      headless: false,
      proxy: "http://p:1",
      proxyCredentials: { username: "u", password: "p" },
      channel: "chrome",
      executablePath: "/x",
    });
    expect(withProxy).toMatchObject({
      headless: false,
      channel: "chrome",
      executablePath: "/x",
      proxy: { server: "http://p:1", username: "u", password: "p" },
      acceptDownloads: false,
      serviceWorkers: "block",
    });
  });

  test("desk-browser.sandbox off reaches the launcher and is logged", async () => {
    warnings.length = 0;
    const rec = recordingLauncher();
    const plugin = createDeskBrowserPlugin({ launch: rec.launch })({
      dataDir: mkdtempSync(join(tmpdir(), "desk-browser-idx-")),
      logger: recordingLogger,
    } as unknown as ProfileContext);
    const h = host({ [DESK_BROWSER_CONFIG.sandbox]: "off" });
    await plugin.onServerStart?.({}, h.services);
    await (h.providers[0]?.provider as DeskBackend).act(
      { type: "screenshot" },
      { deskId: "d", signal: new AbortController().signal, paths: {} },
    );
    expect(rec.calls[0]?.options.sandbox).toBe(false);
    expect(warnings.some((w) => w.includes("without its sandbox"))).toBe(true);
    await plugin.onServerStop?.();
  });

  test("a sandbox launch failure names the setting; with the sandbox off the error is kept", async () => {
    const failing = async () => {
      throw new Error(
        "Failed to launch\n[FATAL:zygote_host_impl_linux.cc] No usable sandbox!",
      );
    };
    const signal = new AbortController().signal;
    const on = new BrowserDeskBackend({
      profileFolder: join(mkdtempSync(join(tmpdir(), "dbs-")), "p"),
      headless: true,
      launch: failing,
    });
    const r = await on.act({ type: "snapshot" }, { deskId: "d", signal });
    expect(r.error?.code).toBe("DESK_OFFLINE");
    expect(r.error?.message).toContain("desk-browser.sandbox");
    const off = new BrowserDeskBackend({
      profileFolder: join(mkdtempSync(join(tmpdir(), "dbs-")), "p"),
      headless: true,
      sandbox: false,
      launch: failing,
    });
    const r2 = await off.act({ type: "snapshot" }, { deskId: "d", signal });
    expect(r2.error?.message).toBe("Failed to launch");
  });
});

describe("indicator Stop wiring (BOFF-16567, BOFF-17996)", () => {
  type StopHook = { options: { onStop?: () => Promise<boolean> | boolean } };

  test("Stop presses the desk kill switch through the desk/kill service", async () => {
    warnings.length = 0;
    const sources: string[] = [];
    const plugin = createDeskBrowserPlugin({
      launch: recordingLauncher().launch,
    })({
      dataDir: mkdtempSync(join(tmpdir(), "desk-browser-idx-")),
      logger: recordingLogger,
    } as unknown as ProfileContext);
    const h = host(
      {},
      { "desk/kill": { kill: (source: string) => sources.push(source) } },
    );
    await plugin.onServerStart?.({}, h.services);
    const backend = h.providers[0]?.provider as unknown as StopHook;
    expect(await backend.options.onStop?.()).toBe(true);
    expect(sources).toEqual(["desk-browser"]);
    expect(warnings.some((w) => w.includes("kill switch engaged"))).toBe(true);
    await plugin.onServerStop?.();
  });

  test("without the desk meta, Stop says so and reports not pressed", async () => {
    warnings.length = 0;
    const plugin = createDeskBrowserPlugin({
      launch: recordingLauncher().launch,
    })({
      dataDir: mkdtempSync(join(tmpdir(), "desk-browser-idx-")),
      logger: recordingLogger,
    } as unknown as ProfileContext);
    const h = host();
    await plugin.onServerStart?.({}, h.services);
    const backend = h.providers[0]?.provider as unknown as StopHook;
    expect(await backend.options.onStop?.()).toBe(false);
    expect(warnings.some((w) => w.includes("not available"))).toBe(true);
    await plugin.onServerStop?.();
  });

  test("indicatorView names the Steward and cuts long names", () => {
    expect(indicatorView(null)).toBeNull();
    expect(
      indicatorView({ stewardId: "s1", stewardName: " Ada ", since: "" })
        ?.title,
    ).toBe(INDICATOR_TEXT.title("Ada"));
    expect(
      indicatorView({ stewardId: "s1", stewardName: "  ", since: "" })?.title,
    ).toBe(INDICATOR_TEXT.title("s1"));
    const long = indicatorView({
      stewardId: "s1",
      stewardName: "x".repeat(200),
      since: "",
    });
    expect(long?.title.length).toBe(
      INDICATOR_TEXT.title("").length + INDICATOR_TEXT.maxName,
    );
    expect(long?.title.endsWith("…")).toBe(true);
  });

  test("showIndicator before the browser starts is kept for the first page", () => {
    const backend = new BrowserDeskBackend({
      profileFolder: join(mkdtempSync(join(tmpdir(), "dbs-")), "p"),
      headless: true,
    });
    backend.showIndicator({ stewardId: "s", stewardName: "Ada", since: "" });
    expect(backend.indicatorText).toBe(INDICATOR_TEXT.title("Ada"));
    backend.showIndicator(null);
    expect(backend.indicatorText).toBeNull();
  });
});
