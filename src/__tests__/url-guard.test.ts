import { describe, expect, test } from "bun:test";

import {
  checkNavigation,
  GuardError,
  isBlockedAddress,
  parseAllowedHosts,
  quickBlockReason,
  type Resolver,
  systemResolver,
} from "../url-guard.js";

const resolveTo =
  (map: Record<string, string[]>): Resolver =>
  async (host) => {
    const hit = map[host];
    if (!hit) throw new Error("ENOTFOUND");
    return hit;
  };

describe("isBlockedAddress", () => {
  test.each([
    "0.0.0.0",
    "10.1.2.3",
    "100.64.0.1",
    "127.0.0.1",
    "169.254.169.254",
    "172.16.0.1",
    "172.31.255.255",
    "192.0.0.8",
    "192.0.2.1",
    "192.168.1.1",
    "198.18.0.1",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "255.255.255.255",
    "::",
    "::1",
    "::ffff:127.0.0.1",
    "::ffff:169.254.169.254",
    "::ffff:a9fe:a9fe",
    "::10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "fd00:ec2::254",
    "fc00::1",
    "fe80::1%eth0",
    "fec0::1",
    "ff02::1",
    "2001:db8::1",
    "2002:7f00:1::",
    "100::1",
    "not-an-ip",
    "1.2.3",
    "1:2:3",
    "1::2::3",
    "gggg::1",
  ])("%s is blocked", (ip) => {
    expect(isBlockedAddress(ip)).toBe(true);
  });

  test.each([
    "8.8.8.8",
    "93.184.215.14",
    "172.32.0.1",
    "2606:4700::1111",
    "::ffff:8.8.8.8",
    "2002:808:808::",
  ])("%s is public", (ip) => {
    expect(isBlockedAddress(ip)).toBe(false);
  });
});

describe("checkNavigation", () => {
  const resolver = resolveTo({
    "example.com": ["93.184.215.14"],
    "rebind.example": ["93.184.215.14", "10.0.0.5"],
    "meta.example": ["169.254.169.254"],
    "empty.example": [],
  });

  test("allows a public https URL", async () => {
    const url = await checkNavigation("https://example.com/path?q=1", {
      resolver,
    });
    expect(url.hostname).toBe("example.com");
  });

  test("allows a public IP literal", async () => {
    await expect(
      checkNavigation("http://8.8.8.8/", { resolver }),
    ).resolves.toBeInstanceOf(URL);
  });

  test.each([
    ["not a url", "not a valid URL"],
    ["file:///etc/passwd", "scheme file: is not allowed"],
    ["javascript:alert(1)", "scheme javascript: is not allowed"],
    ["chrome://settings", "scheme chrome: is not allowed"],
    ["https://user:pw@example.com/", "user name or password"],
    ["http://localhost:3000/", "localhost is a local name"],
    ["http://printer.local/", "is a local name"],
    ["http://db.internal/", "is a local name"],
    ["http://metadata/", "metadata is a local name"],
    ["http://intranet/", "single-label name"],
    ["http://169.254.169.254/latest/meta-data/", "not a public address"],
    ["http://2130706433/", "not a public address"],
    ["http://0x7f000001/", "not a public address"],
    ["http://[::1]/", "not a public address"],
    ["http://[::ffff:169.254.169.254]/", "not a public address"],
    ["https://rebind.example/", "resolves to a non-public address"],
    ["https://meta.example/", "resolves to a non-public address"],
    ["https://unknown.example/", "does not resolve"],
    ["https://empty.example/", "does not resolve"],
  ])("refuses %s", async (raw, message) => {
    const err = await checkNavigation(raw, { resolver }).catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(GuardError);
    expect((err as Error).message).toContain(message);
  });

  test("applies the allow-list before resolving", async () => {
    const allowedHosts = ["example.com", "*.bank.example"];
    await expect(
      checkNavigation("https://example.com/", { resolver, allowedHosts }),
    ).resolves.toBeInstanceOf(URL);
    const other = await checkNavigation("https://evil.example/", {
      resolver,
      allowedHosts,
    }).catch((e: unknown) => e);
    expect((other as Error).message).toContain("not on this desk's allow-list");
    const sub = await checkNavigation("https://login.bank.example/", {
      resolver: resolveTo({ "login.bank.example": ["8.8.4.4"] }),
      allowedHosts,
    });
    expect(sub.hostname).toBe("login.bank.example");
    const apex = await checkNavigation("https://bank.example/", {
      resolver,
      allowedHosts,
    }).catch((e: unknown) => e);
    expect(apex).toBeInstanceOf(GuardError);
  });

  test("allowPrivateNetwork skips address checks but keeps scheme and allow-list", async () => {
    await expect(
      checkNavigation("http://127.0.0.1:8080/", { allowPrivateNetwork: true }),
    ).resolves.toBeInstanceOf(URL);
    await expect(
      checkNavigation("file:///x", { allowPrivateNetwork: true }),
    ).rejects.toBeInstanceOf(GuardError);
    await expect(
      checkNavigation("http://127.0.0.1/", {
        allowPrivateNetwork: true,
        allowedHosts: ["example.com"],
      }),
    ).rejects.toBeInstanceOf(GuardError);
  });

  test("resolveHosts false: no lookup, but names, literals, scheme and allow-list are still checked", async () => {
    let lookups = 0;
    const counting = async () => {
      lookups++;
      return ["10.0.0.1"];
    };
    const options = { resolveHosts: false, resolver: counting };
    await expect(
      checkNavigation("https://example.com/", options),
    ).resolves.toBeInstanceOf(URL);
    expect(lookups).toBe(0);
    for (const blocked of [
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/",
      "http://[::1]/",
      "http://localhost/",
      "http://metadata.google.internal/",
      "http://intranet/",
      "file:///etc/passwd",
    ]) {
      await expect(checkNavigation(blocked, options)).rejects.toBeInstanceOf(
        GuardError,
      );
    }
    await expect(
      checkNavigation("https://www.wikipedia.org/", {
        ...options,
        allowedHosts: ["example.com"],
      }),
    ).rejects.toThrow("not on this desk's allow-list");
    expect(lookups).toBe(0);
    // The default still resolves, and refuses a private answer.
    await expect(
      checkNavigation("https://example.com/", { resolver: counting }),
    ).rejects.toThrow("resolves to a non-public address");
    expect(lookups).toBe(1);
  });

  test("the system resolver resolves localhost to loopback", async () => {
    const addresses = await systemResolver("localhost");
    expect(addresses.length).toBeGreaterThan(0);
    expect(addresses.every(isBlockedAddress)).toBe(true);
  });
});

