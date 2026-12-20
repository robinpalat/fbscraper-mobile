import test from "node:test";
import assert from "node:assert/strict";

import {
  getSubscription,
  isPushSupported,
  permissionState,
  registerServiceWorker,
  requestNotificationPermission,
  setupServiceWorkerUpdates,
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
  assert.deepEqual(calls[0].options, {
    scope: "./",
    updateViaCache: "none",
  });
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
    emit(type, event) {
      listeners.get(type)?.(event);
    },
    has(type) {
      return listeners.has(type);
    },
  };
}

test("service worker updates run on load, focus and becoming visible", () => {
  let updates = 0;
  const registration = {
    update: async () => {
      updates += 1;
    },
  };
  const windowTarget = fakeTarget();
  const documentTarget = fakeTarget({ hidden: true });
  const serviceWorker = fakeTarget({ controller: {} });
  const updatesApi = setupServiceWorkerUpdates({
    registration,
    windowTarget,
    documentTarget,
    serviceWorker,
    reload: () => {},
  });

  assert.equal(updates, 1);
  documentTarget.emit("visibilitychange");
  assert.equal(updates, 1, "hidden page does not check for updates");
  documentTarget.hidden = false;
  documentTarget.emit("visibilitychange");
  assert.equal(updates, 2);
  windowTarget.emit("focus");
  assert.equal(updates, 3);

  updatesApi.dispose();
  windowTarget.emit("focus");
  documentTarget.emit("visibilitychange");
  assert.equal(updates, 3);
  assert.equal(windowTarget.has("focus"), false);
  assert.equal(documentTarget.has("visibilitychange"), false);
});

test("controllerchange reloads once and never on the first install", () => {
  let reloads = 0;
  const reload = () => {
    reloads += 1;
  };
  const serviceWorker = fakeTarget({ controller: {} });
  setupServiceWorkerUpdates({
    registration: { update: async () => {} },
    windowTarget: fakeTarget(),
    documentTarget: fakeTarget({ hidden: false }),
    serviceWorker,
    reload,
  });

  serviceWorker.emit("controllerchange");
  serviceWorker.emit("controllerchange");
  assert.equal(reloads, 1);

  const freshInstall = fakeTarget({ controller: null });
  setupServiceWorkerUpdates({
    registration: { update: async () => {} },
    windowTarget: fakeTarget(),
    documentTarget: fakeTarget({ hidden: false }),
    serviceWorker: freshInstall,
    reload,
  });
  freshInstall.emit("controllerchange");
  assert.equal(reloads, 1, "clients.claim() alone must not reload");
});

test("a controller change waits for an operation in progress", () => {
  let reloads = 0;
  let busy = true;
  const serviceWorker = fakeTarget({ controller: {} });
  const updatesApi = setupServiceWorkerUpdates({
    registration: { update: async () => {} },
    windowTarget: fakeTarget(),
    documentTarget: fakeTarget({ hidden: false }),
    serviceWorker,
    isBusy: () => busy,
    reload: () => {
      reloads += 1;
    },
  });

  serviceWorker.emit("controllerchange");
  assert.equal(reloads, 0);
  busy = false;
  updatesApi.flush();
  assert.equal(reloads, 1);
  updatesApi.flush();
  assert.equal(reloads, 1, "a deferred change reloads only once");
});

test("a failing update check never breaks the page", async () => {
  const registration = {
    update: async () => {
      throw new Error("offline");
    },
  };
  assert.doesNotThrow(() =>
    setupServiceWorkerUpdates({
      registration,
      windowTarget: fakeTarget(),
      documentTarget: fakeTarget({ hidden: false }),
      serviceWorker: fakeTarget({ controller: {} }),
      reload: () => {},
    })
  );
  await new Promise((resolve) => setImmediate(resolve));
});

test("withTimeout settles with the value or the fallback", async () => {
  assert.equal(await withTimeout(Promise.resolve("ok"), 1000, "fallback"), "ok");
  assert.equal(
    await withTimeout(new Promise(() => {}), 20, "fallback"),
    "fallback"
  );
});
