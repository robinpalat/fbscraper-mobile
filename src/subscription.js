// Subscription helpers: VAPID key conversion, device identity, pairing payload
// and a mirror of the Debian-side validation (the Debian side is authoritative).

import { STORAGE_KEYS } from "./config.js";

export const PAIRING_FORMAT = "fbscraper-push";
export const PAIRING_VERSION = 1;
export const MAX_DEVICE_NAME_LENGTH = 120;
export const MAX_ENDPOINT_LENGTH = 2048;

const DEVICE_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const BASE64URL_RE = /^[A-Za-z0-9_-]+={0,2}$/;

export class PairingError extends Error {
  constructor(message) {
    super(message);
    this.name = "PairingError";
  }
}

export function isValidDeviceId(value) {
  const text = String(value ?? "").trim();
  return text.length > 0 && text.length <= 64 && DEVICE_ID_RE.test(text);
}

function randomHex(cryptoImpl, byteLength = 16) {
  const bytes = new Uint8Array(byteLength);
  cryptoImpl.getRandomValues(bytes);
  return Array.from(bytes, (value) => value.toString(16).padStart(2, "0")).join(
    ""
  );
}

export function createDeviceId(cryptoImpl = globalThis.crypto) {
  if (cryptoImpl?.randomUUID) {
    return `android-${cryptoImpl.randomUUID()}`;
  }
  if (cryptoImpl?.getRandomValues) {
    return `android-${randomHex(cryptoImpl)}`;
  }
  throw new Error("No hay una fuente criptográfica disponible.");
}

export function getOrCreateDeviceId(
  storage,
  cryptoImpl = globalThis.crypto
) {
  let existing = null;
  try {
    existing = storage?.getItem(STORAGE_KEYS.deviceId) ?? null;
  } catch {
    existing = null;
  }
  if (isValidDeviceId(existing)) {
    return existing;
  }
  const created = createDeviceId(cryptoImpl);
  try {
    storage?.setItem(STORAGE_KEYS.deviceId, created);
  } catch {
    // Private mode or a full quota: the id is still usable for this session.
  }
  return created;
}

function decodeBase64Url(value, field) {
  const text = String(value ?? "").trim();
  if (!text || text.length > 512 || !BASE64URL_RE.test(text)) {
    throw new PairingError(`La clave ${field} no es base64url válida.`);
  }
  const padded =
    text.replace(/-/g, "+").replace(/_/g, "/") +
    "=".repeat((4 - (text.length % 4)) % 4);
  let binary;
  try {
    binary = atob(padded);
  } catch {
    throw new PairingError(`La clave ${field} no es base64url válida.`);
  }
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function urlBase64ToUint8Array(value) {
  const decoded = decodeBase64Url(value, "VAPID");
  if (decoded.length !== 65 || decoded[0] !== 4) {
    throw new PairingError(
      "La clave pública VAPID debe ser un punto P-256 sin comprimir (65 bytes)."
    );
  }
  return decoded;
}

function normalizeName(value) {
  if (value === null || value === undefined) {
    return null;
  }
  const text = String(value).trim();
  if (!text) {
    return null;
  }
  if (
    text.length > MAX_DEVICE_NAME_LENGTH ||
    Array.from(text).some((character) => character.charCodeAt(0) < 32)
  ) {
    throw new PairingError("El nombre del dispositivo no es válido.");
  }
  return text;
}

function looksLikePrivateHost(hostname) {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".local")) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (ipv4) {
    const [a, b] = ipv4.slice(1).map(Number);
    return (
      a === 0 ||
      a === 10 ||
      a === 127 ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168)
    );
  }
  return (
    host.includes(":") &&
    (host === "::1" ||
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd"))
  );
}

