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
  // updateViaCache: "none" keeps GitHub Pages from serving a stale
  // service-worker.js (or its importScripts() dependencies) for up to ten
  // minutes after a deployment.
  return container.register(url, { scope, updateViaCache: "none" });
}

export function setupServiceWorkerUpdates({
  registration = null,
  windowTarget = globalThis.window,
  documentTarget = globalThis.document,
  serviceWorker = globalThis.navigator?.serviceWorker,
  isBusy = () => false,
  reload = () => globalThis.location?.reload?.(),
  onControllerChange = null,
} = {}) {
  let disposed = false;
  let reloadScheduled = false;
  let reloadPending = false;
  // clients.claim() also fires controllerchange on the very first install;
  // reloading then would be pointless.
  const hadController = Boolean(serviceWorker?.controller);

  const update = () => {
    if (disposed || isBusy()) return;
    if (typeof registration?.update !== "function") return;
    try {
      Promise.resolve(registration.update()).catch(() => {});
    } catch {
      // A failed check is retried on the next focus/visibility event.
    }
  };

  const runReload = () => {
    if (disposed || reloadScheduled) return;
    reloadScheduled = true;
    reloadPending = false;
    try {
      onControllerChange?.();
    } finally {
      reload();
    }
  };

  const onControllerChangeEvent = () => {
    if (!hadController) return;
    // Never interrupt an operation in progress (subscribe, unsubscribe...).
    if (isBusy()) {
      reloadPending = true;
      return;
    }
    runReload();
  };

  const onVisibilityChange = () => {
    if (!documentTarget?.hidden) update();
  };

  const onFocus = () => update();

  update();
  windowTarget?.addEventListener?.("focus", onFocus);
  documentTarget?.addEventListener?.("visibilitychange", onVisibilityChange);
  serviceWorker?.addEventListener?.(
    "controllerchange",
    onControllerChangeEvent
  );

  return {
    update,
    flush() {
      if (reloadPending) runReload();
    },
    dispose() {
      disposed = true;
      windowTarget?.removeEventListener?.("focus", onFocus);
      documentTarget?.removeEventListener?.(
        "visibilitychange",
        onVisibilityChange
      );
      serviceWorker?.removeEventListener?.(
        "controllerchange",
        onControllerChangeEvent
      );
    },
  };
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
