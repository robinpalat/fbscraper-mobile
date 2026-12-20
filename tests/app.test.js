import test from "node:test";
import assert from "node:assert/strict";

import "../src/inbox-core.js";
import {
  listingLinkAttributes,
  registerInboxRefresh,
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
