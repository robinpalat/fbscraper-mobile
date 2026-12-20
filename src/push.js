// Browser-facing Web Push helpers. Everything here is testable with plain
// objects: no real VAPID key and no real notification is used in the tests.

import {
  SERVICE_WORKER_SCOPE,
  SERVICE_WORKER_URL,
  VAPID_PUBLIC_KEY,
  isVapidConfigured,
} from "./config.js";
import { urlBase64ToUint8Array } from "./subscription.js";

export function isPushSupported(environment = {}) {
  const serviceWorker =
    environment.serviceWorker ?? globalThis.navigator?.serviceWorker;
  const pushManager = environment.PushManager ?? globalThis.PushManager;
  const notifications = environment.Notification ?? globalThis.Notification;
  const secureContext =
    environment.isSecureContext ?? globalThis.isSecureContext;

  const missing = [];
  if (!serviceWorker) missing.push("Service Worker");
  if (!pushManager) missing.push("Web Push");
  if (!notifications) missing.push("Notificaciones");
  if (!secureContext) missing.push("HTTPS o localhost");

  return { supported: missing.length === 0, missing };
}

export function permissionState(NotificationApi = globalThis.Notification) {
  if (!NotificationApi) return "unsupported";
  return NotificationApi.permission ?? "default";
}

export async function requestNotificationPermission(
  NotificationApi = globalThis.Notification
) {
  if (!NotificationApi?.requestPermission) {
    throw new Error("Este navegador no permite solicitar notificaciones.");
  }
  return NotificationApi.requestPermission();
}

export async function registerServiceWorker(
  container = globalThis.navigator?.serviceWorker,
  url = SERVICE_WORKER_URL,
  scope = SERVICE_WORKER_SCOPE
) {
  if (!container?.register) {
    throw new Error("Este navegador no soporta Service Workers.");
  }
  return container.register(url, { scope });
}

export async function subscribeToPush(
  registration,
  { publicKey = VAPID_PUBLIC_KEY } = {}
) {
  if (!isVapidConfigured(publicKey)) {
    throw new Error(
      "Falta configurar la clave pública VAPID en src/config.js."
    );
  }
  const manager = registration?.pushManager;
  if (!manager?.subscribe) {
    throw new Error("El Service Worker no expone PushManager.");
  }
  const applicationServerKey = urlBase64ToUint8Array(publicKey);
  return manager.subscribe({
    userVisibleOnly: true,
    applicationServerKey,
  });
}

export async function getSubscription(registration) {
  if (!registration?.pushManager?.getSubscription) {
    return null;
  }
  return registration.pushManager.getSubscription();
}

export async function unsubscribeFromPush(registration) {
  const subscription = await getSubscription(registration);
  if (!subscription) return false;
  return subscription.unsubscribe();
}

export function withTimeout(promise, milliseconds, fallback) {
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), milliseconds);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() =>
    clearTimeout(timer)
  );
}
