import test from "node:test";
import assert from "node:assert/strict";

import {
  PairingError,
  buildPairingPayload,
  createDeviceId,
  getOrCreateDeviceId,
  isValidDeviceId,
  pairingArtifacts,
  pairingJson,
  subscriptionToPairingData,
  urlBase64ToUint8Array,
  validatePairingPayload,
} from "../src/subscription.js";

const P256DH = Buffer.from([4, ...new Uint8Array(64).fill(7)]).toString(
  "base64url"
);
const AUTH = Buffer.from(new Uint8Array(16).fill(9)).toString("base64url");
const ENDPOINT = "https://fcm.googleapis.com/fcm/send/abc";

function subscription() {
  return { endpoint: ENDPOINT, keys: { p256dh: P256DH, auth: AUTH } };
}

test("urlBase64ToUint8Array decodes an uncompressed P-256 key", () => {
  const decoded = urlBase64ToUint8Array(P256DH);
  assert.equal(decoded.length, 65);
  assert.equal(decoded[0], 4);
});

test("urlBase64ToUint8Array rejects invalid or short keys", () => {
  assert.throws(() => urlBase64ToUint8Array("not base64!"), PairingError);
  assert.throws(
    () => urlBase64ToUint8Array(Buffer.from([4, 1, 2]).toString("base64url")),
    PairingError
  );
});

test("device ids are valid, stable and persist in storage", () => {
  const storage = new Map();
  const adapter = {
    getItem: (key) => storage.get(key) ?? null,
    setItem: (key, value) => storage.set(key, value),
  };
  const cryptoImpl = { randomUUID: () => "1234-5678" };

  const first = getOrCreateDeviceId(adapter, cryptoImpl);
  const second = getOrCreateDeviceId(adapter, cryptoImpl);

  assert.equal(first, "android-1234-5678");
  assert.equal(second, first);
  assert.equal(isValidDeviceId(first), true);
});

test("device id falls back to getRandomValues without randomUUID", () => {
  const id = createDeviceId({
    getRandomValues: (bytes) => {
      bytes.fill(0xab);
      return bytes;
    },
  });
  assert.match(id, /^android-[0-9a-f]{32}$/);
  assert.equal(isValidDeviceId(id), true);
});

test("device id requires a crypto source", () => {
  assert.throws(() => createDeviceId({}), /criptográfica/);
});

test("subscriptionToPairingData accepts a PushSubscription-like object", () => {
  const data = subscriptionToPairingData({
    toJSON: () => subscription(),
  });
  assert.deepEqual(data, {
    endpoint: ENDPOINT,
    p256dh: P256DH,
    auth: AUTH,
  });
});

test("buildPairingPayload matches the Debian v1 contract", () => {
  const payload = buildPairingPayload({
    deviceId: "android-1",
    name: "  Pixel 8  ",
    subscription: subscription(),
  });

  assert.deepEqual(payload, {
    format: "fbscraper-push",
    version: 1,
    device_id: "android-1",
    name: "Pixel 8",
    endpoint: ENDPOINT,
    keys: { p256dh: P256DH, auth: AUTH },
  });
  assert.equal(validatePairingPayload(payload).device_id, "android-1");
});

test("the QR content and the displayed JSON are exactly the same string", () => {
  const payload = buildPairingPayload({
    deviceId: "android-1",
    subscription: subscription(),
  });

  const artifacts = pairingArtifacts(payload);

  assert.equal(artifacts.qr, artifacts.json);
  assert.equal(artifacts.json, pairingJson(payload));
  assert.deepEqual(JSON.parse(artifacts.qr), payload);
});

test("optional name is omitted when empty", () => {
  const payload = buildPairingPayload({
    deviceId: "android-1",
    name: "   ",
    subscription: subscription(),
  });
  assert.equal("name" in payload, false);
});

test("invalid pairing data is rejected", () => {
  const base = {
    format: "fbscraper-push",
    version: 1,
    device_id: "android-1",
    endpoint: ENDPOINT,
    keys: { p256dh: P256DH, auth: AUTH },
  };
  assert.throws(
    () => validatePairingPayload({ ...base, version: 2 }),
    PairingError
  );
  assert.throws(
    () => validatePairingPayload({ ...base, device_id: "bad id" }),
    PairingError
  );
  assert.throws(
    () => validatePairingPayload({ ...base, endpoint: "http://example.com/x" }),
    PairingError
  );
  assert.throws(
    () =>
      validatePairingPayload({
        ...base,
        endpoint: "https://127.0.0.1/x",
      }),
    PairingError
  );
  assert.throws(
    () =>
      validatePairingPayload({
        ...base,
        keys: { p256dh: "short", auth: AUTH },
      }),
    PairingError
  );
});
