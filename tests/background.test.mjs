import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import { createInterface } from "node:readline";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../src/background.js", import.meta.url), "utf8");
const link = "https://example.invalid/selected.torrent";
const response = (status) => ({ ok: status >= 200 && status < 300, status });
const tick = () => new Promise(setImmediate);
const offline = () => {
  throw new Error("offline");
};
const outages = { 503: () => response(503), offline };
const expiredAt = Date.now() - 16 * 60 * 1000;
const PUTEMU_MINIMUM = fs
  .readFileSync(new URL("../.putemu-version", import.meta.url), "utf8")
  .trim()
  .split(".")
  .map(Number);
function putemuVersionSupported(output) {
  const match = /^putemu (\d+)\.(\d+)\.(\d+)$/.exec(output.trim());
  if (!match) return false;
  const found = match.slice(1).map(Number);
  for (let index = 0; index < PUTEMU_MINIMUM.length; index++) {
    if (found[index] !== PUTEMU_MINIMUM[index]) return found[index] > PUTEMU_MINIMUM[index];
  }
  return true;
}

function createHarness(options = {}) {
  const state = options.state ?? {};
  const events = {};
  const calls = { auth: 0, validation: 0, transfers: [], notifications: [], tabs: [] };
  const event = (name) => ({
    addListener: (listener) => {
      events[name] = listener;
    },
  });
  const storage = {
    get: async (key) => ({ [key]: structuredClone(state[key]) }),
    set: async (values) => {
      if (values.token && options.beforeTokenWrite) await options.beforeTokenWrite();
      Object.assign(state, structuredClone(values));
    },
    remove: async (key) => {
      delete state[key];
    },
  };
  const browser = {
    runtime: {
      onInstalled: event("installed"),
      onStartup: event("startup"),
      getURL: (path) => path,
    },
    contextMenus: { onClicked: event("menu"), create: (_item, callback) => callback() },
    action: { onClicked: event("toolbar") },
    notifications: {
      onClicked: event("notification"),
      create: async (id, details) => {
        calls.notifications.push({ id, ...details });
      },
      clear: async () => {},
    },
    tabs: {
      create: async (details) => {
        calls.tabs.push(details);
      },
    },
    i18n: { getMessage: (key) => key },
    storage: { local: storage },
    identity: {
      getRedirectURL: () => "https://extension.invalid/callback",
      launchWebAuthFlow: async () => {
        calls.auth += 1;
        if (options.auth) return options.auth();
        return "https://extension.invalid/callback#access_token=new-token&token_type=bearer";
      },
    },
  };
  const context = vm.createContext({
    browser: options.chrome ? undefined : browser,
    chrome: options.chrome ? browser : undefined,
    console: { log() {}, error() {} },
    URL,
    URLSearchParams,
    fetch: async (url, request) => {
      if (options.fetch) return options.fetch(url, request);
      if (url.endsWith("/oauth2/validate")) {
        calls.validation += 1;
        return options.validate ? options.validate() : response(200);
      }
      assert.ok(url.endsWith("/transfers/add"));
      const transfer = { ...JSON.parse(request.body), token: request.headers.Authorization };
      calls.transfers.push(transfer);
      if (options.transfer) return options.transfer(transfer, state);
      return response(200);
    },
  });
  vm.runInContext(source, context);
  return {
    state,
    calls,
    click: async (url = link) => {
      await events.menu({ menuItemId: "download-link", linkUrl: url }, {});
      await tick();
    },
    startup: async () => {
      await events.startup();
      await tick();
    },
    notification: async (id) => {
      await events.notification(id);
      await tick();
    },
  };
}

for (const chrome of [false, true]) {
  test(`resumes the exact selected link after durable authentication (${chrome ? "Chrome" : "Firefox"})`, async () => {
    const app = createHarness({
      chrome,
      transfer: (_request, state) => {
        assert.equal(state.token, "new-token");
        assert.equal(state.pendingTransfer.phase, "sending");
        return response(200);
      },
    });
    await app.click();
    assert.deepEqual(app.calls.transfers, [{ url: link, token: "token new-token" }]);
    assert.equal(app.calls.auth, 1);
    assert.equal(app.state.pendingTransfer, undefined);
  });
}