describe("quickBlockReason", () => {
  test.each([
    ["https://example.com/a.js", null],
    ["data:image/png;base64,AAAA", null],
    ["blob:https://example.com/1", null],
    ["about:blank", null],
    ["http://10.0.0.1/x", "10.0.0.1 is not a public address"],
    ["http://localhost/x", "localhost is a local name"],
    ["ws://example.com/socket", "scheme ws: is not allowed"],
    ["file:///etc/hosts", "scheme file: is not allowed"],
    ["::::", "not a valid URL"],
  ])("%s -> %p", (raw, reason) => {
    expect(quickBlockReason(raw)).toBe(reason);
  });

  test("allowPrivateNetwork lets private literals through but not other schemes", () => {
    expect(
      quickBlockReason("http://127.0.0.1/", { allowPrivateNetwork: true }),
    ).toBeNull();
    expect(
      quickBlockReason("ftp://127.0.0.1/", { allowPrivateNetwork: true }),
    ).toContain("scheme");
  });
});

describe("parseAllowedHosts", () => {
  test("keeps host names and wildcard subdomains, drops the rest", () => {
    expect(
      parseAllowedHosts(
        " Example.com, *.bank.example  bad_host http://x.com *.  ok.io",
      ),
    ).toEqual(["example.com", "*.bank.example", "ok.io"]);
    expect(parseAllowedHosts(undefined)).toEqual([]);
    expect(parseAllowedHosts("")).toEqual([]);
  });
});

describe("blocked hosts (workspace blocked-site list, BOFF-22076)", () => {
  const resolver = resolveTo({
    "example.com": ["93.184.216.34"],
    "news.example.com": ["93.184.216.35"],
    "bad.example": ["93.184.216.36"],
    "www.bad.example": ["93.184.216.37"],
  });

  test("a navigation to a blocked host is refused with no allow-list", async () => {
    const options = { resolver, blockedHosts: ["bad.example"] };
    await expect(
      checkNavigation("https://bad.example/page", options),
    ).rejects.toThrow("bad.example is blocked for this workspace");
    await expect(
      checkNavigation("https://example.com/", options),
    ).resolves.toBeInstanceOf(URL);
  });

  test("a wildcard entry blocks subdomains only", async () => {
    const options = { resolver, blockedHosts: ["*.bad.example"] };
    await expect(
      checkNavigation("https://www.bad.example/", options),
    ).rejects.toBeInstanceOf(GuardError);
    await expect(
      checkNavigation("https://bad.example/", options),
    ).resolves.toBeInstanceOf(URL);
  });

  test("the block wins over an allow-list that lists the same host", async () => {
    await expect(
      checkNavigation("https://news.example.com/", {
        resolver,
        allowedHosts: ["*.example.com"],
        blockedHosts: ["news.example.com"],
      }),
    ).rejects.toThrow("blocked for this workspace");
  });

  test("the block is checked before name resolution", async () => {
    let lookups = 0;
    const counting: Resolver = async () => {
      lookups++;
      return ["93.184.216.34"];
    };
    await expect(
      checkNavigation("https://bad.example/", {
        resolver: counting,
        blockedHosts: ["bad.example"],
      }),
    ).rejects.toBeInstanceOf(GuardError);
    expect(lookups).toBe(0);
  });

  test("page requests to a blocked host are refused, so in-page links and frames are too", () => {
    const options = { blockedHosts: ["bad.example", "*.tracker.example"] };
    expect(quickBlockReason("https://bad.example/x.js", options)).toBe(
      "bad.example is blocked for this workspace",
    );
    expect(
      quickBlockReason("https://cdn.tracker.example/p.gif", options),
    ).toContain("blocked for this workspace");
    expect(quickBlockReason("https://example.com/", options)).toBeNull();
  });

  test("the block applies even where private networks are allowed (tests)", () => {
    expect(
      quickBlockReason("https://bad.example/", {
        allowPrivateNetwork: true,
        blockedHosts: ["bad.example"],
      }),
    ).toContain("blocked");
  });

  test("an empty list blocks nothing", () => {
    expect(
      quickBlockReason("https://bad.example/", { blockedHosts: [] }),
    ).toBeNull();
  });
});
