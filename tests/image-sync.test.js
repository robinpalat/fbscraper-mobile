import test from "node:test";
import assert from "node:assert/strict";
import { webcrypto } from "node:crypto";

import "../src/inbox-core.js";
import {
  createImageSyncQueue,
  listingIdFromRecord,
  resolveApiUrl,
  sha256Hex,
  syncListingImage,
} from "../src/image-sync.js";

const Inbox = globalThis.FBScraperInbox;
const cryptoImpl = globalThis.crypto ?? webcrypto;
const API = "https://api.example.test";
const TOKEN = "fbs1_test-token";
const connection = {
  device_id: "dev-sync",
  api_base_url: API,
  token: TOKEN,
  enabled: true,
};
const tick = () => new Promise((resolve) => setImmediate(resolve));

function response({ status = 200, jsonBody, bytes, headers = {} } = {}) {
  const normalized = Object.fromEntries(
    Object.entries(headers).map(([key, value]) => [key.toLowerCase(), value])
  );
  const body =
    bytes === undefined || bytes === null
      ? null
      : bytes instanceof ArrayBuffer
        ? bytes
        : new Uint8Array(bytes).buffer;
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: {
      get: (name) => normalized[String(name).toLowerCase()] ?? null,
    },
    async json() {
      if (jsonBody === undefined) throw new Error("no json");
      return jsonBody;
    },
    async arrayBuffer() {
      if (body === null) throw new Error("no bytes");
      return body;
    },
  };
}

async function makeInbox(ids) {
  const inbox = Inbox.createInbox(Inbox.createMemoryBackend());
  for (const id of ids) {
    await inbox.save({
      listingId: id,
      url: `https://www.facebook.com/marketplace/item/${id}/`,
      receivedAt: id,
    });
  }
  return inbox;
}

async function makeImage(bytes = [1, 2, 3, 4]) {
  const buffer = new Uint8Array(bytes).buffer;
  return { buffer, imageId: await sha256Hex(buffer, cryptoImpl), bytes };
}

function availableMetadata(imageId, size) {
  return {
    status: "available",
    image_id: imageId,
    image_path: `/api/images/${imageId}`,
    mime_type: "image/webp",
    size_bytes: size,
  };
}

test("listing id is read only from the durable listing identity", async () => {
  const inbox = await makeInbox([7]);
  const [record] = await inbox.list();
  assert.equal(listingIdFromRecord(record), "7");
  assert.equal(listingIdFromRecord({ id: "url:https://x" }), null);
  assert.equal(listingIdFromRecord({ id: "listing:0" }), null);
  assert.equal(resolveApiUrl(API, "/api/images/abc/metadata").origin, API);
  assert.throws(() => resolveApiUrl(API, "https://evil.example/api/images/x"));
  assert.throws(() => resolveApiUrl("http://api.example.test", "/api/images/x"));
});

test("available image is downloaded, hashed, stored and linked", async () => {
  const inbox = await makeInbox([1]);
  const { buffer, imageId, bytes } = await makeImage();
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (url === `${API}/api/images/by-listing/1`) {
      return response({ jsonBody: availableMetadata(imageId, bytes.length) });
    }
    if (url === `${API}/api/images/${imageId}`) {
      return response({
        bytes: buffer,
        headers: {
          "content-type": "image/webp",
          "content-length": String(bytes.length),
        },
      });
    }
    throw new Error(`unexpected ${url}`);
  };
  const [record] = await inbox.list();
  const outcome = await syncListingImage(record, {
    inbox,
    connection,
    fetchImpl,
    cryptoImpl,
  });
  assert.equal(outcome.saved, true);
  const updated = await inbox.get(record.id);
  assert.equal(updated.imageId, imageId);
  assert.equal(updated.imageStatus, "available");
  const stored = await inbox.getImage(imageId);
  assert.equal(stored.sha256, imageId);
  assert.deepEqual(
    Array.from(new Uint8Array(await stored.blob.arrayBuffer())),
    [1, 2, 3, 4]
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[1].options.headers.Authorization, `Bearer ${TOKEN}`);
});