test("does not send until token storage completes", async () => {
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const app = createHarness({ beforeTokenWrite: () => gate });
  const result = app.click();
  await tick();
  assert.equal(app.calls.transfers.length, 0);
  release();
  await result;
  assert.equal(app.calls.transfers.length, 1);
});

test("a second click cannot overwrite or replay the action being authenticated", async () => {
  let finishAuth;
  const auth = new Promise((resolve) => {
    finishAuth = resolve;
  });
  const app = createHarness({ auth: () => auth });
  const first = app.click();
  await tick();
  const second = app.click("https://example.invalid/other.torrent");
  finishAuth("https://extension.invalid/callback#access_token=new-token");
  await Promise.all([first, second]);
  assert.deepEqual(
    app.calls.transfers.map((transfer) => transfer.url),
    [link],
  );
  assert.equal(app.calls.auth, 1);
  assert.ok(app.calls.notifications.some((notice) => notice.title === "pendingTransferTitle"));
});

test("a rejected stored token authenticates once and retries only the rejected request", async () => {
  const app = createHarness({
    state: { token: "expired" },
    transfer: (request) => response(request.token === "token expired" ? 401 : 200),
  });
  await app.click();
  assert.deepEqual(
    app.calls.transfers.map((request) => request.token),
    ["token expired", "token new-token"],
  );
  assert.equal(app.calls.auth, 1);
  assert.equal(app.state.pendingTransfer, undefined);
});

test("persistent token rejection ends authentication and clears the saved action", async () => {
  const app = createHarness({ state: { token: "expired" }, transfer: () => response(401) });
  await app.click();
  assert.equal(app.calls.auth, 1);
  assert.equal(app.calls.transfers.length, 2);
  assert.equal(app.state.token, undefined);
  assert.equal(app.state.pendingTransfer, undefined);
});

for (const [name, unavailable] of Object.entries(outages)) {
  test(`startup validation outage (${name}) retains credentials without opening authentication`, async () => {
    const app = createHarness({
      state: { token: "existing" },
      validate: unavailable,
      auth: () => {
        throw new Error("fixture stops unexpected sign-in");
      },
    });
    await app.startup();
    assert.equal(app.calls.validation, 1);
    assert.equal(app.calls.auth, 0);
    assert.equal(app.state.token, "existing");
  });
  test(`validation outage (${name}) after authentication does not recursively sign in or send`, async () => {
    let attempts = 0;
    const app = createHarness({
      validate: unavailable,
      auth: () => {
        if (++attempts > 1) throw new Error("fixture bounds recursive sign-in");
        return "https://extension.invalid/callback#access_token=new-token";
      },
    });
    await app.click();
    assert.equal(app.calls.auth, 1);
    assert.equal(app.calls.validation, 1);
    assert.equal(app.calls.transfers.length, 0);
    assert.equal(app.state.pendingTransfer.link, link);
  });
}

test("cancelling authentication clears the saved link", async () => {
  const app = createHarness({ auth: offline });
  await app.click();
  assert.equal(app.state.pendingTransfer, undefined);
  assert.equal(app.calls.transfers.length, 0);
});

test("a restarted worker retries a ready saved action only on explicit notification click", async () => {
  const state = {
    token: "existing",
    pendingTransfer: { link, phase: "ready", createdAt: Date.now() },
  };
  const app = createHarness({ state });
  await app.startup();
  assert.equal(app.calls.transfers.length, 0);
  await app.notification("auth-retry");
  assert.deepEqual(
    app.calls.transfers.map((request) => request.url),
    [link],
  );
});

for (const phase of ["sending", "uncertain"]) {
  test(`worker restart never replays a ${phase} POST`, async () => {
    const app = createHarness({
      state: { token: "existing", pendingTransfer: { link, phase, createdAt: Date.now() } },
    });
    await app.startup();
    await app.click();
    await app.notification("auth-retry");
    assert.equal(app.calls.transfers.length, 0);
    await app.notification("transfer-uncertain");
    assert.equal(app.calls.tabs[0].url, "https://app.put.io/transfers");
    assert.equal(app.state.pendingTransfer, undefined);
  });
}

