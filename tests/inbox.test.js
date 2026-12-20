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
