import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const source = readFileSync(
  new URL("../service-worker.js", import.meta.url),
  "utf8"
);
const inboxSource = readFileSync(
  new URL("../src/inbox-core.js", import.meta.url),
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
    importScripts() {},
    self: { addEventListener() {} },
  };
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(inboxSource, sandbox);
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

function memoryInbox(sw) {
  return sw.FBScraperInbox.createInbox(
    sw.FBScraperInbox.createMemoryBackend()
  );
}

const MULTI_ITEM = JSON.stringify({
  event_id: "run:9:new-listings",
  kind: "new_listing",
  title: "2 anuncios nuevos",
  items: [
    {
      listing_id: 1,
      url: "https://www.facebook.com/marketplace/item/1/",
      image_url: "https://scontent.example.fbcdn.net/1.jpg",
      title: "Bicicleta",
    },
    {
      listing_id: 2,
      url: "https://www.facebook.com/marketplace/item/2/",
    },
  ],
});

test("several items in one push create independent inbox entries", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);

  const result = await sw.handlePushData(
    MULTI_ITEM,
    sw.createMemoryStore(),
    inbox
  );

  assert.equal(result.shown, true);
  await result.inbox;
  const rows = await inbox.list();
  assert.equal(rows.length, 2);
  assert.equal(
    JSON.stringify(rows.map((row) => row.id).sort()),
    '["listing:1","listing:2"]'
  );
  const first = rows.find((row) => row.id === "listing:1");
  const second = rows.find((row) => row.id === "listing:2");
  assert.equal(first.imageUrl, "https://scontent.example.fbcdn.net/1.jpg");
  assert.equal(first.title, "Bicicleta");
  assert.equal(second.imageUrl, null);
  assert.equal(second.title, null);
});

test("a repeated event never duplicates inbox entries", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const store = sw.createMemoryStore();

  const first = await sw.handlePushData(MULTI_ITEM, store, inbox);
  await first.inbox;
  const second = await sw.handlePushData(MULTI_ITEM, store, inbox);
  await second.inbox;

  assert.equal(second.shown, false);
  assert.equal((await inbox.list()).length, 2);
});

test("an invalid image does not lose the publication", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const payload = JSON.stringify({
    items: [
      {
        listing_id: 5,
        url: "https://www.facebook.com/marketplace/item/5/",
        image_url: "http://insecure.example/5.jpg",
      },
    ],
  });

  const result = await sw.handlePushData(
    payload,
    sw.createMemoryStore(),
    inbox
  );
  await result.inbox;

  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, null);
});

test("an invalid publication URL is not stored but the notification is shown", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const payload = JSON.stringify({
    event_id: "run:10:new-listings",
    items: [
      {
        listing_id: 6,
        url: "https://evil.example/marketplace/item/6/",
      },
    ],
  });

  const result = await sw.handlePushData(
    payload,
    sw.createMemoryStore(),
    inbox
  );

  assert.equal(result.shown, true);
  await result.inbox;
  assert.equal((await inbox.list()).length, 0);
});

test("legacy payloads still create one inbox entry", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const payload = JSON.stringify({
    event_id: "run:11:new-listings",
    url: "https://www.facebook.com/marketplace/item/11/",
    listing_ids: [11],
  });

  const result = await sw.handlePushData(
    payload,
    sw.createMemoryStore(),
    inbox
  );
  await result.inbox;

  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "listing:11");
});

test("notification click always opens the PWA and never Facebook", async () => {
  const sw = loadServiceWorker();
  const scope = "https://robinpalat.github.io/fbscraper-mobile/";
  const opened = [];
  const clients = {
    matchAll: async () => [],
    openWindow: async (url) => {
      opened.push(url);
      return "opened";
    },
  };

  await sw.openNotificationTarget(clients, scope);
  await sw.openNotificationTarget(clients, scope);

  assert.deepEqual(opened, [scope, scope]);
});

test("notification click focuses an already open PWA", async () => {
  const sw = loadServiceWorker();
  const scope = "https://robinpalat.github.io/fbscraper-mobile/";
  let focused = 0;
  let opened = 0;
  const clients = {
    matchAll: async () => [
      {
        url: "https://robinpalat.github.io/fbscraper-mobile/#/home",
        focus: async () => {
          focused += 1;
          return "focused";
        },
      },
    ],
    openWindow: async () => {
      opened += 1;
      return "opened";
    },
  };

  assert.equal(await sw.openNotificationTarget(clients, scope), "focused");
  assert.equal(focused, 1);
  assert.equal(opened, 0);
});