test(
  "worker restart never duplicates a transfer after putemu loses the reply",
  {
    skip: !process.env.PUTEMU && "Set PUTEMU to the putemu executable",
    timeout: 10000,
  },
  async (t) => {
    const version = spawnSync(process.env.PUTEMU, ["--version"], {
      encoding: "utf8",
      timeout: 5000,
    });
    const output = version.stdout ?? "";
    const stderr = (version.stderr ?? "").trim();
    const detail = version.error?.message ?? (stderr || output.trim() || "no output");
    assert.ok(!version.error && version.status === 0, `putemu --version failed: ${detail}`);
    assert.ok(
      putemuVersionSupported(output),
      `putemu ${PUTEMU_MINIMUM.join(".")} or newer required; found ${output.trim() || "nothing"}`,
    );
    const server = spawn(process.env.PUTEMU, ["start", "--port", "0", "--json"]);
    t.after(() => server.kill());
    const lines = createInterface({ input: server.stdout });
    const [, [ready]] = await Promise.all([once(server, "spawn"), once(lines, "line")]);
    const { url, secret, token } = JSON.parse(ready);
    assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
    const fault = await fetch(`${url}/_putemu/fault`, {
      method: "POST",
      headers: { Authorization: `Bearer ${secret}`, "Content-Type": "application/json" },
      body: JSON.stringify({ operation: "transfers.add", effect: "lose_reply", times: 1 }),
    });
    assert.ok(fault.ok);

    async function listTransfers() {
      const list = await fetch(`${url}/v2/transfers/list`, {
        headers: { Authorization: `token ${token}` },
      });
      assert.ok(list.ok);
      return (await list.json()).transfers;
    }

    const options = {
      chrome: true,
      state: {},
      auth: () => `https://extension.invalid/callback#access_token=${token}`,
      fetch: (api, request) => {
        const { origin, pathname, search } = new URL(api);
        assert.equal(origin, "https://api.put.io");
        return fetch(url + pathname + search, request);
      },
    };
    const first = createHarness(options);
    await first.click();
    assert.equal(first.state.pendingTransfer?.phase, "uncertain");
    const accepted = await listTransfers();
    assert.ok(accepted[0]?.id > 0);
    assert.deepEqual(
      accepted.map((transfer) => transfer.source),
      [link],
    );

    const restarted = createHarness(options);
    await restarted.startup();
    await restarted.click();
    await restarted.notification("auth-retry");
    await restarted.notification("transfer-uncertain");
    assert.equal(restarted.calls.tabs[0].url, "https://app.put.io/transfers");
    assert.equal(restarted.state.pendingTransfer, undefined);
    const transfers = await listTransfers();
    assert.deepEqual(
      transfers.map((transfer) => transfer.id),
      [accepted[0].id],
    );

    const log = await fetch(`${url}/_putemu/log`, {
      headers: { Authorization: `Bearer ${secret}` },
    });
    assert.ok(log.ok);
    const { dropped, requests } = await log.json();
    assert.equal(dropped, 0, "putemu dropped requests from its log");
    assert.deepEqual(
      requests
        .filter((request) => request.unknown !== false)
        .map(({ method, path, status, unknown_options }) => ({
          method,
          path,
          status,
          unknown_options,
        })),
      [],
      "putemu does not know every request or option",
    );
  },
);

for (const [name, transfer] of Object.entries(outages)) {
  test(`ambiguous transfer failure (${name}) retains an uncertain action and never reauthenticates`, async () => {
    const app = createHarness({ transfer });
    await app.click();
    assert.equal(app.calls.transfers.length, 1);
    assert.equal(app.calls.auth, 1);
    assert.equal(app.state.pendingTransfer.phase, "uncertain");
  });
}