test("hash, MIME and size mismatches never become available", async () => {
  const cases = [
    {
      name: "hash_mismatch",
      metadata: async (imageId, size) => ({
        ...availableMetadata(imageId, size),
        image_id: "b".repeat(64),
        image_path: `/api/images/${"b".repeat(64)}`,
      }),
      imageHeaders: { "content-type": "image/webp" },
      expected: "hash_mismatch",
    },
    {
      name: "mime_mismatch",
      metadata: async (imageId, size) => availableMetadata(imageId, size),
      imageHeaders: { "content-type": "text/html" },
      expected: "mime_mismatch",
    },
    {
      name: "size_mismatch",
      metadata: async (imageId, size) => availableMetadata(imageId, size + 1),
      imageHeaders: { "content-type": "image/webp", "content-length": "4" },
      expected: "size_mismatch",
    },
  ];
  for (const scenario of cases) {
    const inbox = await makeInbox([2]);
    const { buffer, imageId } = await makeImage();
    const [record] = await inbox.list();
    const fetchImpl = async (url) => {
      if (url.endsWith("/by-listing/2")) {
        return response({ jsonBody: await scenario.metadata(imageId, 4) });
      }
      return response({ bytes: buffer, headers: scenario.imageHeaders });
    };
    const outcome = await syncListingImage(record, {
      inbox,
      connection,
      fetchImpl,
      cryptoImpl,
    });
    assert.equal(outcome.error, scenario.expected, scenario.name);
    const updated = await inbox.get(record.id);
    assert.equal(updated.imageStatus, "failed", scenario.name);
    assert.equal(await inbox.getImage(imageId), null, scenario.name);
  }
});

test("API states are preserved without repeated image requests", async () => {
  for (const status of ["none", "pending", "failed", "missing"]) {
    const inbox = await makeInbox([3]);
    const [record] = await inbox.list();
    let calls = 0;
    const fetchImpl = async (url) => {
      calls += 1;
      assert.ok(url.endsWith("/by-listing/3"));
      return response({ jsonBody: { status } });
    };
    const outcome = await syncListingImage(record, {
      inbox,
      connection,
      fetchImpl,
      cryptoImpl,
    });
    assert.equal(outcome.terminal, true);
    assert.equal(calls, 1);
    assert.equal((await inbox.get(record.id)).imageStatus, status);
  }
});

test("401 marks the connection invalid and stops the queue", async () => {
  const inbox = await makeInbox([4, 5]);
  let authInvalid = 0;
  const fetchImpl = async () => response({ status: 401 });
  const queue = createImageSyncQueue({
    inbox,
    fetchImpl,
    cryptoImpl,
    onAuthInvalid: () => {
      authInvalid += 1;
    },
  });
  queue.setConnection(connection);
  queue.enqueueAll(await inbox.list());
  await queue.waitForIdle();
  assert.equal(authInvalid, 1);
  assert.equal(queue.snapshot().authInvalid, true);
  assert.equal(queue.snapshot().enabled, false);
});

test("429 schedules a retry using Retry-After", async () => {
  const inbox = await makeInbox([6]);
  const [record] = await inbox.list();
  const timers = [];
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    return calls === 1
      ? response({ status: 429, headers: { "retry-after": "2" } })
      : response({ jsonBody: { status: "none" } });
  };
  const queue = createImageSyncQueue({
    inbox,
    fetchImpl,
    cryptoImpl,
    setTimeoutImpl: (callback, delay) => {
      timers.push({ callback, delay });
      return timers.length;
    },
    clearTimeoutImpl: (identifier) => {
      if (timers[identifier - 1]) timers[identifier - 1].cancelled = true;
    },
  });
  queue.setConnection(connection);
  queue.enqueue(record);
  await tick();
  assert.equal(timers.length, 1);
  assert.equal(timers[0].delay, 2000);
  timers[0].callback();
  await tick();
  await queue.waitForIdle();
  assert.equal(calls, 2);
  assert.equal((await inbox.get(record.id)).imageStatus, "none");
});

test("network failures retry with backoff and then recover", async () => {
  const inbox = await makeInbox([7]);
  const [record] = await inbox.list();
  let calls = 0;
  const fetchImpl = async () => {
    calls += 1;
    if (calls === 1) throw new Error("offline");
    return response({ jsonBody: { status: "none" } });
  };
  const queue = createImageSyncQueue({
    inbox,
    fetchImpl,
    cryptoImpl,
    retryDelaysMs: [0],
  });
  queue.setConnection(connection);
  queue.enqueue(record);
  await queue.waitForIdle();
  assert.equal(calls, 2);
  assert.equal((await inbox.get(record.id)).imageStatus, "none");
});

