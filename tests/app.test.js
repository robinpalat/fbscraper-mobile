import test from "node:test";
import assert from "node:assert/strict";

import "../src/inbox-core.js";
import { createImageSyncQueue } from "../src/image-sync.js";
import {
  clearInboxIfConfirmed,
  computeGlobalStatus,
  createInboxRefresher,
  createListingCard,
  createObjectUrlRegistry,
  canStartImageSync,
  createImageSyncStarter,
  fetchImageSyncPermission,
  imageApiControlState,
  imageApiStatusText,
  imageSyncPermissionFromStatus,
  listingImageSource,
  listingLinkAttributes,
  listingPrice,
  listingTitle,
  pairingStatusText,
  parseApiConnectionDocument,
  registerInboxRefresh,
  registerServiceWorkerMessages,
  routeFromHash,
  setupViewportHeight,
} from "../src/app.js";

function fakeTarget(extra = {}) {
  const listeners = new Map();
  return {
    ...extra,
    addEventListener(type, callback) {
      listeners.set(type, callback);
    },
    removeEventListener(type, callback) {
      if (listeners.get(type) === callback) listeners.delete(type);
    },
    emit(type, ...args) {
      listeners.get(type)?.(...args);
    },
    has(type) {
      return listeners.has(type);
    },
  };
}

test("listing links are canonical Facebook URLs opened safely", () => {
  const attributes = listingLinkAttributes(
    "https://www.facebook.com/marketplace/item/9/?ref=tracking"
  );

  assert.deepEqual(attributes, {
    href: "https://www.facebook.com/marketplace/item/9",
    target: "_blank",
    rel: "noopener noreferrer",
  });
  assert.equal(
    listingLinkAttributes("https://evil.example/marketplace/item/9/"),
    null
  );
  assert.equal(listingLinkAttributes("javascript:alert(1)"), null);
});

test("the global indicator is green only when every requirement is met", () => {
  const complete = {
    supported: true,
    permission: "granted",
    subscribed: true,
    imported: true,
    vapidConfigured: true,
  };
  assert.equal(computeGlobalStatus(complete).ok, true);
  for (const key of Object.keys(complete)) {
    const broken = { ...complete };
    if (key === "permission") broken.permission = "denied";
    else broken[key] = false;
    assert.equal(computeGlobalStatus(broken).ok, false, key);
  }
});

test("routes are parsed from the hash and default to home", () => {
  assert.equal(routeFromHash(""), "home");
  assert.equal(routeFromHash("#/home"), "home");
  assert.equal(routeFromHash("#/settings"), "settings");
  assert.equal(routeFromHash("#/status"), "status");
  assert.equal(routeFromHash("#/unknown"), "home");
  assert.equal(routeFromHash(null), "home");
});

test("the home viewport height follows the visual viewport", () => {
  const writes = [];
  const documentTarget = {
    documentElement: {
      style: {
        setProperty: (name, value) => writes.push([name, value]),
      },
    },
  };
  const visual = fakeTarget({ height: 640.4 });
  const windowTarget = fakeTarget({ innerHeight: 700, visualViewport: visual });

  const cleanup = setupViewportHeight(windowTarget, documentTarget);

  assert.deepEqual(writes.at(-1), ["--app-viewport-height", "640px"]);
  visual.emit("resize");
  assert.equal(writes.length, 1, "an unchanged height is not rewritten");

  visual.height = 600;
  visual.emit("resize");
  assert.deepEqual(writes.at(-1), ["--app-viewport-height", "600px"]);

  cleanup();
  assert.equal(visual.has("resize"), false);
});

test("the viewport height falls back to innerHeight without visualViewport", () => {
  const writes = [];
  const documentTarget = {
    documentElement: {
      style: {
        setProperty: (name, value) => writes.push([name, value]),
      },
    },
  };
  const windowTarget = fakeTarget({ innerHeight: 512 });

  setupViewportHeight(windowTarget, documentTarget);
  assert.deepEqual(writes.at(-1), ["--app-viewport-height", "512px"]);

  windowTarget.innerHeight = 480;
  windowTarget.emit("resize");
  assert.deepEqual(writes.at(-1), ["--app-viewport-height", "480px"]);
});

