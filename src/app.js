// UI controller of FBScraper Mobile. No framework: only the small modules in
// this directory and the vendored QR encoder.

import {
  STORAGE_KEYS,
  VAPID_PUBLIC_KEY,
  isVapidConfigured,
} from "./config.js";
import {
  getSubscription,
  isPushSupported,
  permissionState,
  registerServiceWorker,
  requestNotificationPermission,
  subscribeToPush,
  unsubscribeFromPush,
  withTimeout,
} from "./push.js";
import {
  buildPairingPayload,
  getOrCreateDeviceId,
  pairingArtifacts,
} from "./subscription.js";

const state = {
  registration: null,
  subscription: null,
  pairingText: null,
};

let inbox = null;
try {
  const InboxApi = globalThis.FBScraperInbox;
  inbox = InboxApi
    ? InboxApi.createInbox(InboxApi.createIndexedDbBackend())
    : null;
} catch {
  // IndexedDB unavailable (private mode): the rest of the PWA still works.
  inbox = null;
}

function byId(id) {
  return document.getElementById(id);
}

function safeStorage() {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function setStatus(id, text, kind = "muted") {
  const element = byId(id);
  if (!element) return;
  element.textContent = text;
  element.dataset.kind = kind;
}

function showMessage(text, kind = "muted") {
  const element = byId("message");
  if (!element) return;
  element.textContent = text;
  element.dataset.kind = kind;
  element.hidden = !text;
}

function importedFlag() {
  try {
    return safeStorage()?.getItem(STORAGE_KEYS.imported) === "1";
  } catch {
    return false;
  }
}

function setImportedFlag(value) {
  try {
    if (value) safeStorage()?.setItem(STORAGE_KEYS.imported, "1");
    else safeStorage()?.removeItem(STORAGE_KEYS.imported);
  } catch {
    // Storage may be unavailable in private mode; the UI still works.
  }
}

function updatePermissionStatus() {
  const permission = permissionState();
  const labels = {
    granted: ["Permiso concedido", "ok"],
    denied: ["Permiso denegado; actívalo en los ajustes del navegador", "error"],
    default: ["Permiso no solicitado", "muted"],
    unsupported: ["Notificaciones no compatibles", "error"],
  };
  const [text, kind] = labels[permission] ?? labels.default;
  setStatus("status-permission", text, kind);
}

function updateLinkageStatus() {
  if (!state.subscription) {
    setStatus("status-linkage", "Sin suscripción", "muted");
    return;
  }
  if (importedFlag()) {
    setStatus(
      "status-linkage",
      "Importación confirmada manualmente en Debian (no verificada)",
      "ok"
    );
  } else {
    setStatus(
      "status-linkage",
      "Pendiente de importar en FBScraper Debian",
      "warning"
    );
  }
}

function updateSubscriptionStatus() {
  setStatus(
    "status-subscription",
    state.subscription
      ? "Suscripción Web Push activa en este navegador"
      : "Sin suscripción Web Push",
    state.subscription ? "ok" : "muted"
  );
}

function updateButtons() {
  const supported = isPushSupported().supported;
  byId("activate-button").disabled = !supported || !isVapidConfigured();
  byId("regenerate-button").disabled = !state.subscription;
  byId("unsubscribe-button").disabled = !state.subscription;
  byId("copy-button").disabled = !state.pairingText;
  byId("download-button").disabled = !state.pairingText;
  byId("imported-button").disabled = !state.pairingText || importedFlag();
}

function renderQr(text) {
  const container = byId("qr-container");
  if (!container) return;
  container.replaceChildren();
  const factory = window.qrcode;
  if (typeof factory !== "function") {
    container.textContent = "Generador de QR no disponible.";
    return;
  }
  if (factory.stringToBytesFuncs?.["UTF-8"]) {
    factory.stringToBytes = factory.stringToBytesFuncs["UTF-8"];
  }
  try {
    const qr = factory(0, "M");
    qr.addData(text);
    qr.make();
    container.innerHTML = qr.createSvgTag({
      cellSize: 5,
      margin: 4,
      scalable: true,
      alt: "Contenido de vinculación",
    });
  } catch {
    container.textContent = "No se pudo generar el QR.";
  }
}

function renderPairing() {
  if (!state.subscription) return;
  const payload = buildPairingPayload({
    deviceId: byId("device-id").textContent,
    name: byId("device-name").value,
    subscription: state.subscription,
  });
  const artifacts = pairingArtifacts(payload);
  state.pairingText = artifacts.json;
  byId("pairing-section").hidden = false;
  byId("pairing-json").textContent = artifacts.json;
  renderQr(artifacts.qr);
  updateLinkageStatus();
  updateButtons();
}

async function activate() {
  showMessage("");
  if (!isVapidConfigured(VAPID_PUBLIC_KEY)) {
    showMessage(
      "Falta configurar la clave pública VAPID en src/config.js.",
      "error"
    );
    return;
  }
  try {
    const permission = await requestNotificationPermission();
    updatePermissionStatus();
    if (permission !== "granted") {
      showMessage(
        "Sin permiso de notificaciones no se puede crear la suscripción.",
        "error"
      );
      return;
    }
    state.registration =
      state.registration ??
      (await withTimeout(registerServiceWorker(), 10000, null));
    if (!state.registration) {
      throw new Error("El Service Worker no respondió a tiempo.");
    }
    state.subscription = await subscribeToPush(state.registration);
    setImportedFlag(false);
    updateSubscriptionStatus();
    renderPairing();
    showMessage(
      "Suscripción creada. Importa el JSON en FBScraper Debian para vincularla.",
      "ok"
    );
  } catch (error) {
    showMessage(error?.message || "No se pudo crear la suscripción.", "error");
  }
}

async function unsubscribe() {
  const proceed =
    typeof window.confirm === "function"
      ? window.confirm("¿Desvincular este navegador de FBScraper?")
      : true;
  if (!proceed) return;
  try {
    await unsubscribeFromPush(state.registration);
    state.subscription = null;
    state.pairingText = null;
    setImportedFlag(false);
    byId("pairing-section").hidden = true;
    byId("pairing-json").textContent = "";
    byId("qr-container").replaceChildren();
    updateSubscriptionStatus();
    updateLinkageStatus();
    updateButtons();
    showMessage("Suscripción eliminada de este navegador.", "ok");
  } catch (error) {
    showMessage(error?.message || "No se pudo desvincular.", "error");
  }
}

async function copyPairing() {
  if (!state.pairingText) return;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(state.pairingText);
    } else {
      const area = document.createElement("textarea");
      area.value = state.pairingText;
      document.body.append(area);
      area.select();
      document.execCommand("copy");
      area.remove();
    }
    showMessage("JSON copiado al portapapeles.", "ok");
  } catch {
    showMessage("No se pudo copiar; selecciona el texto manualmente.", "error");
  }
}

