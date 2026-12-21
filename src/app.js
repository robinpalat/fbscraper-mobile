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
  setupServiceWorkerUpdates,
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
  route: "home",
  inboxCount: 0,
  busy: false,
};

let serviceWorkerUpdates = null;

const ROUTES = Object.freeze(["home", "settings", "status"]);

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

export function routeFromHash(hash) {
  const value = String(hash || "")
    .replace(/^#\/?/, "")
    .trim();
  return ROUTES.includes(value) ? value : "home";
}

function setRoute(route) {
  const next = ROUTES.includes(route) ? route : "home";
  state.route = next;
  for (const name of ROUTES) {
    const view = byId(`view-${name}`);
    if (view) view.hidden = name !== next;
  }
  const actions = document.querySelector(".header-actions");
  if (actions) actions.hidden = next !== "home";
  document.body.dataset.route = next;
  if (next === "status") renderStatusPage();
  if (next === "home") refreshInbox();
}

function navigate(route) {
  if (route === state.route) return;
  history.pushState({ fromApp: true, route }, "", `#/${route}`);
  setRoute(route);
}

function backToHome() {
  if (history.state?.fromApp) {
    history.back();
    return;
  }
  history.replaceState({ fromApp: false, route: "home" }, "", "#/home");
  setRoute("home");
}

export function computeGlobalStatus({
  supported = false,
  permission = "default",
  subscribed = false,
  imported = false,
  vapidConfigured = false,
} = {}) {
  const permissionGranted = permission === "granted";
  return {
    ok: Boolean(
      supported && vapidConfigured && permissionGranted && subscribed && imported
    ),
    supported: Boolean(supported),
    vapidConfigured: Boolean(vapidConfigured),
    permissionGranted,
    subscribed: Boolean(subscribed),
    imported: Boolean(imported),
  };
}

function setStatusDetail(id, text) {
  const element = byId(id);
  if (element) element.textContent = text;
}

function setStatusBullet(id, kind) {
  const element = byId(id);
  if (element) element.dataset.kind = kind;
}

function renderStatusPage() {
  const support = isPushSupported();
  const permission = permissionState();
  const subscribed = Boolean(state.subscription);
  const imported = importedFlag();
  const vapidConfigured = isVapidConfigured(VAPID_PUBLIC_KEY);

  if (support.supported) {
    setStatus("status-support", "Compatible", "ok");
    setStatusDetail("status-support-detail", "");
  } else {
    setStatus("status-support", "No compatible", "error");
    setStatusDetail(
      "status-support-detail",
      `Falta: ${support.missing.join(", ")}.`
    );
  }
  setStatusBullet(
    "status-bullet-support",
    support.supported ? "ok" : "error"
  );

  const permissionLabels = {
    granted: ["Concedido", "ok", ""],
    denied: [
      "Denegado",
      "error",
      "Actívalo en los ajustes del navegador Android.",
    ],
    default: [
      "No solicitado",
      "warning",
      "Actívalo desde Configuración pulsando «Activar notificaciones».",
    ],
    unsupported: ["No compatible", "error", ""],
  };
  const [permissionText, permissionKind, permissionDetail] =
    permissionLabels[permission] ?? permissionLabels.default;
  setStatus("status-permission", permissionText, permissionKind);
  setStatusDetail("status-permission-detail", permissionDetail);
  setStatusBullet("status-bullet-permission", permissionKind);

  if (subscribed) {
    setStatus("status-subscription", "Activa en este navegador", "ok");
    setStatusDetail("status-subscription-detail", "");
    setStatusBullet("status-bullet-subscription", "ok");
  } else {
    setStatus("status-subscription", "Sin suscripción", "warning");
    setStatusDetail(
      "status-subscription-detail",
      vapidConfigured
        ? "Actívala desde Configuración."
        : "Falta la clave pública VAPID en la configuración."
    );
    setStatusBullet("status-bullet-subscription", "warning");
  }

  if (!subscribed) {
    setStatus("status-linkage", "Sin suscripción", "muted");
    setStatusDetail(
      "status-linkage-detail",
      "Primero crea la suscripción Web Push."
    );
    setStatusBullet("status-bullet-linkage", "muted");
  } else if (imported) {
    setStatus("status-linkage", "Importación confirmada manualmente", "ok");
    setStatusDetail(
      "status-linkage-detail",
      "No verificada: depende de que Debian la haya importado."
    );
    setStatusBullet("status-bullet-linkage", "ok");
  } else {
    setStatus("status-linkage", "Pendiente de importar en Debian", "warning");
    setStatusDetail(
      "status-linkage-detail",
      "Copia el JSON y vincúlalo en FBScraper Debian."
    );
    setStatusBullet("status-bullet-linkage", "warning");
  }

  const global = computeGlobalStatus({
    supported: support.supported,
    permission,
    subscribed,
    imported,
    vapidConfigured,
  });
  const dot = byId("status-dot");
  if (dot) dot.dataset.kind = global.ok ? "ok" : "error";
  byId("status-button")?.setAttribute(
    "aria-label",
    global.ok ? "Estado: todo correcto" : "Estado: hay requisitos pendientes"
  );
}

// Compatibility wrappers: existing call sites only need a status refresh.
function updatePermissionStatus() {
  renderStatusPage();
}

function updateLinkageStatus() {
  renderStatusPage();
}

function updateSubscriptionStatus() {
  renderStatusPage();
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

async function withBusy(operation) {
  state.busy = true;
  try {
    return await operation();
  } finally {
    state.busy = false;
    // A Service Worker update that arrived meanwhile reloads only now.
    serviceWorkerUpdates?.flush();
  }
}

async function activate() {
  await withBusy(async () => {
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
      showMessage(
        error?.message || "No se pudo crear la suscripción.",
        "error"
      );
    }
  });
}

async function unsubscribe() {
  const proceed =
    typeof window.confirm === "function"
      ? window.confirm("¿Desvincular este navegador de FBScraper?")
      : true;
  if (!proceed) return;
  await withBusy(async () => {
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
  });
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

export function registerServiceWorkerMessages(container, onInboxUpdated) {
  if (
    !container?.addEventListener ||
    !container?.removeEventListener ||
    typeof onInboxUpdated !== "function"
  ) {
    return () => {};
  }
  const onMessage = (event) => {
    const data = event?.data;
    if (data === "inbox-updated" || data?.type === "inbox-updated") {
      onInboxUpdated();
    }
  };
  container.addEventListener("message", onMessage);
  return () => container.removeEventListener("message", onMessage);
}

// Keeps the home layout tied to the real visual viewport. Android can report
// a stale dynamic viewport during startup, which would push the footer below
// the visible area; visualViewport is the most precise source when available.
export function setupViewportHeight(windowTarget, documentTarget) {
  const root = documentTarget?.documentElement;
  if (
    !windowTarget?.addEventListener ||
    !root?.style ||
    typeof root.style.setProperty !== "function"
  ) {
    return () => {};
  }

  let applied = null;
  const apply = () => {
    const visual = windowTarget.visualViewport;
    const visualHeight = Number(visual?.height);
    const height =
      Number.isFinite(visualHeight) && visualHeight > 0
        ? visualHeight
        : Number(windowTarget.innerHeight);
    if (!Number.isFinite(height) || height <= 0) return;
    const rounded = Math.round(height);
    // Avoid redundant writes (and visual jumps) for sub-pixel changes.
    if (rounded === applied) return;
    applied = rounded;
    root.style.setProperty("--app-viewport-height", `${rounded}px`);
  };

  apply();
  const visual = windowTarget.visualViewport;
  const resizeTarget =
    visual && typeof visual.addEventListener === "function"
      ? visual
      : windowTarget;
  // Orientation changes and system bars also surface as a resize here.
  resizeTarget.addEventListener("resize", apply);
  return () => resizeTarget.removeEventListener("resize", apply);
}

// Serializes inbox reads: a request made while one is running is coalesced
// into a single extra read instead of opening a second transaction.
export function createInboxRefresher(read, render) {
  let running = null;
  let queued = false;
  return function refresh() {
    if (running) {
      queued = true;
      return running;
    }
    running = (async () => {
      do {
        queued = false;
        render(await read());
      } while (queued);
    })().finally(() => {
      running = null;
    });
    return running;
  };
}

const TRASH_ICON =
  '<svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">' +
  '<path fill="currentColor" d="M6 19c0 1.1.9 2 2 2h8c1.1 0 2-.9 2-2V7H6v12zM19 4h-3.5l-1-1h-5l-1 1H5v2h14V4z"/>' +
  "</svg>";

export function listingTitle(record) {
  const title =
    typeof record?.title === "string" ? record.title.trim() : "";
  // The URL is never used as a title.
  return title || "Publicación sin título";
}

export function listingPrice(record) {
  const raw = record?.price;
  if (raw === null || raw === undefined) return null;
  const normalize = globalThis.FBScraperInbox?.normalizePrice;
  if (typeof normalize === "function") {
    return normalize(raw, record.currency);
  }
  if (typeof raw === "string") return raw.trim() || null;
  if (typeof raw === "number" && Number.isFinite(raw)) return String(raw);
  return null;
}

function boxPlaceholder() {
  const placeholder = document.createElement("div");
  placeholder.className = "listing-thumb placeholder";
  placeholder.setAttribute("aria-hidden", "true");
  placeholder.textContent = "?";
  return placeholder;
}

function listingThumbnail(record) {
  if (!record.imageUrl) return boxPlaceholder();
  const container = document.createElement("div");
  container.className = "listing-thumb";
  const image = document.createElement("img");
  image.src = record.imageUrl;
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  image.addEventListener("error", () => container.replaceWith(boxPlaceholder()), {
    once: true,
  });
  container.append(image);
  return container;
}

function createListingCard(record) {
  const item = document.createElement("li");
  item.className = "listing-card";
  const title = listingTitle(record);

  const attributes = listingLinkAttributes(record.url);
  const link = document.createElement("a");
  link.className = "listing-link";
  link.setAttribute("aria-label", `Abrir publicación: ${title}`);
  if (attributes) {
    link.href = attributes.href;
    link.target = attributes.target;
    link.rel = attributes.rel;
  } else {
    link.setAttribute("aria-disabled", "true");
  }

  const titleElement = document.createElement("span");
  titleElement.className = "listing-title";
  titleElement.textContent = title;
  link.append(titleElement);

  const price = listingPrice(record);
  if (price) {
    const priceElement = document.createElement("span");
    priceElement.className = "listing-price";
    priceElement.textContent = price;
    priceElement.title = price;
    link.append(priceElement);
  }

  link.append(listingThumbnail(record));

  const remove = document.createElement("button");
  remove.type = "button";
  remove.className = "listing-delete";
  remove.setAttribute("aria-label", "Eliminar publicación");
  remove.title = "Eliminar publicación";
  remove.innerHTML = TRASH_ICON;
  remove.addEventListener("click", async (event) => {
    event.preventDefault();
    event.stopPropagation();
    try {
      await inbox?.remove(record.id);
      await refreshInbox();
    } catch {
      showMessage("No se pudo eliminar la publicación.", "error");
    }
  });

  item.append(link, remove);
  return item;
}

function renderInbox(rows) {
  const list = byId("inbox-list");
  list.replaceChildren();
  const empty = rows.length === 0;
  state.inboxCount = rows.length;
  byId("inbox-count").textContent = String(rows.length);
  const emptyHint = byId("inbox-empty");
  if (emptyHint) {
    emptyHint.hidden = true;
    emptyHint.textContent = "";
  }
  const clearButton = byId("clear-inbox-button");
  if (clearButton) clearButton.hidden = empty;
  const footerEmpty = byId("inbox-footer-empty");
  if (footerEmpty) footerEmpty.hidden = !empty;
  for (const record of rows) {
    list.append(createListingCard(record));
  }
}

const refreshInboxData = createInboxRefresher(
  () => inbox.list(),
  (rows) => renderInbox(rows)
);

async function refreshInbox() {
  if (inbox === null) {
    byId("inbox-empty").hidden = false;
    byId("inbox-empty").textContent =
      "IndexedDB no está disponible; la bandeja no puede mostrarse.";
    return;
  }
  try {
    await refreshInboxData();
  } catch {
    byId("inbox-empty").hidden = false;
    byId("inbox-empty").textContent = "No se pudo leer la bandeja.";
  }
}

export async function clearInboxIfConfirmed(inboxApi, confirmFn, count) {
  if (!inboxApi || !count) return false;
  const message =
    `¿Eliminar las ${count} publicaciones guardadas? ` +
    "No se eliminará la suscripción ni la configuración del dispositivo.";
  if (typeof confirmFn === "function" && !confirmFn(message)) {
    return false;
  }
  await inboxApi.clear();
  return true;
}

async function clearAllListings() {
  if (inbox === null) {
    showMessage("La bandeja no está disponible.", "error");
    return;
  }
  const confirmed = await clearInboxIfConfirmed(
    inbox,
    window.confirm,
    state.inboxCount
  );
  if (!confirmed) return;
  await refreshInbox();
  showMessage("Todas las publicaciones fueron eliminadas.", "ok");
}

async function init() {
  setupViewportHeight(window, document);
  const support = isPushSupported();
  const initialRoute = routeFromHash(location.hash);
  history.replaceState(
    { fromApp: false, route: initialRoute },
    "",
    `#/${initialRoute}`
  );
  setRoute(initialRoute);

  registerInboxRefresh(window, document, () => {
    refreshInbox();
    renderStatusPage();
  });
  registerServiceWorkerMessages(
    globalThis.navigator?.serviceWorker,
    () => refreshInbox()
  );
  refreshInbox();
  renderStatusPage();

  window.addEventListener("popstate", () => {
    setRoute(routeFromHash(location.hash));
  });
  byId("settings-button").addEventListener("click", () => navigate("settings"));
  byId("status-button").addEventListener("click", () => navigate("status"));
  byId("settings-back").addEventListener("click", backToHome);
  byId("status-back").addEventListener("click", backToHome);
  byId("clear-inbox-button").addEventListener("click", clearAllListings);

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
        serviceWorkerUpdates = setupServiceWorkerUpdates({
          registration,
          isBusy: () => state.busy,
        });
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
