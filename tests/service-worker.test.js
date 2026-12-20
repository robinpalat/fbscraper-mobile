import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(
  new URL("../service-worker.js", import.meta.url),
  "utf8"
);

function loadServiceWorker() {
  const sandbox = {
    console,
    URL,
    Date,
    Promise,
    Set,
    Number,
    JSON,
    queueMicrotask,
    self: { addEventListener() {} },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(source, sandbox);
  return sandbox;
}

const VALID = JSON.stringify({
  event_id: "run:7:new-listings",
  kind: "new_listing",
  title: "Nuevo anuncio",
  body: "Bici",
  url: "https://www.facebook.com/marketplace/item/7/",
});

test("a valid push is shown once", async () => {
  const sw = loadServiceWorker();
  const store = sw.createMemoryStore();

  const first = await sw.handlePushData(VALID, store);
  const second = await sw.handlePushData(VALID, store);

  assert.equal(first.shown, true);
  assert.equal(first.title, "Nuevo anuncio");
  assert.equal(second.shown, false);
  assert.equal(second.reason, "duplicate");
});

test("a payload without event_id is always shown", async () => {
  const sw = loadServiceWorker();
  const store = sw.createMemoryStore();
  const raw = JSON.stringify({ title: "Sin id" });

  assert.equal((await sw.handlePushData(raw, store)).shown, true);
  assert.equal((await sw.handlePushData(raw, store)).shown, true);
});

test("an invalid payload shows a generic notification", async () => {
  const sw = loadServiceWorker();
  const result = await sw.handlePushData("{broken", sw.createMemoryStore());

  assert.equal(result.shown, true);
  assert.equal(result.parsed.valid, false);
  assert.equal(result.title, "FBScraper");
  assert.equal(result.parsed.eventId, null);
});

test("notification options stay under the deployment subpath", () => {
  const sw = loadServiceWorker();
  const options = sw.notificationOptions(
    {
      body: "b",
      tag: "run:1:new-listings",
      eventId: "run:1:new-listings",
      url: null,
    },
    "https://robinpalat.github.io/fbscraper-mobile/"
  );

  assert.equal(options.tag, "run:1:new-listings");
  assert.equal(
    options.icon,
    "https://robinpalat.github.io/fbscraper-mobile/assets/icon-192.png"
  );
  assert.equal(options.data.event_id, "run:1:new-listings");
  assert.equal(options.data.url, null);
});

test("without event_id the notification has no tag", () => {
  const sw = loadServiceWorker();
  const options = sw.notificationOptions(
    { body: "", tag: null, eventId: null, url: null },
    "https://example.com/"
  );
  assert.equal(options.tag, undefined);
});

test("click focuses an open PWA or opens a new window", async () => {
  const sw = loadServiceWorker();
  const focused = [];
  const existing = {
    url: "https://user.github.io/repo/",
    focus: async () => {
      focused.push(true);
      return "focused";
    },
  };
  const clientsWithWindow = {
    matchAll: async () => [existing],
    openWindow: async () => "opened",
  };
  assert.equal(
    await sw.focusOrOpen(clientsWithWindow, "https://user.github.io/repo/"),
    "focused"
  );
  assert.deepEqual(focused, [true]);

  const opened = [];
  const clientsWithoutWindow = {
    matchAll: async () => [],
    openWindow: async (url) => {
      opened.push(url);
      return "opened";
    },
  };
  assert.equal(
    await sw.focusOrOpen(clientsWithoutWindow, "https://user.github.io/repo/"),
    "opened"
  );
  assert.deepEqual(opened, ["https://user.github.io/repo/"]);
});

test("click target is the PWA root of the current scope", () => {
  const sw = loadServiceWorker();
  assert.equal(
    sw.clickTarget("https://robinpalat.github.io/fbscraper-mobile/"),
    "https://robinpalat.github.io/fbscraper-mobile/"
  );
});

test("dedupe falls back to memory when IndexedDB fails", async () => {
  const sw = loadServiceWorker();
  const failingIndexedDb = {
    open() {
      const request = {};
      queueMicrotask(() => request.onerror?.());
      return request;
    },
  };
  const store = sw.createDedupeStore(failingIndexedDb);

  assert.equal(await store.addIfAbsent("event-1"), true);
  assert.equal(await store.addIfAbsent("event-1"), false);
});
