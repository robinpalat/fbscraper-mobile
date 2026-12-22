import test from "node:test";
import assert from "node:assert/strict";
import { IDBFactory } from "fake-indexeddb";

import "../src/inbox-core.js";

const Inbox = globalThis.FBScraperInbox;
const FACEBOOK = "https://www.facebook.com/marketplace/item/";

function indexedInbox() {
  const factory = new IDBFactory();
  return Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName: "inbox-test" })
  );
}

test("persists URL, image reference and reception date in IndexedDB", async () => {
  const inbox = indexedInbox();

  const result = await inbox.save({
    listingId: 101,
    url: `${FACEBOOK}101/?ref=tracking`,
    imageUrl: "https://scontent.example.fbcdn.net/image.jpg",
    receivedAt: 1000,
  });

  assert.deepEqual(result, { saved: true, id: "listing:101" });
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.deepEqual(rows[0], {
    id: "listing:101",
    url: `${FACEBOOK}101`,
    imageUrl: "https://scontent.example.fbcdn.net/image.jpg",
    title: null,
    receivedAt: 1000,
  });
});

test("records survive a new inbox instance (browser restart)", async () => {
  const factory = new IDBFactory();
  const first = Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName: "restart-test" })
  );
  await first.save({ listingId: 7, url: `${FACEBOOK}7/`, receivedAt: 50 });

  const second = Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName: "restart-test" })
  );
  const rows = await second.list();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "listing:7");
});

test("duplicates are rejected by listing id and by normalized URL", async () => {
  const inbox = indexedInbox();

  assert.equal(
    (await inbox.save({ listingId: 1, url: `${FACEBOOK}1/` })).saved,
    true
  );
  assert.deepEqual(
    await inbox.save({ listingId: 1, url: `${FACEBOOK}999/` }),
    { saved: false, reason: "duplicate", id: "listing:1" }
  );
  assert.deepEqual(
    await inbox.save({ listingId: 2, url: `${FACEBOOK}1/?other=1` }),
    { saved: false, reason: "duplicate", id: "listing:1" }
  );
  assert.equal((await inbox.list()).length, 1);
});

test("a duplicate without image adopts a new valid image", async () => {
  const inbox = indexedInbox();
  const url = `${FACEBOOK}71/`;
  await inbox.save({ listingId: 71, url, receivedAt: 10 });

  const result = await inbox.save({
    listingId: 71,
    url,
    imageUrl: "https://scontent.example/71.jpg",
    title: "No debe cambiar",
    receivedAt: 99,
  });

  assert.deepEqual(result, {
    saved: false,
    reason: "duplicate",
    id: "listing:71",
    updated: true,
  });
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].id, "listing:71");
  assert.equal(rows[0].imageUrl, "https://scontent.example/71.jpg");
  // Everything else keeps its original value.
  assert.equal(rows[0].title, null);
  assert.equal(rows[0].receivedAt, 10);
});

test("an expired image is replaced by a different valid one", async () => {
  const inbox = indexedInbox();
  const url = `${FACEBOOK}72/`;
  await inbox.save({
    listingId: 72,
    url,
    imageUrl: "https://scontent.example/old.jpg?oe=1",
  });

  const result = await inbox.save({
    listingId: 72,
    url,
    imageUrl: "https://scontent.example/new.jpg?oe=2",
  });

  assert.equal(result.updated, true);
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, "https://scontent.example/new.jpg?oe=2");
});

test("a duplicate never erases a stored image", async () => {
  const inbox = indexedInbox();
  const url = `${FACEBOOK}73/`;
  const image = "https://scontent.example/73.jpg";
  await inbox.save({ listingId: 73, url, imageUrl: image });

  for (const imageUrl of [
    undefined,
    null,
    "",
    "http://insecure.example/73.jpg",
    "javascript:alert(1)",
  ]) {
    const result = await inbox.save({ listingId: 73, url, imageUrl });
    assert.equal(result.updated, undefined);
    assert.equal(result.reason, "duplicate");
  }

  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, image);
});

test("the same image does not trigger an unnecessary update", async () => {
  const inbox = indexedInbox();
  const url = `${FACEBOOK}74/`;
  const image = "https://scontent.example/74.jpg";
  await inbox.save({ listingId: 74, url, imageUrl: image });

  const result = await inbox.save({ listingId: 74, url, imageUrl: image });

  assert.deepEqual(result, {
    saved: false,
    reason: "duplicate",
    id: "listing:74",
  });
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, image);
});

