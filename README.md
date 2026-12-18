# @vibecontrols/vibe-plugin-desk-browser

The browser provider for BotManor Stewards desks. It gives a Steward a dedicated Chromium profile and drives it with Playwright behind the common desk API of [`@vibecontrols/vibe-plugin-desk`](https://github.com/Algoshred/vibe-plugin-desk).

Install it next to the desk meta plugin. The meta routes actions here and enforces fencing, idempotency, timeouts, local consent and the kill switch. This plugin does the browsing.

## Actions

| Action        | What it does                                                                                                                |
| ------------- | --------------------------------------------------------------------------------------------------------------------------- |
| `screenshot`  | PNG of the page. Password fields are masked.                                                                                |
| `snapshot`    | The actionable elements of the page, each with a ref (`e1`, `e2`, ...), plus the page text. Password values are never read. |
| `click`       | Clicks a ref or a point. Takes `button` and a double-click `count`.                                                         |
| `type`        | Types text, after focusing a ref or point if one is given.                                                                  |
| `secret_fill` | Fills a field from the secret store, only when the page origin equals `expectedOrigin`. The value is never returned.        |
| `key`         | Presses keys in Playwright syntax, for example `Enter` or `Control+A`.                                                      |
| `scroll`      | Scrolls by `dx`/`dy`, over a ref or point if one is given.                                                                  |
| `navigate`    | Opens an http(s) URL that passes the URL guard (below).                                                                     |

Window, shell and file actions are not browser actions. The meta refuses them for this provider.

The first screenshot after a cold browser start can fail with "Unable to capture screenshot"; it is retried up to three times, 250, 500 and 750 ms apart (BOFF-17531).

Refs come from the last `snapshot` and are written into the page under an attribute name that is random per snapshot, so a page cannot forge them. A ref that no longer matches exactly one visible element returns `TARGET_NOT_FOUND`: take a new snapshot.

## Desk contract v3

Since this release the provider also implements the browser part of desk contract v3 (`@vibecontrols/plugin-sdk` 2026.1203.x; fluidgrids-specs `product/specs/rpa/contracts/desk-contract-v3.md`). These reach the provider only through a desk meta built on that SDK; the version 2 actions above answer exactly as before.

| Addition           | What it does                                                                                                                                                                                                                                                                                                                                                                                                |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `selector` target  | `platform: "css"` only. Each path node is matched with Playwright's role engine (`role`, exact `name`), plus the DOM `id` or `data-testid` (`automationId`), class tokens (`className`), the stored `css` (plain CSS; `>>` is refused) and `index` among the matches. `window.title` matches the page title (exact or `*`/`?` wildcards). A selector with `app`, a window class or a process never matches. |
| `find`             | Matches (1 to 50, default 10) with ref, role, name, id, class, a value hint (never a password), enabled, visible, bounds and a stand-alone css `selector`. Zero matches is `ok` with an empty list. Its refs replace the refs of the last snapshot.                                                                                                                                                         |
| `get`              | `text`, `value`, `name`, `bounds`, `state` (a record: enabled, visible, focused, checked, expanded, selected, readonly) and `attributes`. A password field reads as null and its `value` attribute is left out.                                                                                                                                                                                             |
| `invoke`           | The element's own click (`HTMLElement.click()`), without moving the pointer. Navigations it starts are held to the URL guard like a click.                                                                                                                                                                                                                                                                  |
| `set_value`        | Fills a text field or picks a native list option by value or label. Refused (`UNSUPPORTED_ON_DESK`) on a password field: use `secret_fill`.                                                                                                                                                                                                                                                                 |
| `toggle`           | Check boxes, radio buttons (on only), `aria-checked` and `aria-pressed` controls. Answers the state after.                                                                                                                                                                                                                                                                                                  |
| `select`           | An item by name in a native list, a `listbox`, or the list a combo box names in `aria-controls`; without `item`, the target itself.                                                                                                                                                                                                                                                                         |
| `expand`           | `aria-expanded` controls and `<details>`.                                                                                                                                                                                                                                                                                                                                                                   |
| `highlight`        | An outline around the element for 1 to 3,000 ms (default 1,000), drawn outside `<body>` in a closed shadow root. Never acts.                                                                                                                                                                                                                                                                                |
| `snapshot` options | Any of `scope` (a target, or the page by title), `depth`, `maxNodes` (default 2,000) switches the answer to `desk-tree-v1` nodes with depth and parent ref. `attributes` is accepted and ignored: nodes carry the fixed match fields.                                                                                                                                                                       |
| `capabilities()`   | `targetKinds` `ref`, `point`, `window`, `selector`; `selectorPlatforms` `css`. `window` stays listed so a version 2 caller keeps today's `TARGET_NOT_FOUND` answer.                                                                                                                                                                                                                                         |

Not implemented: `list_windows`, `open_app`, `close_app`, `window_state` (a browser desk has no applications) and `image` or `text` targets (the vision provider's). A target that matches several elements is refused `TARGET_NOT_FOUND` with `detail.matches` and up to five candidates; one that matches none with `detail.matches: 0`. The main frame only.

## Where the browser may go

The URL guard is the same as the FluidGrids remote browser node's:

- **Allowed:** http and https only, with no user name or password in the URL.
- **Refused:**
  - `localhost`, `*.local`, `*.internal` and single-label names;
  - every address that is not globally routable: private, loopback, CGNAT, link-local (which includes the cloud metadata address), multicast and reserved, plus IPv4-mapped and NAT64 forms of them.
- **When the guard runs:**
  - before every navigation;
  - on the final URL after redirects; a blocked final URL clears the page and returns `URL_BLOCKED`;
  - on every request the page makes, without a DNS lookup.
- **Always off:** service workers and downloads.

**Limits:**

- Chrome resolves names itself, so DNS rebinding is not caught here. A redirect is followed before its target is checked.
- On a **cloud desk**, the egress proxy covers both cases: it checks the address it actually connects to.
- On a **user's own machine**, there is no proxy. That machine's network is the user's, and the consent screen says so.

## Configuration

Set with `vibe config --set <key>=<value>`:

| Key                                | Default                   | Meaning                                                                                                                                                                                                    |
| ---------------------------------- | ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `desk-browser.executable-path`     | Playwright's Chromium     | Chrome or Chromium binary                                                                                                                                                                                  |
| `desk-browser.channel`             | none                      | `chrome`, `msedge`, ... instead of a path                                                                                                                                                                  |
| `desk-browser.headless`            | off when a display exists | `on` or `off`                                                                                                                                                                                              |
| `desk-browser.proxy`               | none                      | http(s) proxy URL without credentials. Cloud desks use `http://172.20.0.200:3128`.                                                                                                                         |
| `desk-browser.proxy-username`      | none                      | Proxy sign-in user name. A cloud desk uses its desk id.                                                                                                                                                    |
| `desk-browser.proxy-password-file` | none                      | File holding the proxy password. A cloud desk uses its egress token.                                                                                                                                       |
| `desk-browser.allowed-hosts`       | any public host           | Comma-separated allow-list. `*.example.com` matches subdomains.                                                                                                                                            |
| `desk-browser.blocked-hosts`       | none                      | Comma-separated hosts never opened, even when an allow-list lists them; checked on navigations and every page request. `*.example.com` matches subdomains. The workspace blocked-site list on cloud desks. |
| `desk-browser.sandbox`             | `on`                      | Chromium's sandbox. Only `off` turns it off; see below.                                                                                                                                                    |
| `desk-browser.resolve-hosts`       | `on`                      | Resolve each navigation host here. Only `off`, and only with a proxy; see below.                                                                                                                           |

### Host resolution behind the egress proxy

Before each navigation the URL guard resolves the host and refuses it when any address is not public. A cloud desk has no DNS of its own: only its egress proxy resolves names, and the proxy refuses non-public addresses on the connection it makes. On such a desk the lookup could only fail, so every named site was refused with "does not resolve" (BOFF-16574).

- Set `desk-browser.resolve-hosts` to `off` on a desk whose every request goes through an egress proxy that checks addresses itself. The guard then skips the lookup and still refuses private names and literal addresses (`localhost`, `*.internal`, `10.0.0.1`, `169.254.169.254`, ...), other schemes and hosts outside the allow-list.
- Without `desk-browser.proxy` the setting is ignored with a warning, because nothing else would check the address.

### Chromium sandbox

Chromium runs with its sandbox on (BOFF-17996). Playwright turns it off by default, but a browser that an AI agent drives across arbitrary sites on a person's machine keeps it.

- Set `desk-browser.sandbox` to `off` only on a host that cannot run the sandbox, such as a container without user namespaces or the setuid helper. The agent logs a warning at start when it is off.
- When Chromium cannot start its sandbox, actions fail with `DESK_OFFLINE` "Chromium could not start its sandbox on this machine; set desk-browser.sandbox to off only where the platform cannot run it".

### "Steward in control" indicator

While a Steward is in control (BOFF-16567), the browser shows a bar at the top of the page, "Steward in control: <name>", and a frame around the page. The bar has a **Stop Steward** button.

- Stop presses the desk kill switch at once, through the `desk`/`kill` service of `vibe-plugin-desk`. Every action in flight is refused `KILL_SWITCH`, a page that is loading stops loading, and the session ends. Releasing the kill switch stays with the person (`vibe desk resume`).
- The bar is drawn in a closed shadow root outside `<body>`. It is not part of a desk snapshot or the page text, and the website's scripts cannot read the Steward's name or press Stop.
- The page is untrusted, so a hostile site can still hide the bar. The authoritative state is `vibe desk status`, and the kill switch is also available as `vibe desk kill` and from the local API.

When an action is aborted (the kill switch, or the caller gave up), the page stops loading, so a navigation in flight does not complete.

### Cloud desk egress sign-in

The cloud desk egress proxy refuses a desk that does not sign in (BOFF-16574). Each desk signs in with its desk id and an egress token from `wspace-sandbox-svc`. The token sets the desk's egress mode: any public site, an allow-list of hosts, or nothing.

- The password is read from a file, not from config, so the token never sits in the agent's config store.
- The file is read when the browser starts and checked before each action. When `wspace-sandbox-svc` writes a renewed token, the browser restarts with it and each desk's page is reopened at its last address. The profile, and with it every sign-in, is kept.
- Both settings are needed, and they apply only together with `desk-browser.proxy`. If the file cannot be read, actions fail with `DESK_OFFLINE` "the egress proxy credentials are unavailable" and the browser does not start.

The browser starts on the first action and closes when the agent stops. The profile lives in `<dataDir>/desk-browser-profile` with mode 0700.

On a cloud desk, that folder is part of the home snapshot taken at hibernation. Sign-ins that use persistent cookies survive a restore; session-only cookies do not, just as when a browser is closed.

## Secret fill

`secret_fill` needs a secret store that registers a resolver under the `desk-secret` provider type:

```ts
import type { DeskSecretResolver } from "@vibecontrols/vibe-plugin-desk-browser";

const store: DeskSecretResolver = {
  async resolve(secretRef, { origin, deskId }) {
    // Return the value only if this secret may be used on `origin`, else null.
    return null;
  },
};
host.serviceRegistry?.registerProvider?.(
  "desk-secret",
  store,
  "my-secret-store",
);
```

Without a store, `secret_fill` is refused and every other action works.

## Development

```bash
bun install
bun run sanity   # format, lint, type check, build, tests
```

The browser tests need Chrome or Chromium: `/usr/bin/google-chrome`, or set `DESK_BROWSER_TEST_EXECUTABLE`. Without one they are skipped, and the test run says so.

## License

MIT