test("listing titles never fall back to the URL", () => {
  assert.equal(listingTitle({ title: "Bicicleta", url: "https://x" }), "Bicicleta");
  assert.equal(listingTitle({ title: "  ", url: "https://x" }), "Publicación sin título");
  assert.equal(listingTitle({ url: "https://x" }), "Publicación sin título");
  assert.equal(listingTitle({}), "Publicación sin título");
});

test("prices are shown only when present and are never ellipsized", () => {
  assert.equal(listingPrice({ price: "1.250 €" }), "1.250 €");
  assert.match(listingPrice({ price: 1250, currency: "EUR" }), /€/);
  const longPrice = `$${"9".repeat(60)}`;
  assert.equal(listingPrice({ price: longPrice }), longPrice);
  assert.equal(listingPrice({}), null);
  assert.equal(listingPrice({ price: null }), null);
  assert.equal(listingPrice({ price: "   " }), null);
});

test("clearing all listings requires confirmation", async () => {
  let cleared = 0;
  const inbox = { clear: async () => { cleared += 1; } };

  assert.equal(await clearInboxIfConfirmed(inbox, () => false, 3), false);
  assert.equal(cleared, 0);

  assert.equal(await clearInboxIfConfirmed(inbox, () => true, 3), true);
  assert.equal(cleared, 1);

  assert.equal(await clearInboxIfConfirmed(inbox, () => true, 0), false);
  assert.equal(cleared, 1);
});

test("the inbox refreshes on focus, pageshow and visible changes", () => {
  const windowTarget = fakeTarget();
  const documentTarget = fakeTarget({ hidden: true });
  let refreshes = 0;

  const unbind = registerInboxRefresh(
    windowTarget,
    documentTarget,
    () => {
      refreshes += 1;
    }
  );

  windowTarget.emit("focus");
  assert.equal(refreshes, 1);
  windowTarget.emit("pageshow");
  assert.equal(refreshes, 2);

  documentTarget.emit("visibilitychange");
  assert.equal(refreshes, 2); // hidden: no refresh
  documentTarget.hidden = false;
  documentTarget.emit("visibilitychange");
  assert.equal(refreshes, 3);

  unbind();
  assert.equal(windowTarget.has("focus"), false);
  assert.equal(documentTarget.has("visibilitychange"), false);
  windowTarget.emit("focus");
  assert.equal(refreshes, 3);
});

test("inbox-updated messages from the Service Worker refresh the inbox", () => {
  const serviceWorker = fakeTarget();
  let refreshes = 0;

  const unbind = registerServiceWorkerMessages(serviceWorker, () => {
    refreshes += 1;
  });

  serviceWorker.emit("message", { data: { type: "inbox-updated" } });
  serviceWorker.emit("message", { data: "inbox-updated" });
  serviceWorker.emit("message", { data: { type: "other" } });
  serviceWorker.emit("message", {});
  assert.equal(refreshes, 2);

  unbind();
  serviceWorker.emit("message", { data: { type: "inbox-updated" } });
  assert.equal(refreshes, 2);
});

test("inbox reads are serialized and a concurrent request is not lost", async () => {
  const resolvers = [];
  const rendered = [];
  let reads = 0;
  const refresh = createInboxRefresher(
    () =>
      new Promise((resolve) => {
        reads += 1;
        resolvers.push(resolve);
      }),
    (rows) => rendered.push(rows)
  );

  const first = refresh();
  const second = refresh();
  assert.equal(first, second, "concurrent refreshes share one read");
  assert.equal(reads, 1);

  resolvers.shift()(["one"]);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(reads, 2, "the queued request runs after the first read");
  assert.deepEqual(rendered, [["one"]]);

  resolvers.shift()(["two"]);
  await first;
  assert.deepEqual(rendered, [["one"], ["two"]]);
});


// ------------------------------------------- Phase 1 mobile API connection
const CONNECTION_DOCUMENT = {
  format: "fbscraper-api",
  version: 1,
  device_id: "dev-document",
  api_base_url: "https://pc-casa.tail9ab4d5.ts.net",
  token: "fbs1_test-token-value",
};

test("the API v1 connection document is parsed and validated", () => {
  const parsed = parseApiConnectionDocument(CONNECTION_DOCUMENT);
  assert.deepEqual(parsed, {
    format: "fbscraper-api",
    version: 1,
    device_id: "dev-document",
    api_base_url: "https://pc-casa.tail9ab4d5.ts.net",
    token: "fbs1_test-token-value",
  });
  assert.deepEqual(
    parseApiConnectionDocument(JSON.stringify(CONNECTION_DOCUMENT)),
    parsed
  );
});