test("the queue never exceeds three concurrent downloads", async () => {
  const inbox = await makeInbox([8, 9, 10, 11, 12]);
  const resolvers = [];
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const fetchImpl = () =>
    new Promise((resolve) => {
      calls += 1;
      active += 1;
      maximum = Math.max(maximum, active);
      resolvers.push(() => {
        active -= 1;
        resolve(response({ jsonBody: { status: "none" } }));
      });
    });
  const queue = createImageSyncQueue({ inbox, fetchImpl, cryptoImpl });
  queue.setConnection(connection);
  queue.enqueueAll(await inbox.list());
  await tick();
  assert.equal(active, 3);
  while (resolvers.length) {
    const resolve = resolvers.shift();
    resolve();
    await tick();
  }
  await queue.waitForIdle();
  assert.equal(calls, 5);
  assert.equal(maximum, 3);
});

test("duplicate listing requests and duplicate image downloads are coalesced", async () => {
  const inbox = await makeInbox([13, 14]);
  const { buffer, imageId, bytes } = await makeImage([7, 7, 7]);
  let metadataCalls = 0;
  let imageCalls = 0;
  const fetchImpl = async (url) => {
    if (url.includes("/by-listing/")) {
      metadataCalls += 1;
      return response({ jsonBody: availableMetadata(imageId, bytes.length) });
    }
    imageCalls += 1;
    return response({
      bytes: buffer,
      headers: { "content-type": "image/webp" },
    });
  };
  const queue = createImageSyncQueue({ inbox, fetchImpl, cryptoImpl });
  queue.setConnection(connection);
  const [first] = await inbox.list();
  assert.equal(queue.enqueue(first), true);
  assert.equal(queue.enqueue(first), false);
  queue.enqueueAll(await inbox.list());
  await queue.waitForIdle();
  assert.equal(metadataCalls, 2); // one per listing, never twice for listing 13
  assert.equal(imageCalls, 1); // shared image_id
  assert.equal((await inbox.get(first.id)).imageStatus, "available");
});

test("disabled synchronization performs no API requests", async () => {
  const inbox = await makeInbox([15]);
  const [record] = await inbox.list();
  let calls = 0;
  const queue = createImageSyncQueue({
    inbox,
    fetchImpl: async () => {
      calls += 1;
      return response({ jsonBody: { status: "none" } });
    },
    cryptoImpl,
  });
  assert.equal(queue.enqueue(record), false);
  await tick();
  assert.equal(calls, 0);
});

test("a failed update keeps the previous local Blob", async () => {
  const inbox = await makeInbox([16]);
  const [record] = await inbox.list();
  const oldImageId = "a".repeat(64);
  await inbox.putImage({
    imageId: oldImageId,
    blob: new Blob([new Uint8Array([9, 9])], { type: "image/webp" }),
    mimeType: "image/webp",
    sizeBytes: 2,
    sha256: oldImageId,
    storedAt: 1,
  });
  await inbox.update(record.id, {
    imageId: oldImageId,
    imageStatus: "pending",
  });
  const current = await inbox.get(record.id);
  const outcome = await syncListingImage(current, {
    inbox,
    connection,
    fetchImpl: async () => {
      throw new Error("network down");
    },
    cryptoImpl,
  });
  assert.equal(outcome.transient, true);
  const preserved = await inbox.getImage(oldImageId);
  assert.ok(preserved?.blob);
  assert.equal((await inbox.get(record.id)).imageId, oldImageId);
});

test("inbox storage does not wait for a pending image download", async () => {
  const inbox = await makeInbox([]);
  let release;
  const fetchImpl = () =>
    new Promise((resolve) => {
      release = () => resolve(response({ jsonBody: { status: "none" } }));
    });
  const queue = createImageSyncQueue({ inbox, fetchImpl, cryptoImpl });
  queue.setConnection(connection);

  assert.equal(
    (await inbox.save({
      listingId: 17,
      url: "https://www.facebook.com/marketplace/item/17/",
      receivedAt: 17,
    })).saved,
    true
  );
  const [record] = await inbox.list();
  queue.enqueue(record);
  await tick();
  assert.equal(typeof release, "function");

  assert.equal(
    (await inbox.save({
      listingId: 18,
      url: "https://www.facebook.com/marketplace/item/18/",
      receivedAt: 18,
    })).saved,
    true
  );
  assert.equal((await inbox.list()).length, 2);

  release();
  await queue.waitForIdle();
});
