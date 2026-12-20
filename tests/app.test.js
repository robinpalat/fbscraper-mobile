import test from "node:test";
import assert from "node:assert/strict";

import "../src/inbox-core.js";
import {
  clearInboxIfConfirmed,
  computeGlobalStatus,
  listingLinkAttributes,
  listingTitle,
  registerInboxRefresh,
  routeFromHash,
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
    emit(type) {
      listeners.get(type)?.();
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

test("listing titles never fall back to the URL", () => {
  assert.equal(listingTitle({ title: "Bicicleta", url: "https://x" }), "Bicicleta");
  assert.equal(listingTitle({ title: "  ", url: "https://x" }), "Publicación sin título");
  assert.equal(listingTitle({ url: "https://x" }), "Publicación sin título");
  assert.equal(listingTitle({}), "Publicación sin título");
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