test("a new record with image keeps the current behaviour", async () => {
  const inbox = indexedInbox();
  const image = "https://scontent.example/75.jpg";

  const result = await inbox.save({
    listingId: 75,
    url: `${FACEBOOK}75/`,
    imageUrl: image,
  });

  assert.deepEqual(result, { saved: true, id: "listing:75" });
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, image);
});

test("the memory backend refreshes images without duplicating", async () => {
  const inbox = Inbox.createInbox(Inbox.createMemoryBackend());
  const url = `${FACEBOOK}76/`;
  await inbox.save({ listingId: 76, url });

  const result = await inbox.save({
    listingId: 76,
    url,
    imageUrl: "https://scontent.example/76.jpg",
  });

  assert.equal(result.updated, true);
  const rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].imageUrl, "https://scontent.example/76.jpg");
});

test("titles are stored when present and old records stay compatible", async () => {
  const inbox = indexedInbox();

  await inbox.save({
    listingId: 103,
    url: `${FACEBOOK}103/`,
    title: "Bicicleta usada",
  });
  await inbox.save({ listingId: 104, url: `${FACEBOOK}104/` });

  const rows = await inbox.list();
  const withTitle = rows.find((row) => row.id === "listing:103");
  const withoutTitle = rows.find((row) => row.id === "listing:104");
  assert.equal(withTitle.title, "Bicicleta usada");
  assert.equal(withoutTitle.title, null);
});

test("prices are stored and refreshed without losing the image", async () => {
  const inbox = indexedInbox();
  const url = `${FACEBOOK}105/`;
  const image = "https://scontent.example.fbcdn.net/105.jpg";

  await inbox.save({
    listingId: 105,
    url,
    imageUrl: image,
    title: "Mesa",
    price: "10 €",
  });
  let rows = await inbox.list();
  assert.equal(rows[0].price, "10 €");

  const result = await inbox.save({
    listingId: 105,
    url,
    price: 12,
    currency: "EUR",
  });
  assert.deepEqual(result, {
    saved: false,
    reason: "duplicate",
    id: "listing:105",
    updated: true,
  });

  rows = await inbox.list();
  assert.equal(rows.length, 1);
  assert.equal(rows[0].price, "12,00 €");
  assert.equal(rows[0].imageUrl, image);
  assert.equal(rows[0].title, "Mesa");
});

test("clearing the inbox deletes every listing but nothing else", async () => {
  const inbox = indexedInbox();
  await inbox.save({ listingId: 201, url: `${FACEBOOK}201/` });
  await inbox.save({ listingId: 202, url: `${FACEBOOK}202/` });

  const deleted = await inbox.clear();

  assert.equal(deleted, 2);
  assert.equal((await inbox.list()).length, 0);
});

test("individual deletion leaves the other entries untouched", async () => {
  const inbox = indexedInbox();
  await inbox.save({ listingId: 1, url: `${FACEBOOK}1/` });
  await inbox.save({ listingId: 2, url: `${FACEBOOK}2/` });

  assert.equal(await inbox.remove("listing:1"), true);

  const rows = await inbox.list();
  assert.deepEqual(rows.map((row) => row.id), ["listing:2"]);
  assert.equal(await inbox.remove("listing:1"), false);
});

test("entries never expire automatically", async () => {
  const factory = new IDBFactory();
  const backend = Inbox.createIndexedDbBackend(factory, {
    dbName: "expiry-test",
  });
  const inbox = Inbox.createInbox(backend);
  await inbox.save({ listingId: 1, url: `${FACEBOOK}1/`, receivedAt: 1 });

  const rows = await Inbox.createInbox(backend).list();

  assert.equal(rows.length, 1);
  assert.equal(rows[0].receivedAt, 1);
});

test("invalid or non-Facebook publication URLs are rejected", async () => {
  const inbox = indexedInbox();
  for (const url of [
    "javascript:alert(1)",
    "https://example.com/marketplace/item/1/",
    "https://facebook.com.evil.example/item/1/",
    "ftp://www.facebook.com/item/1/",
    "",
    null,
  ]) {
    assert.deepEqual(await inbox.save({ listingId: 1, url }), {
      saved: false,
      reason: "invalid-url",
    });
  }
  assert.equal((await inbox.list()).length, 0);
});