test("a signed-in click rejected with 400 reports failure without signing in again", async () => {
  const app = createHarness({ state: { token: "existing" }, transfer: () => response(400) });
  await app.click();
  assert.deepEqual(app.calls.transfers, [{ url: link, token: "token existing" }]);
  assert.equal(app.calls.notifications.at(-1).id, "transfer-start-failure");
  assert.equal(app.state.pendingTransfer, undefined);
  assert.equal(app.calls.auth, 0);
});

test("a recovered transfer rejected with 400 is cleared and never replayed", async () => {
  const state = {
    token: "existing",
    pendingTransfer: { link, phase: "ready", createdAt: Date.now() },
  };
  let phaseAtDispatch;
  const app = createHarness({
    state,
    transfer: () => {
      phaseAtDispatch = state.pendingTransfer?.phase;
      return response(400);
    },
  });
  await app.startup();
  assert.equal(app.calls.transfers.length, 0);
  await app.notification("auth-retry");
  assert.equal(phaseAtDispatch, "sending");
  assert.deepEqual(app.calls.transfers, [{ url: link, token: "token existing" }]);
  assert.equal(app.calls.auth, 0);
  assert.equal(app.calls.notifications.at(-1).id, "transfer-start-failure");
  assert.equal(state.pendingTransfer, undefined);

  const restarted = createHarness({ state });
  await restarted.startup();
  await restarted.notification("auth-retry");
  assert.equal(restarted.calls.transfers.length, 0);
  assert.equal(restarted.calls.auth, 0);
});

test("an abandoned saved link expires before another selected action", async () => {
  const app = createHarness({
    state: {
      token: "existing",
      pendingTransfer: { link, phase: "ready", createdAt: expiredAt },
    },
  });
  await app.click("https://example.invalid/new.torrent");
  assert.equal(app.state.pendingTransfer, undefined);
  assert.deepEqual(
    app.calls.transfers.map((request) => request.url),
    ["https://example.invalid/new.torrent"],
  );
});

test("failed durable token storage leaves the action ready without sending", async () => {
  const app = createHarness({
    beforeTokenWrite: () => {
      throw new Error("storage unavailable");
    },
  });
  await app.click();
  assert.equal(app.calls.transfers.length, 0);
  assert.equal(app.state.token, undefined);
  assert.equal(app.state.pendingTransfer.phase, "ready");
});

test("an old uncertain notification cannot discard a newer ready action", async () => {
  const app = createHarness({
    state: { token: "existing", pendingTransfer: { link, phase: "ready", createdAt: Date.now() } },
  });
  await app.notification("transfer-uncertain");
  assert.equal(app.state.pendingTransfer.link, link);
  assert.equal(app.calls.transfers.length, 0);
});

test("slow startup validation neither blocks a selected link nor removes its new token", async () => {
  let finishValidation;
  const oldValidation = new Promise((resolve) => {
    finishValidation = resolve;
  });
  let validations = 0;
  const app = createHarness({
    state: { token: "expired" },
    validate: () => (++validations === 1 ? oldValidation : response(200)),
    transfer: (request) => response(request.token === "token expired" ? 401 : 200),
  });
  const startup = app.startup();
  await tick();
  await app.click();
  finishValidation(response(401));
  await startup;
  assert.equal(app.state.token, "new-token");
  assert.equal(app.calls.transfers.length, 2);
  assert.equal(app.calls.auth, 1);
});

for (const expired of [false, true]) {
  test(`signed-in links overlap after ${expired ? "expired recovery" : "ordinary selection"}`, async () => {
    let finishFirst;
    const pending = new Promise((resolve) => {
      finishFirst = resolve;
    });
    const app = createHarness({
      state: {
        token: "existing",
        ...(expired ? { pendingTransfer: { link, phase: "ready", createdAt: expiredAt } } : {}),
      },
      transfer: (request) => (request.url === link ? pending : response(200)),
    });
    const first = app.click();
    await tick();
    const second = app.click("https://example.invalid/other.torrent");
    await tick();
    try {
      assert.deepEqual(
        app.calls.transfers.map((request) => request.url),
        [link, "https://example.invalid/other.torrent"],
      );
      assert.equal(app.calls.auth, 0);
    } finally {
      finishFirst(response(200));
      await Promise.all([first, second]);
    }
  });
}

