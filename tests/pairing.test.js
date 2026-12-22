import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

import "../src/inbox-core.js";
import {
  IMAGE_API_SETTING_KEY,
  PAIRING_PENDING_KEY,
  createPairingManager,
  parsePairingInvitation,
} from "../src/pairing.js";

const Inbox = globalThis.FBScraperInbox;
const cryptoImpl = globalThis.crypto ?? webcrypto;
const BASE = "https://pc-casa.tail9ab4d5.ts.net";
const CODE = "a".repeat(22);

function invitation(base = BASE, code = CODE) {
  const encoded = Buffer.from(base, "utf8").toString("base64url");
  return `FBPAIR1.${encoded}.${code}`;
}

function response({ status = 200, jsonBody, headers = {} } = {}) {
  const normalized = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => normalized[String(name).toLowerCase()] ?? null },
    async json() {
      if (jsonBody === undefined) throw new Error("no json");
      return jsonBody;
    },
  };
}

function fakeTimers() {
  let sequence = 0;
  const timers = new Map();
  return {
    setTimeoutImpl(callback, delay) {
      sequence += 1;
      timers.set(sequence, { callback, delay });
      return sequence;
    },
    clearTimeoutImpl(identifier) {
      timers.delete(identifier);
    },
    async runNext() {
      const [identifier, entry] = timers.entries().next().value || [];
      if (!entry) return null;
      timers.delete(identifier);
      await entry.callback();
      return entry;
    },
    entries() {
      return [...timers.values()];
    },
  };
}

async function setup({ fetchImpl, confirmOrigin, now = () => 1000 } = {}) {
  const inbox = Inbox.createInbox(Inbox.createMemoryBackend());
  const timers = fakeTimers();
  const states = [];
  const manager = createPairingManager({
    inbox,
    fetchImpl,
    cryptoImpl,
    now,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    pollIntervalMs: 2000,
    retryDelaysMs: [1000, 5000],
    onStateChange: (state) => states.push(state),
    confirmOrigin,
  });
  return { inbox, timers, manager, states };
}

function claimResponse(overrides = {}) {
  return response({
    jsonBody: {
      pairing_id: "pair-1",
      status: "pending",
      device_name: "Redmi 10",
      expires_at: "2099-01-01T00:00:00Z",
      ...overrides,
    },
  });
}

test("pairing invitation parsing validates prefix, code and HTTPS origin", () => {
  const parsed = parsePairingInvitation(invitation());
  assert.equal(parsed.apiBaseUrl, BASE);
  assert.equal(parsed.origin, BASE);
  assert.equal(parsed.hostname, "pc-casa.tail9ab4d5.ts.net");
  assert.equal(parsed.code, CODE);
  for (const invalid of [
    "",
    "not-a-code",
    `FBPAIR1.${Buffer.from(BASE).toString("base64url")}`,
    `FBPAIR2.${Buffer.from(BASE).toString("base64url")}.${CODE}`,
    `FBPAIR1.${Buffer.from("http://example.test").toString("base64url")}.${CODE}`,
    `FBPAIR1.${Buffer.from("https://user:pass@example.test").toString("base64url")}.${CODE}`,
    `FBPAIR1.${Buffer.from(BASE).toString("base64url")}.short`,
  ]) {
    assert.throws(() => parsePairingInvitation(invalid));
  }
});

test("connect persists before network and authorized status stores the existing token", async () => {
  let pendingAtFetch = null;
  let pendingToken = null;
  const requests = [];
  const fetchImpl = async (url, options) => {
    requests.push({ url, options });
    if (url.endsWith("/api/pairing/claim")) {
      pendingAtFetch = {
        ...(await inbox.getSetting(PAIRING_PENDING_KEY)),
      };
      pendingToken = pendingAtFetch.token;
      const body = JSON.parse(options.body);
      assert.equal(body.device_id, "dev-phone");
      assert.equal(body.device_name, "Redmi 10");
      assert.equal(body.token_hash.length, 64);
      assert.match(body.token_hash, /^[0-9a-f]{64}$/);
      assert.equal(body.code, CODE);
      assert.ok(!options.body.includes(pendingToken));
      return claimResponse();
    }
    return response({ jsonBody: { status: "authorized" } });
  };
  const { inbox, timers, manager } = await setup({ fetchImpl });

  await inbox.save({
    listingId: 1,
    url: "https://www.facebook.com/marketplace/item/1/",
    receivedAt: 1,
  });
  await inbox.putImage({
    imageId: "a".repeat(64),
    blob: new Blob([new Uint8Array([1])], { type: "image/webp" }),
    mimeType: "image/webp",
    sizeBytes: 1,
    sha256: "a".repeat(64),
    storedAt: 1,
  });

  const state = await manager.connect(invitation(), {
    deviceId: "dev-phone",
    deviceName: "Redmi 10",
  });
  assert.equal(state.phase, "waiting");
  assert.equal(pendingAtFetch.phase, "claiming");
  assert.equal(pendingAtFetch.invitation_code, invitation());
  assert.equal((await inbox.getSetting(PAIRING_PENDING_KEY)).phase, "waiting");
  assert.equal((await inbox.getSetting(PAIRING_PENDING_KEY)).invitation_code, null);

  await timers.runNext();
  const saved = await inbox.getSetting(IMAGE_API_SETTING_KEY);
  assert.equal(saved.token, pendingToken);
  assert.equal(saved.device_id, "dev-phone");
  assert.equal(saved.enabled, false);
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
  assert.equal((await inbox.list()).length, 1, "publication is preserved");
  assert.ok(await inbox.getImage("a".repeat(64)), "image is preserved");
  for (const request of requests) {
    assert.ok(request.url.startsWith("https://"));
    assert.equal(request.url.includes(pendingToken), false);
    assert.equal(request.url.includes("fbs1_"), false);
  }
});