test("the domain policy accepts only Facebook hosts", () => {
  for (const url of [
    "https://www.facebook.com/marketplace/item/1/",
    "https://m.facebook.com/x",
    "https://facebook.com/x",
    "https://fb.com/x",
    "https://fb.watch/abc/",
    "http://www.facebook.com/x",
  ]) {
    assert.ok(Inbox.normalizeFacebookUrl(url), url);
  }
  for (const url of [
    "https://notfacebook.com/x",
    "https://facebook.com.evil.com/x",
    "https://evil.com/facebook.com",
  ]) {
    assert.equal(Inbox.normalizeFacebookUrl(url), null, url);
  }
});

test("one event with several items creates independent entries", async () => {
  const inbox = indexedInbox();

  const results = await inbox.savePayload({
    event_id: "run:1:new-listings",
    items: [
      {
        listing_id: 11,
        url: `${FACEBOOK}11/`,
        image_url: "https://scontent.example.fbcdn.net/11.jpg",
      },
      {
        listing_id: 12,
        url: `${FACEBOOK}12/`,
      },
    ],
  });

  assert.deepEqual(
    results.map((result) => result.saved),
    [true, true]
  );
  const rows = await inbox.list();
  assert.deepEqual(rows.map((row) => row.id).sort(), ["listing:11", "listing:12"]);
  const withImage = rows.find((row) => row.id === "listing:11");
  const withoutImage = rows.find((row) => row.id === "listing:12");
  assert.equal(withImage.imageUrl, "https://scontent.example.fbcdn.net/11.jpg");
  assert.equal(withoutImage.imageUrl, null);
});

test("a repeated event does not duplicate its publications", async () => {
  const inbox = indexedInbox();
  const payload = {
    event_id: "run:2:new-listings",
    items: [
      { listing_id: 21, url: `${FACEBOOK}21/` },
      { listing_id: 22, url: `${FACEBOOK}22/` },
    ],
  };

  await inbox.savePayload(payload);
  const second = await inbox.savePayload(payload);

  assert.deepEqual(
    second.map((result) => result.reason),
    ["duplicate", "duplicate"]
  );
  assert.equal((await inbox.list()).length, 2);
});

test("an invalid image is discarded but the publication is kept", async () => {
  const inbox = indexedInbox();

  await inbox.savePayload({
    items: [
      {
        listing_id: 31,
        url: `${FACEBOOK}31/`,
        image_url: "http://insecure.example/image.jpg",
      },
      {
        listing_id: 32,
        url: `${FACEBOOK}32/`,
        image_url: "javascript:alert(1)",
      },
    ],
  });

  const rows = await inbox.list();
  assert.equal(rows.length, 2);
  assert.ok(rows.every((row) => row.imageUrl === null));
});

test("long HTTPS images are kept and unsafe characters are encoded", async () => {
  const inbox = indexedInbox();
  const longImage = `https://scontent.example/${"a".repeat(2100)}.jpg`;

  await inbox.savePayload({
    items: [
      {
        listing_id: 33,
        url: `${FACEBOOK}33/`,
        image_url: longImage,
      },
      {
        listing_id: 34,
        url: `${FACEBOOK}34/`,
        image_url: "https://scontent.example/a b.jpg",
      },
    ],
  });

  const rows = await inbox.list();
  assert.equal(
    rows.find((row) => row.id === "listing:33").imageUrl,
    longImage
  );
  assert.equal(
    rows.find((row) => row.id === "listing:34").imageUrl,
    "https://scontent.example/a%20b.jpg"
  );
});

test("legacy payloads without items remain compatible", async () => {
  const inbox = indexedInbox();

  await inbox.savePayload({
    url: `${FACEBOOK}41/`,
    listing_ids: [41],
  });
  await inbox.savePayload({
    url: `${FACEBOOK}42/`,
    listing_ids: [42, 43],
  });

  const rows = await inbox.list();
  assert.deepEqual(rows.map((row) => row.id).sort(), [
    "listing:41",
    "url:https://www.facebook.com/marketplace/item/42",
  ]);
});

test("payloads without a URL create no entries", async () => {
  const inbox = indexedInbox();
  const results = await inbox.savePayload({ event_id: "run:3:new-listings" });
  assert.deepEqual(results, []);
  assert.equal((await inbox.list()).length, 0);
});

test("the memory backend keeps the same persisted semantics", async () => {
  const backend = Inbox.createMemoryBackend();
  const first = Inbox.createInbox(backend);
  await first.save({ listingId: 51, url: `${FACEBOOK}51/`, receivedAt: 10 });

  const second = Inbox.createInbox(backend);
  assert.equal((await second.list()).length, 1);
  assert.equal(await second.remove("listing:51"), true);
  assert.equal((await first.list()).length, 0);
});

