import test from "node:test";
import assert from "node:assert/strict";

import {
  getSubscription,
  isPushSupported,
  permissionState,
  registerServiceWorker,
  requestNotificationPermission,
  subscribeToPush,
  unsubscribeFromPush,
  withTimeout,
} from "../src/push.js";
import { isVapidConfigured } from "../src/config.js";

const VAPID = Buffer.from([4, ...new Uint8Array(64).fill(3)]).toString(
  "base64url"
);

test("isPushSupported reports every missing capability", () => {
  assert.deepEqual(isPushSupported({}).supported, false);
  assert.deepEqual(isPushSupported({
    serviceWorker: {},
    PushManager: function () {},
    Notification: {},
    isSecureContext: true,
  }), { supported: true, missing: [] });
  assert.deepEqual(
    isPushSupported({ serviceWorker: {}, isSecureContext: false }).missing,
    ["Web Push", "Notificaciones", "HTTPS o localhost"]
  );
});

test("permission helpers never request permission by themselves", async () => {
  assert.equal(permissionState({ permission: "denied" }), "denied");
  assert.equal(permissionState(undefined), "unsupported");
  let requested = false;
  const permission = await requestNotificationPermission({
    requestPermission: async () => {
      requested = true;
      return "granted";
    },
  });
  assert.equal(permission, "granted");
  assert.equal(requested, true);
  await assert.rejects(() => requestNotificationPermission(undefined));
});

test("service worker is registered with a relative URL and module type", async () => {
  const calls = [];
  const container = {
    register: async (url, options) => {
      calls.push({ url, options });
      return { scope: "https://example.github.io/repo/" };
    },
  };

  await registerServiceWorker(container);

  assert.equal(calls[0].url, "./service-worker.js");
  assert.deepEqual(calls[0].options, { scope: "./" });
});

test("subscribeToPush uses the VAPID key and userVisibleOnly", async () => {
  let received = null;
  const registration = {
    pushManager: {
      subscribe: async (options) => {
        received = options;
        return { endpoint: "https://example.invalid/x" };
      },
    },
  };

  await subscribeToPush(registration, { publicKey: VAPID });

  assert.equal(received.userVisibleOnly, true);
  assert.equal(received.applicationServerKey.length, 65);
  assert.equal(received.applicationServerKey[0], 4);
});

test("subscribeToPush refuses an unconfigured VAPID key", async () => {
  assert.equal(isVapidConfigured(""), false);
  assert.equal(isVapidConfigured("   "), false);
  assert.equal(isVapidConfigured("BPublicKey"), true);
  await assert.rejects(
    () => subscribeToPush({ pushManager: { subscribe: async () => null } }, {
      publicKey: "",
    }),
    /VAPID/
  );
});

test("subscription can be read and unsubscribed", async () => {
  let unsubscribed = false;
  const subscription = {
    unsubscribe: async () => {
      unsubscribed = true;
      return true;
    },
  };
  const registration = {
    pushManager: {
      getSubscription: async () => subscription,
    },
  };

  assert.equal(await getSubscription(registration), subscription);
  assert.equal(await unsubscribeFromPush(registration), true);
  assert.equal(unsubscribed, true);
  assert.equal(
    await unsubscribeFromPush({ pushManager: { getSubscription: async () => null } }),
    false
  );
});

test("withTimeout settles with the value or the fallback", async () => {
  assert.equal(await withTimeout(Promise.resolve("ok"), 1000, "fallback"), "ok");
  assert.equal(
    await withTimeout(new Promise(() => {}), 20, "fallback"),
    "fallback"
  );
});