test("rejected auth validation offers only terminal recovery", async () => {
  const app = createHarness({ validate: () => response(401) });
  await app.click();
  assert.equal(app.state.pendingTransfer, undefined);
  assert.equal(app.calls.transfers.length, 0);
  assert.ok(app.calls.notifications.some((notice) => notice.id === "auth-cancelled"));
  assert.equal(
    app.calls.notifications.some((notice) => notice.id === "auth-retry"),
    false,
  );
});

for (const [name, failure] of Object.entries({
  503: response(503),
  offline: new Error("offline"),
})) {
  test(`late startup failure (${name}) does not contradict a completed transfer`, async () => {
    let finishValidation;
    const pending = new Promise((resolve, reject) => {
      finishValidation = () => (failure instanceof Error ? reject(failure) : resolve(failure));
    });
    const app = createHarness({ state: { token: "existing" }, validate: () => pending });
    const startup = app.startup();
    await tick();
    await app.click();
    finishValidation();
    await startup;
    assert.equal(app.calls.transfers.length, 1);
    assert.equal(
      app.calls.notifications.some((notice) => notice.title === "authUnavailableTitle"),
      false,
    );
  });
}

test("a worker woken by the start notification clears its interrupted send without replay", async () => {
  const app = createHarness({
    state: {
      token: "existing",
      pendingTransfer: { link, phase: "sending", createdAt: Date.now() },
    },
  });
  await app.notification("transfer-start");
  assert.equal(app.calls.tabs[0].url, "https://app.put.io/transfers");
  assert.equal(app.state.pendingTransfer, undefined);
  assert.equal(app.calls.transfers.length, 0);
  await app.click("https://example.invalid/next.torrent");
  assert.deepEqual(
    app.calls.transfers.map((request) => request.url),
    ["https://example.invalid/next.torrent"],
  );
});

for (const [name, outage] of Object.entries(outages)) {
  test(`explicit validation retries (${name}) reuse the provisional OAuth token across worker restart`, async () => {
    const state = {};
    const first = createHarness({ state, validate: outage });
    await first.click();
    assert.equal(first.calls.auth, 1);
    assert.equal(state.token, undefined);
    assert.equal(state.pendingTransfer.provisionalToken, "new-token");
    await first.notification("auth-retry");
    assert.equal(first.calls.auth, 1);
    assert.equal(first.calls.validation, 2);
    assert.equal(first.calls.transfers.length, 0);
    const restarted = createHarness({ state });
    await restarted.notification("auth-retry");
    assert.equal(restarted.calls.auth, 0);
    assert.equal(restarted.calls.validation, 1);
    assert.deepEqual(restarted.calls.transfers, [{ url: link, token: "token new-token" }]);
    assert.equal(state.pendingTransfer, undefined);
  });
}

test("a rejected provisional credential clears recovery without another OAuth window", async () => {
  const app = createHarness({
    state: {
      pendingTransfer: {
        link,
        phase: "ready",
        createdAt: Date.now(),
        provisionalToken: "rejected",
      },
    },
    validate: () => response(401),
  });
  await app.notification("auth-retry");
  assert.equal(app.calls.auth, 0);
  assert.equal(app.calls.transfers.length, 0);
  assert.equal(app.state.pendingTransfer, undefined);
  assert.equal(app.state.token, undefined);
  assert.equal(
    app.calls.notifications.some((notice) => notice.id === "auth-retry"),
    false,
  );
});

test("an expired provisional credential is cleared without validation or sign-in", async () => {
  const app = createHarness({
    state: {
      pendingTransfer: {
        link,
        phase: "ready",
        createdAt: expiredAt,
        provisionalToken: "expired",
      },
    },
  });
  await app.notification("auth-retry");
  assert.equal(app.calls.auth, 0);
  assert.equal(app.calls.validation, 0);
  assert.equal(app.calls.transfers.length, 0);
  assert.equal(app.state.pendingTransfer, undefined);
});