// ------------------------------------------------- Phase 1 (mobile) storage
function rawOpen(factory, name, version, upgrade) {
  return new Promise((resolve, reject) => {
    const request = factory.open(name, version);
    request.onupgradeneeded = () => upgrade?.(request.result);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function rawTransaction(database, stores, mode, operation) {
  return new Promise((resolve, reject) => {
    const transaction = database.transaction(stores, mode);
    operation(transaction);
    transaction.oncomplete = () => resolve();
    transaction.onabort = () => reject(transaction.error);
  });
}

test("IndexedDB v1 listings survive the v2 upgrade", async () => {
  const factory = new IDBFactory();
  const dbName = "migration-v2-test";
  const legacy = await rawOpen(factory, dbName, 1, (database) => {
    const store = database.createObjectStore("listings", { keyPath: "id" });
    store.createIndex("url", "url", { unique: true });
    store.createIndex("receivedAt", "receivedAt");
  });
  await rawTransaction(legacy, "listings", "readwrite", (transaction) => {
    transaction.objectStore("listings").add({
      id: "listing:1",
      url: "https://www.facebook.com/marketplace/item/1",
      title: "Registro antiguo",
      imageUrl: "https://scontent.example/1.jpg",
      receivedAt: 1,
    });
  });
  legacy.close();

  const inbox = Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName })
  );
  const rows = await inbox.list();
  assert.deepEqual(rows, [
    {
      id: "listing:1",
      url: "https://www.facebook.com/marketplace/item/1",
      title: "Registro antiguo",
      imageUrl: "https://scontent.example/1.jpg",
      receivedAt: 1,
    },
  ]);
  assert.equal(await inbox.getSetting("imageApi"), null);
  assert.equal(await inbox.getImage("0".repeat(64)), null);

  const connection = {
    device_id: "dev-1",
    api_base_url: "https://pc-casa.tail9ab4d5.ts.net",
    token: "fbs1_test",
    enabled: false,
  };
  await inbox.putSetting("imageApi", connection);
  assert.deepEqual(await inbox.getSetting("imageApi"), connection);
});

test("API configuration and image blobs persist independently of listings", async () => {
  const factory = new IDBFactory();
  const dbName = "independent-stores-test";
  const first = Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName })
  );
  await first.save({
    listingId: 301,
    url: `${FACEBOOK}301/`,
    receivedAt: 10,
  });
  const blob = new Blob([new Uint8Array([1, 2, 3, 4])], {
    type: "image/webp",
  });
  const image = {
    imageId: "a".repeat(64),
    blob,
    mimeType: "image/webp",
    sizeBytes: 4,
    sha256: "a".repeat(64),
    storedAt: 1234,
  };
  await first.putImage(image);
  await first.putSetting("imageApi", {
    deviceId: "dev-1",
    apiBaseUrl: "https://example.test",
    token: "fbs1_test",
    enabled: true,
  });

  const second = Inbox.createInbox(
    Inbox.createIndexedDbBackend(factory, { dbName })
  );
  assert.equal((await second.list()).length, 1);
  assert.equal((await second.getSetting("imageApi")).enabled, true);
  const stored = await second.getImage(image.imageId);
  assert.equal(stored.mimeType, "image/webp");
  assert.equal(stored.sizeBytes, 4);
  assert.equal(stored.sha256, image.sha256);
  assert.deepEqual(
    Array.from(new Uint8Array(await stored.blob.arrayBuffer())),
    [1, 2, 3, 4]
  );

  await second.deleteSetting("imageApi");
  assert.equal(await second.getSetting("imageApi"), null);
  assert.equal((await second.list()).length, 1, "listings are preserved");
  assert.ok(await second.getImage(image.imageId), "images are preserved");
  assert.equal(await second.deleteImage(image.imageId), true);
  assert.equal(await second.getImage(image.imageId), null);
  assert.equal(await second.deleteImage(image.imageId), false);
});

test("image metadata fields are optional on listings", async () => {
  const inbox = indexedInbox();
  await inbox.save({
    listingId: 302,
    url: `${FACEBOOK}302/`,
    imageId: "b".repeat(64),
    imageStatus: "pending",
    imageUpdatedAt: 55,
    imageError: "network",
  });
  const [row] = await inbox.list();
  assert.equal(row.imageId, "b".repeat(64));
  assert.equal(row.imageStatus, "pending");
  assert.equal(row.imageUpdatedAt, 55);
  assert.equal(row.imageError, "network");
});
