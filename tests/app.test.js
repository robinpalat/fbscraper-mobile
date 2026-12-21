import test from "node:test";
import assert from "node:assert/strict";

import "../src/inbox-core.js";
import {
  clearInboxIfConfirmed,
  computeGlobalStatus,
  createInboxRefresher,
  listingLinkAttributes,
  listingPrice,
  listingTitle,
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