test("invalid API connection documents are rejected", () => {
  const invalid = [
    "{not json",
    "[]",
    null,
    { ...CONNECTION_DOCUMENT, format: "other" },
    { ...CONNECTION_DOCUMENT, version: 2 },
    { ...CONNECTION_DOCUMENT, api_base_url: "http://example.test" },
    { ...CONNECTION_DOCUMENT, api_base_url: "not a url" },
    { ...CONNECTION_DOCUMENT, api_base_url: "https://user:pass@example.test" },
    { ...CONNECTION_DOCUMENT, token: "not-a-token" },
    { ...CONNECTION_DOCUMENT, token: "fbs1_" },
    { ...CONNECTION_DOCUMENT, device_id: "" },
    { ...CONNECTION_DOCUMENT, device_id: "d".repeat(65) },
  ];
  for (const field of [
    "format",
    "version",
    "device_id",
    "api_base_url",
    "token",
  ]) {
    const copy = { ...CONNECTION_DOCUMENT };
    delete copy[field];
    invalid.push(copy);
  }
  for (const document of invalid) {
    assert.throws(() => parseApiConnectionDocument(document));
  }
});

test("persistent images start disabled and require a valid connection", () => {
  assert.deepEqual(imageApiControlState(null), {
    canEnable: false,
    enabled: false,
  });
  assert.deepEqual(imageApiControlState({}), {
    canEnable: false,
    enabled: false,
  });
  const valid = {
    device_id: "dev-1",
    api_base_url: "https://example.test",
    token: "fbs1_test",
  };
  assert.deepEqual(imageApiControlState(valid), {
    canEnable: true,
    enabled: false,
  });
  assert.deepEqual(imageApiControlState({ ...valid, enabled: true }), {
    canEnable: true,
    enabled: true,
  });
  assert.equal(
    imageApiControlState({ ...valid, token: "invalid" }).canEnable,
    false
  );
  assert.equal(
    imageApiControlState({ ...valid, api_base_url: "http://example.test" })
      .canEnable,
    false
  );
});