test("lost claim response is retried with the same identity and token", async () => {
  const bodies = [];
  let calls = 0;
  const fetchImpl = async (_url, options) => {
    calls += 1;
    bodies.push(options.body);
    if (calls === 1) throw new Error("connection lost after request");
    return claimResponse();
  };
  const { inbox, timers, manager } = await setup({ fetchImpl });
  await manager.connect(invitation(), {
    deviceId: "dev-retry",
    deviceName: "Redmi",
  });
  const pendingBefore = await inbox.getSetting(PAIRING_PENDING_KEY);
  assert.equal(pendingBefore.phase, "claiming");
  assert.equal(pendingBefore.attempts, 1);

  await timers.runNext();
  const pendingAfter = await inbox.getSetting(PAIRING_PENDING_KEY);
  assert.equal(calls, 2);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(pendingAfter.token, pendingBefore.token);
  assert.equal(pendingAfter.claim_secret, pendingBefore.claim_secret);
  assert.equal(pendingAfter.pairing_id, "pair-1");
  manager.stop();
});

test("closing and reopening the PWA resumes the pending pairing without a new token", async () => {
  const { inbox, timers, manager } = await setup({
    fetchImpl: async () => claimResponse(),
  });
  await manager.connect(invitation(), {
    deviceId: "dev-resume",
    deviceName: "Redmi",
  });
  const pending = await inbox.getSetting(PAIRING_PENDING_KEY);
  manager.stop();

  const second = createPairingManager({
    inbox,
    fetchImpl: async () => response({ jsonBody: { status: "authorized" } }),
    cryptoImpl,
    now: () => 2000,
    setTimeoutImpl: timers.setTimeoutImpl,
    clearTimeoutImpl: timers.clearTimeoutImpl,
    onStateChange: () => {},
  });
  await second.load();
  await second.resume();
  const saved = await inbox.getSetting(IMAGE_API_SETTING_KEY);
  assert.equal(saved.token, pending.token);
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
  assert.equal((await second.snapshot()).phase, "connected");
});

test("origin confirmation is required for a new origin and cancels before fetch", async () => {
  const confirmed = [];
  let calls = 0;
  const { inbox, manager } = await setup({
    fetchImpl: async () => {
      calls += 1;
      return claimResponse();
    },
    confirmOrigin: async (parsed) => {
      confirmed.push(parsed.hostname);
      return false;
    },
  });
  const result = await manager.connect(invitation(), {
    deviceId: "dev-origin",
    deviceName: "Redmi",
  });
  assert.equal(result.phase, "origin_cancelled");
  assert.deepEqual(confirmed, ["pc-casa.tail9ab4d5.ts.net"]);
  assert.equal(calls, 0);
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
});

test("cancel removes the local pending state and keeps images", async () => {
  const { inbox, timers, manager } = await setup({
    fetchImpl: async () => claimResponse(),
  });
  await inbox.putImage({
    imageId: "b".repeat(64),
    blob: new Blob([new Uint8Array([2])], { type: "image/webp" }),
    mimeType: "image/webp",
    sizeBytes: 1,
    sha256: "b".repeat(64),
    storedAt: 1,
  });
  await manager.connect(invitation(), {
    deviceId: "dev-cancel",
    deviceName: "Redmi",
  });
  await manager.cancel();
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
  assert.ok(await inbox.getImage("b".repeat(64)));
  assert.equal(timers.entries().length, 0);
});

test("rejected status clears pending and preserves an existing connection", async () => {
  const { inbox, timers, manager } = await setup({
    fetchImpl: async (url) =>
      url.endsWith("/claim")
        ? claimResponse()
        : response({ jsonBody: { status: "rejected" } }),
  });
  const existing = {
    device_id: "old",
    api_base_url: BASE,
    token: "fbs1_existing",
    enabled: true,
  };
  await inbox.putSetting(IMAGE_API_SETTING_KEY, existing);
  await manager.connect(invitation(), {
    deviceId: "dev-reject",
    deviceName: "Redmi",
  });
  await timers.runNext();
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
  assert.deepEqual(await inbox.getSetting(IMAGE_API_SETTING_KEY), existing);
  assert.equal((await manager.snapshot()).phase, "rejected");
});

test("429 on status polling schedules a retry using Retry-After", async () => {
  const { timers, manager } = await setup({
    fetchImpl: async (url) =>
      url.endsWith("/claim")
        ? claimResponse()
        : response({ status: 429, headers: { "retry-after": "2" } }),
  });
  await manager.connect(invitation(), {
    deviceId: "dev-429",
    deviceName: "Redmi",
  });
  await timers.runNext();
  const entries = timers.entries();
  assert.equal(entries.length, 1);
  assert.equal(entries[0].delay, 2000);
  manager.stop();
});

test("pending local state can be loaded and expired without touching the API", async () => {
  const { inbox, manager } = await setup({
    fetchImpl: async () => claimResponse(),
    now: () => 5000,
  });
  await inbox.putSetting(PAIRING_PENDING_KEY, {
    phase: "waiting",
    api_base_url: BASE,
    device_id: "dev-expired",
    pairing_id: "pair-old",
    claim_secret: "secret-value-long-enough",
    token: "fbs1_pending",
    expires_at: "1970-01-01T00:00:00Z",
    attempts: 0,
  });
  await manager.load();
  const result = await manager.resume();
  assert.equal(result.phase, "expired");
  assert.equal(await inbox.getSetting(PAIRING_PENDING_KEY), null);
});