test("the notification is shown before a slow inbox write finishes", async () => {
  const sw = loadServiceWorker();
  let release;
  const inbox = {
    savePayload: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const shown = [];
  const pending = sw.processPush(MULTI_ITEM, {
    store: sw.createMemoryStore(),
    inbox,
    clientsApi: { matchAll: async () => [] },
    showNotification: async (title) => {
      shown.push(title);
    },
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(shown, ["2 anuncios nuevos"]);

  release([{ saved: true }]);
  const result = await pending;
  assert.equal(result.inboxResults[0].saved, true);
});

test("inbox-updated is posted only after the write completes", async () => {
  const sw = loadServiceWorker();
  let release;
  const inbox = {
    savePayload: () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  };
  const messages = [];
  const clients = {
    matchAll: async () => [
      { postMessage: (message) => messages.push(message) },
    ],
  };
  const pending = sw.processPush(MULTI_ITEM, {
    store: sw.createMemoryStore(),
    inbox,
    clientsApi: clients,
    showNotification: async () => {},
  });

  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(messages, []);

  release([{ saved: true }]);
  await pending;
  assert.equal(messages.length, 1);
  assert.equal(messages[0].type, "inbox-updated");
});

test("no inbox-updated message when every item is a duplicate", async () => {
  const sw = loadServiceWorker();
  const inbox = sw.FBScraperInbox.createInbox(
    sw.FBScraperInbox.createMemoryBackend()
  );
  const messages = [];
  const options = {
    store: sw.createMemoryStore(),
    inbox,
    clientsApi: {
      matchAll: async () => [
        { postMessage: (message) => messages.push(message) },
      ],
    },
    showNotification: async () => {},
  };

  await sw.processPush(MULTI_ITEM, options);
  assert.equal(messages.length, 1);

  messages.length = 0;
  await sw.processPush(MULTI_ITEM, options);
  assert.deepEqual(messages, []);
});

test("an updated duplicate image refreshes the inbox without a new publication", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const messages = [];
  const options = {
    store: sw.createMemoryStore(),
    inbox,
    clientsApi: {
      matchAll: async () => [
        { postMessage: (message) => messages.push(message) },
      ],
    },
    showNotification: async () => {},
  };
  const url = "https://www.facebook.com/marketplace/item/901/";
  await inbox.save({ listingId: 901, url, receivedAt: 1234 });

  const payload = (eventId, imageUrl) =>
    JSON.stringify({
      event_id: eventId,
      items: [{ listing_id: 901, url, image_url: imageUrl }],
    });

  await sw.processPush(
    payload("test:push-check:update-1", "https://scontent.example/901.jpg"),
    options
  );
  assert.equal(messages.length, 1);
  let rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "listing:901");
  assert.equal(rows[0].receivedAt, 1234);
  assert.equal(rows[0].imageUrl, "https://scontent.example/901.jpg");

  // The same image must not produce another visual update.
  messages.length = 0;
  await sw.processPush(
    payload("test:push-check:update-2", "https://scontent.example/901.jpg"),
    options
  );
  assert.deepEqual(messages, []);

  // An invalid image neither replaces the stored one nor notifies.
  await sw.processPush(
    payload("test:push-check:update-3", "http://insecure.example/901.jpg"),
    options
  );
  assert.deepEqual(messages, []);
  rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, "https://scontent.example/901.jpg");
});

test("a failing inbox write still shows the notification", async () => {
  const sw = loadServiceWorker();
  const inbox = {
    savePayload: async () => {
      throw new Error("quota");
    },
  };
  const shown = [];
  const result = await sw.processPush(MULTI_ITEM, {
    store: sw.createMemoryStore(),
    inbox,
    clientsApi: { matchAll: async () => [] },
    showNotification: async (title) => {
      shown.push(title);
    },
  });

  assert.deepEqual(shown, ["2 anuncios nuevos"]);
  assert.equal(result.inboxResults[0].reason, "error");
});

test("a failing dedupe store never loses the inbox write", async () => {
  const sw = loadServiceWorker();
  const inbox = memoryInbox(sw);
  const store = {
    addIfAbsent: async () => {
      throw new Error("IndexedDB unavailable");
    },
  };

  const result = await sw.processPush(MULTI_ITEM, {
    store,
    inbox,
    showNotification: async () => {},
  });

  assert.equal(result.shown, true);
  assert.equal((await inbox.list()).length, 2);
});

test("consecutive events are each notified once", async () => {
  const sw = loadServiceWorker();
  const store = sw.createMemoryStore();
  const shown = [];
  const showNotification = async (title) => {
    shown.push(title);
  };
  const payload = (id) =>
    JSON.stringify({
      event_id: `run:${id}:new-listings`,
      title: `Evento ${id}`,
      url: `https://www.facebook.com/marketplace/item/${id}/`,
    });

  for (const id of [1, 2, 1]) {
    await sw.processPush(payload(id), { store, showNotification });
  }

  assert.deepEqual(shown, ["Evento 1", "Evento 2"]);
});