// ------------------------------------------------ Phase 3 card rendering
class FakeElement {
  constructor(tagName) {
    this.tagName = tagName;
    this.children = [];
    this.parentNode = null;
    this.attributes = {};
    this.listeners = {};
    this.className = "";
    this.textContent = "";
    this.dataset = {};
    this.src = "";
  }
  append(...children) {
    for (const child of children) {
      child.parentNode = this;
      this.children.push(child);
    }
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  addEventListener(type, listener) {
    this.listeners[type] = listener;
  }
  replaceWith(replacement) {
    if (!this.parentNode) return;
    const siblings = this.parentNode.children;
    const index = siblings.indexOf(this);
    if (index < 0) return;
    siblings[index] = replacement;
    replacement.parentNode = this.parentNode;
    this.parentNode = null;
  }
  emit(type) {
    this.listeners[type]?.();
  }
}

function fakeDocument() {
  return {
    createElement: (tagName) => new FakeElement(tagName),
  };
}

function findElement(root, predicate) {
  if (predicate(root)) return root;
  for (const child of root.children) {
    const found = findElement(child, predicate);
    if (found) return found;
  }
  return null;
}

function allElements(root) {
  const result = [root];
  for (const child of root.children) result.push(...allElements(child));
  return result;
}

function fakeObjectUrls() {
  const created = [];
  const revoked = [];
  let sequence = 0;
  return {
    created,
    revoked,
    api: {
      createObjectURL(blob) {
        sequence += 1;
        const url = `blob:fake-${sequence}`;
        created.push({ url, blob });
        return url;
      },
      revokeObjectURL(url) {
        revoked.push(url);
      },
    },
  };
}

function withFakeDocument(callback) {
  const previous = globalThis.document;
  globalThis.document = fakeDocument();
  try {
    return callback();
  } finally {
    globalThis.document = previous;
  }
}

test("local Blob has priority and is rendered through one object URL", () => {
  const objectUrls = fakeObjectUrls();
  const registry = createObjectUrlRegistry(objectUrls.api);
  const record = {
    id: "listing:1",
    url: "https://www.facebook.com/marketplace/item/1",
    title: "Título",
    price: "10 €",
    imageId: "a".repeat(64),
    imageUrl: "https://cdn.example/1.jpg",
    localImage: { blob: { kind: "blob" }, sha256: "a".repeat(64) },
  };
  assert.equal(listingImageSource(record).kind, "local");
  withFakeDocument(() => {
    const card = createListingCard(record, { objectUrls: registry });
    const image = findElement(card, (element) => element.tagName === "img");
    assert.equal(image.src, "blob:fake-1");
    assert.equal(objectUrls.created.length, 1);
    const title = findElement(
      card,
      (element) => element.className === "listing-title"
    );
    assert.equal(title.textContent, "Título");
    const price = findElement(
      card,
      (element) => element.className === "listing-price"
    );
    assert.equal(price.textContent, "10 €");
    assert.ok(card.className.includes("listing-card"));
    assert.ok(!card.className.includes("compact"));
    // The title, price and square image keep this order inside the link.
    const link = findElement(
      card,
      (element) => element.className === "listing-link"
    );
    assert.deepEqual(
      link.children.map((child) => child.className),
      ["listing-title", "listing-price", "listing-thumb"]
    );
  });
});

test("remote image is used when no local Blob exists, and old records stay compatible", () => {
  const registry = createObjectUrlRegistry(fakeObjectUrls().api);
  const record = {
    id: "listing:2",
    url: "https://www.facebook.com/marketplace/item/2",
    title: "Antigua",
    imageUrl: "https://cdn.example/2.jpg",
  };
  assert.equal(listingImageSource(record).kind, "remote");
  withFakeDocument(() => {
    const card = createListingCard(record, { objectUrls: registry });
    assert.ok(!card.className.includes("compact"));
    const image = findElement(card, (element) => element.tagName === "img");
    assert.equal(image.src, "https://cdn.example/2.jpg");
  });
});

test("a record without any image renders the compact card without placeholders", () => {
  const registry = createObjectUrlRegistry(fakeObjectUrls().api);
  const record = {
    id: "listing:3",
    url: "https://www.facebook.com/marketplace/item/3",
    title: "Sin imagen",
  };
  withFakeDocument(() => {
    const card = createListingCard(record, { objectUrls: registry });
    assert.ok(card.className.includes("compact"));
    assert.equal(
      findElement(
        card,
        (element) => element.className === "listing-thumb"
      ),
      null
    );
    assert.equal(
      findElement(card, (element) => element.className === "compact-icon")
        .tagName,
      "img"
    );
    assert.equal(
      findElement(card, (element) => element.className.includes("compact-title"))
        .textContent,
      "Sin imagen"
    );
    assert.equal(
      findElement(
        card,
        (element) =>
          element.tagName === "button" &&
          element.getAttribute("aria-label") === "Eliminar publicación"
      ).tagName,
      "button"
    );
    assert.equal(allElements(card).some((element) => element.textContent.includes("imagen no disponible")), false);
    assert.equal(allElements(card).some((element) => element.className === "placeholder"), false);
  });
});

test("a compact card becomes a full card when a local image arrives", () => {
  const registry = createObjectUrlRegistry(fakeObjectUrls().api);
  const base = {
    id: "listing:4",
    url: "https://www.facebook.com/marketplace/item/4",
    title: "Transición",
    price: "5 €",
  };
  withFakeDocument(() => {
    const compact = createListingCard(base, { objectUrls: registry });
    assert.ok(compact.className.includes("compact"));
    const full = createListingCard(
      {
        ...base,
        imageId: "b".repeat(64),
        localImage: { blob: { kind: "blob" }, sha256: "b".repeat(64) },
      },
      { objectUrls: registry }
    );
    assert.ok(!full.className.includes("compact"));
    assert.equal(
      findElement(full, (element) => element.className === "listing-price")
        .textContent,
      "5 €"
    );
    assert.equal(
      findElement(full, (element) => element.tagName === "img").src,
      "blob:fake-1"
    );
  });
});

test("failed local and remote images degrade to the compact card", () => {
  const registry = createObjectUrlRegistry(fakeObjectUrls().api);
  const record = {
    id: "listing:5",
    url: "https://www.facebook.com/marketplace/item/5",
    title: "Fallback",
    price: "7 €",
    imageId: "c".repeat(64),
    imageUrl: "https://cdn.example/5.jpg",
    localImage: { blob: { kind: "blob" }, sha256: "c".repeat(64) },
  };
  withFakeDocument(() => {
    const card = createListingCard(record, { objectUrls: registry });
    const parent = new FakeElement("div");
    parent.append(card);
    const image = findElement(card, (element) => element.tagName === "img");
    image.emit("error");
    assert.equal(image.src, "https://cdn.example/5.jpg");
    image.emit("error");
    assert.ok(parent.children[0].className.includes("compact"));
    assert.equal(
      findElement(parent.children[0], (element) => element.className.includes("compact-title"))
        .textContent,
      "Fallback"
    );
    assert.equal(record.price, "7 €");
  });
});

test("object URLs are reused and revoked only when no longer used", () => {
  const fake = fakeObjectUrls();
  const registry = createObjectUrlRegistry(fake.api);
  const blob = { kind: "blob" };
  const first = registry.acquire("image-1", blob);
  const again = registry.acquire("image-1", blob);
  assert.equal(first, again);
  assert.equal(fake.created.length, 1);

  const second = registry.acquire("image-2", blob);
  registry.retain(new Set(["image-1"]));
  assert.deepEqual(fake.revoked, [second]);
  assert.equal(registry.get("image-1"), first);
  assert.equal(registry.get("image-2"), null);

  registry.retain(new Set());
  assert.deepEqual(fake.revoked, [second, first]);
  assert.equal(registry.size(), 0);
});


test("image API status messages are human and never expose technical state", () => {
  const messages = [
    imageApiStatusText(null),
    imageApiStatusText({ device_id: "dev-1", api_base_url: "https://example.test", token: "fbs1_x", enabled: false }),
    imageApiStatusText({ device_id: "dev-1", api_base_url: "https://example.test", token: "fbs1_x", enabled: true }),
    imageApiStatusText({ device_id: "dev-1", api_base_url: "https://example.test", token: "fbs1_x", enabled: false, authInvalid: true }),
  ];
  for (const message of messages) {
    for (const forbidden of ["401", "authInvalid", "pending", "missing", "failed", "device_id", "api_base_url", "fbs1_", "https://"]) {
      assert.equal(message.includes(forbidden), false, `${forbidden}: ${message}`);
    }
  }
  assert.match(messages[0], /Sin conectar/);
  assert.match(messages[1], /Activa la descarga automática/);
  assert.match(messages[2], /Las imágenes se guardarán/);
  assert.match(messages[3], /ya no tiene acceso/);
});


test("pairing status text is human and hides protocol details", () => {
  const messages = [
    pairingStatusText({ phase: "claiming" }),
    pairingStatusText({ phase: "waiting" }),
    pairingStatusText({ phase: "connected" }),
    pairingStatusText({ phase: "rejected" }),
    pairingStatusText({ phase: "expired" }),
    pairingStatusText({ phase: "cancelled" }),
    pairingStatusText({ phase: "error", last_error: "Sin conexión con el ordenador." }),
  ];
  for (const message of messages) {
    for (const forbidden of [
      "claim_secret",
      "pairing_id",
      "token_hash",
      "fbs1_",
      "api_base_url",
      "401",
      "pending",
      "missing",
      "failed",
    ]) {
      assert.equal(message.includes(forbidden), false, `${forbidden}: ${message}`);
    }
  }
  assert.match(messages[0], /Conectando/);
  assert.match(messages[1], /Esperando autorización/);
  assert.match(messages[2], /Teléfono conectado/);
  assert.match(messages[4], /caducado/);
});


test("image synchronization requires both the local toggle and Push permission", () => {
  const connection = {
    device_id: "dev-1",
    api_base_url: "https://example.test",
    token: "fbs1_test",
    enabled: true,
  };
  assert.equal(
    imageSyncPermissionFromStatus({
      channel: "push",
      image_sync_allowed: true,
    }),
    true
  );
  assert.equal(
    imageSyncPermissionFromStatus({
      channel: "telegram",
      image_sync_allowed: false,
    }),
    false
  );
  assert.equal(
    imageSyncPermissionFromStatus({
      channel: "push",
      image_sync_allowed: false,
    }),
    false
  );
  assert.equal(canStartImageSync(connection, { channel: "push", image_sync_allowed: true }), true);
  assert.equal(canStartImageSync(connection, { channel: "telegram", image_sync_allowed: false }), false);
  assert.equal(canStartImageSync({ ...connection, enabled: false }, { channel: "push", image_sync_allowed: true }), false);
  assert.equal(canStartImageSync(null, { channel: "push", image_sync_allowed: true }), false);
});

test("image sync starter stops for Telegram and resumes with the same connection", async () => {
  const Inbox = globalThis.FBScraperInbox;
  const inbox = Inbox.createInbox(Inbox.createMemoryBackend());
  await inbox.save({
    listingId: 9001,
    url: "https://www.facebook.com/marketplace/item/9001/",
    receivedAt: 1,
  });
  const connection = {
    device_id: "dev-resume",
    api_base_url: "https://api.example.test",
    token: "fbs1_resume",
    enabled: true,
  };
  let allowed = true;
  let fetchCalls = 0;
  const queue = createImageSyncQueue({
    inbox,
    permissionCheck: async () => allowed,
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        async json() {
          return { status: "pending" };
        },
      };
    },
  });
  const starter = createImageSyncStarter({
    getQueue: () => queue,
    getConnection: () => connection,
    gate: async () => allowed,
    listRecords: () => inbox.list(),
  });