export function validateEndpoint(value) {
  const text = String(value ?? "").trim();
  if (!text) {
    throw new PairingError("El endpoint está vacío.");
  }
  if (text.length > MAX_ENDPOINT_LENGTH || /\s/.test(text)) {
    throw new PairingError("El endpoint no es válido.");
  }
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new PairingError("El endpoint no es una URL válida.");
  }
  if (url.protocol !== "https:") {
    throw new PairingError("El endpoint debe usar HTTPS.");
  }
  if (url.username || url.password) {
    throw new PairingError("El endpoint no puede incluir credenciales.");
  }
  if (url.port && url.port !== "443") {
    throw new PairingError("El endpoint debe usar el puerto HTTPS estándar.");
  }
  if (!url.hostname) {
    throw new PairingError("El endpoint no tiene host.");
  }
  if (looksLikePrivateHost(url.hostname)) {
    throw new PairingError("El endpoint no puede apuntar a la máquina local.");
  }
  return text;
}

export function subscriptionToPairingData(subscription) {
  const data =
    subscription && typeof subscription.toJSON === "function"
      ? subscription.toJSON()
      : subscription;
  if (!data || typeof data !== "object") {
    throw new PairingError("La suscripción no es válida.");
  }
  const endpoint = String(data.endpoint ?? "").trim();
  const keys = data.keys ?? {};
  const p256dh = String(keys.p256dh ?? "").trim();
  const auth = String(keys.auth ?? "").trim();
  if (!endpoint || !p256dh || !auth) {
    throw new PairingError("La suscripción está incompleta.");
  }
  return { endpoint, p256dh, auth };
}

export function validatePairingPayload(data) {
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new PairingError("El contenido debe ser un objeto JSON.");
  }
  if (data.format !== undefined && data.format !== PAIRING_FORMAT) {
    throw new PairingError("El formato de vinculación no es compatible.");
  }
  if (data.version !== PAIRING_VERSION) {
    throw new PairingError(
      `Solo se admite la versión ${PAIRING_VERSION} del formato.`
    );
  }
  if (!isValidDeviceId(data.device_id)) {
    throw new PairingError("El identificador del dispositivo no es válido.");
  }
  const endpoint = validateEndpoint(data.endpoint);
  const keys = data.keys ?? {};
  const p256dh = String(keys.p256dh ?? "").trim();
  const auth = String(keys.auth ?? "").trim();
  const decodedP256dh = decodeBase64Url(p256dh, "p256dh");
  if (decodedP256dh.length !== 65 || decodedP256dh[0] !== 4) {
    throw new PairingError(
      "La clave p256dh debe ser un punto P-256 sin comprimir (65 bytes)."
    );
  }
  const decodedAuth = decodeBase64Url(auth, "auth");
  if (decodedAuth.length !== 16) {
    throw new PairingError("La clave auth debe tener 16 bytes.");
  }
  const name = normalizeName(data.name);
  const normalized = {
    format: PAIRING_FORMAT,
    version: PAIRING_VERSION,
    device_id: String(data.device_id).trim(),
    endpoint,
    keys: { p256dh, auth },
  };
  if (name) {
    normalized.name = name;
  }
  return normalized;
}

export function buildPairingPayload({ deviceId, name, subscription }) {
  const subscriptionData = subscriptionToPairingData(subscription);
  const payload = {
    format: PAIRING_FORMAT,
    version: PAIRING_VERSION,
    device_id: String(deviceId ?? "").trim(),
    endpoint: subscriptionData.endpoint,
    keys: {
      p256dh: subscriptionData.p256dh,
      auth: subscriptionData.auth,
    },
  };
  const normalizedName = normalizeName(name);
  if (normalizedName) {
    payload.name = normalizedName;
  }
  return validatePairingPayload(payload);
}

export function pairingJson(payload) {
  return JSON.stringify(validatePairingPayload(payload));
}

export function pairingArtifacts(payload) {
  // One single serialization feeds the QR, the text, the clipboard and the
  // downloaded file: they can never diverge.
  const json = pairingJson(payload);
  return { json, qr: json };
}