function downloadPairing() {
  if (!state.pairingText) return;
  const blob = new Blob([state.pairingText], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "fbscraper-pairing.json";
  anchor.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function listingLinkAttributes(
  url,
  normalizeUrl = globalThis.FBScraperInbox?.normalizeFacebookUrl
) {
  const safe = typeof normalizeUrl === "function" ? normalizeUrl(url) : null;
  if (!safe) return null;
  return { href: safe, target: "_blank", rel: "noopener noreferrer" };
}

export function registerInboxRefresh(windowTarget, documentTarget, refresh) {
  if (
    !windowTarget?.addEventListener ||
    !documentTarget?.addEventListener ||
    typeof refresh !== "function"
  ) {
    return () => {};
  }
  const onFocus = () => refresh();
  const onVisibility = () => {
    if (!documentTarget.hidden) refresh();
  };
  windowTarget.addEventListener("focus", onFocus);
  windowTarget.addEventListener("pageshow", onFocus);
  documentTarget.addEventListener("visibilitychange", onVisibility);
  return () => {
    windowTarget.removeEventListener("focus", onFocus);
    windowTarget.removeEventListener("pageshow", onFocus);
    documentTarget.removeEventListener("visibilitychange", onVisibility);
  };
}

function inboxPlaceholder() {
  const placeholder = document.createElement("div");
  placeholder.className = "inbox-thumb placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  placeholder.textContent = "?";
  return placeholder;
}

function renderInbox(rows) {
  const list = byId("inbox-list");
  list.replaceChildren();
  byId("inbox-count").textContent = String(rows.length);
  byId("inbox-empty").hidden = rows.length > 0;
  byId("inbox-empty").textContent = "No hay publicaciones guardadas.";

  for (const record of rows) {
    const item = document.createElement("li");
    item.className = "inbox-item";

    let thumbnail;
    if (record.imageUrl) {
      thumbnail = document.createElement("div");
      thumbnail.className = "inbox-thumb";
      const image = document.createElement("img");
      image.src = record.imageUrl;
      image.alt = "";
      image.loading = "lazy";
      image.decoding = "async";
      image.referrerPolicy = "no-referrer";
      image.addEventListener(
        "error",
        () => thumbnail.replaceWith(inboxPlaceholder()),
        { once: true }
      );
      thumbnail.append(image);
    } else {
      thumbnail = inboxPlaceholder();
    }

    const content = document.createElement("div");
    content.className = "inbox-content";
    const attributes = listingLinkAttributes(record.url);
    const link = document.createElement("a");
    link.textContent = record.url;
    if (attributes) {
      link.href = attributes.href;
      link.target = attributes.target;
      link.rel = attributes.rel;
    } else {
      link.setAttribute("aria-disabled", "true");
    }
    content.append(link);

    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "inbox-remove";
    remove.textContent = "Eliminar";
    remove.setAttribute("aria-label", `Eliminar ${record.url}`);
    remove.addEventListener("click", async () => {
      try {
        await inbox?.remove(record.id);
        await refreshInbox();
      } catch {
        showMessage("No se pudo eliminar la publicación.", "error");
      }
    });

    item.append(thumbnail, content, remove);
    list.append(item);
  }
}

async function refreshInbox() {
  if (inbox === null) {
    byId("inbox-empty").textContent =
      "IndexedDB no está disponible; la bandeja no puede mostrarse.";
    return;
  }
  try {
    renderInbox(await inbox.list());
  } catch {
    byId("inbox-empty").hidden = false;
    byId("inbox-empty").textContent = "No se pudo leer la bandeja.";
  }
}

async function init() {
  const support = isPushSupported();
  setStatus(
    "status-support",
    support.supported
      ? "Navegador compatible"
      : `No compatible: falta ${support.missing.join(", ")}`,
    support.supported ? "ok" : "error"
  );
  updatePermissionStatus();

  registerInboxRefresh(window, document, refreshInbox);
  refreshInbox();

  const vapidReady = isVapidConfigured(VAPID_PUBLIC_KEY);
  byId("vapid-warning").hidden = vapidReady;
  if (!vapidReady) {
    byId("activate-button").title =
      "Configura la clave pública VAPID en src/config.js";
  }

  const deviceId = getOrCreateDeviceId(safeStorage());
  byId("device-id").textContent = deviceId;
  try {
    byId("device-name").value =
      safeStorage()?.getItem(STORAGE_KEYS.deviceName) ?? "";
  } catch {
    byId("device-name").value = "";
  }
  byId("device-name").addEventListener("change", (event) => {
    try {
      safeStorage()?.setItem(STORAGE_KEYS.deviceName, event.target.value);
    } catch {
      // Non-persistent in private mode.
    }
    if (state.subscription) {
      setImportedFlag(false);
      renderPairing();
    }
  });

  updateSubscriptionStatus();
  updateLinkageStatus();
  updateButtons();

  if (support.supported) {
    // Never block the interface on Service Worker registration: some
    // browsers resolve it slowly (or not at all in headless mode).
    registerServiceWorker()
      .then((registration) => {
        state.registration = registration;
        return getSubscription(registration).catch(() => null);
      })
      .then((subscription) => {
        state.subscription = subscription;
        if (subscription) {
          renderPairing();
        }
        updateSubscriptionStatus();
        updateLinkageStatus();
        updateButtons();
      })
      .catch((error) => {
        showMessage(
          error?.message || "No se pudo registrar el Service Worker.",
          "error"
        );
        updateSubscriptionStatus();
        updateLinkageStatus();
        updateButtons();
      });
  }

  byId("activate-button").addEventListener("click", activate);
  byId("regenerate-button").addEventListener("click", () => {
    setImportedFlag(false);
    renderPairing();
  });
  byId("unsubscribe-button").addEventListener("click", unsubscribe);
  byId("copy-button").addEventListener("click", copyPairing);
  byId("download-button").addEventListener("click", downloadPairing);
  byId("imported-button").addEventListener("click", () => {
    setImportedFlag(true);
    updateLinkageStatus();
    updateButtons();
    showMessage(
      "Confirmación manual guardada. La vinculación real depende de Debian.",
      "ok"
    );
  });
}

// The DOM entry point only runs in a browser.

if (typeof document !== "undefined") {
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
}