  await starter();
  await queue.waitForIdle();
  const afterPush = fetchCalls;
  assert.ok(afterPush > 0);

  allowed = false;
  await starter();
  assert.equal((await queue.snapshot()).enabled, false);

  allowed = true;
  await starter();
  await queue.waitForIdle();
  assert.ok(fetchCalls > afterPush, "the same connection resumed the queue");
});

test("image sync starter fails closed on a status error and recovers later", async () => {
  const Inbox = globalThis.FBScraperInbox;
  const inbox = Inbox.createInbox(Inbox.createMemoryBackend());
  await inbox.save({
    listingId: 9002,
    url: "https://www.facebook.com/marketplace/item/9002/",
    receivedAt: 1,
  });
  const connection = { enabled: true, api_base_url: "https://api.example.test", token: "fbs1_x" };
  let gateMode = "error";
  let fetchCalls = 0;
  const queue = createImageSyncQueue({
    inbox,
    permissionCheck: async () => gateMode === "allow",
    fetchImpl: async () => {
      fetchCalls += 1;
      return {
        status: 200,
        ok: true,
        headers: { get: () => null },
        async json() {
          return { status: "pending" };
        },
      };
    },
  });
  const starter = createImageSyncStarter({
    getQueue: () => queue,
    getConnection: () => connection,
    gate: async () => {
      if (gateMode === "error") throw new Error("offline");
      return gateMode === "allow";
    },
    listRecords: () => inbox.list(),
  });

  await starter();
  assert.equal(fetchCalls, 0);
  assert.equal((await queue.snapshot()).enabled, false);

  gateMode = "allow";
  await starter();
  await queue.waitForIdle();
  assert.ok(fetchCalls > 0);
});

test("in-flight status requests are isolated per connection", async () => {
  const originalFetch = globalThis.fetch;
  const requests = [];
  globalThis.fetch = (url) =>
    new Promise((resolve) => {
      requests.push({ url, resolve });
    });
  try {
    const first = { api_base_url: "https://one.example.test", token: "fbs1_one" };
    const second = { api_base_url: "https://two.example.test", token: "fbs1_two" };
    const pendingFirst = fetchImageSyncPermission(first);
    const pendingFirstAgain = fetchImageSyncPermission(first);
    const pendingSecond = fetchImageSyncPermission(second);
    assert.equal(requests.length, 2, "same connection shares one request");
    void pendingFirstAgain;
    assert.equal(requests[0].url, "https://one.example.test/api/notifications/status");
    assert.equal(requests[1].url, "https://two.example.test/api/notifications/status");

    requests[0].resolve({
      status: 200,
      ok: true,
      async json() {
        return { channel: "push", image_sync_allowed: true };
      },
    });
    requests[1].resolve({
      status: 200,
      ok: true,
      async json() {
        return { channel: "telegram", image_sync_allowed: false };
      },
    });
    assert.deepEqual(await pendingFirst, {
      channel: "push",
      image_sync_allowed: true,
    });
    assert.deepEqual(await pendingSecond, {
      channel: "telegram",
      image_sync_allowed: false,
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});
