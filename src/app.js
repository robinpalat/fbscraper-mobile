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
import { createImageSyncQueue, createPermissionGate } from "./image-sync.js";
import { createPairingManager } from "./pairing.js";

const state = {
  registration: null,
  subscription: null,
  pairingText: null,
  route: "home",
  inboxCount: 0,
  busy: false,
  imageApi: null,
};

const IMAGE_API_SETTING_KEY = "imageApi";

let serviceWorkerUpdates = null;
let imageSyncQueue = null;
const imageSyncPermissionRequests = new WeakMap();
let pairingManager = null;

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

export function parseApiConnectionDocument(raw) {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      throw new Error("El documento de conexión no es JSON válido.");
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new Error("El documento de conexión debe ser un objeto JSON.");
  }
  if (data.format !== "fbscraper-api") {
    throw new Error("El formato del documento no es fbscraper-api.");
  }
  if (data.version !== 1) {
    throw new Error("Solo se admite la versión 1 del documento de conexión.");
  }
  if (
    typeof data.device_id !== "string" ||
    !data.device_id.trim() ||
    data.device_id.trim().length > 64
  ) {
    throw new Error("El campo device_id no es válido.");
  }
  if (typeof data.api_base_url !== "string" || !data.api_base_url.trim()) {
    throw new Error("El campo api_base_url es obligatorio.");
  }
  let baseUrl;
  try {
    baseUrl = new URL(data.api_base_url.trim());
  } catch {
    throw new Error("api_base_url no es una URL válida.");
  }
  if (
    baseUrl.protocol !== "https:" ||
    !baseUrl.hostname ||
    baseUrl.username ||
    baseUrl.password ||
    baseUrl.search ||
    baseUrl.hash
  ) {
    throw new Error("api_base_url debe ser una URL HTTPS válida.");
  }
  if (
    typeof data.token !== "string" ||
    !data.token.startsWith("fbs1_") ||
    data.token.length <= "fbs1_".length ||
    /\s/.test(data.token)
  ) {
    throw new Error("El token de la API no es válido.");
  }
  return {
    format: "fbscraper-api",
    version: 1,
    device_id: data.device_id.trim(),
    api_base_url: data.api_base_url.trim(),
    token: data.token,
  };
}


function isValidApiBaseUrl(value) {
  if (typeof value !== "string" || !value.trim()) return false;
  try {
    const url = new URL(value.trim());
    return (
      url.protocol === "https:" &&
      Boolean(url.hostname) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}


export function canEnableImageApi(connection) {
  return Boolean(
    connection &&
      typeof connection.device_id === "string" &&
      connection.device_id &&
      isValidApiBaseUrl(connection.api_base_url) &&
      typeof connection.token === "string" &&
      connection.token.startsWith("fbs1_")
  );
}


export function imageApiControlState(connection) {
  const canEnable = canEnableImageApi(connection) && !connection?.authInvalid;
  return {
    canEnable,
    enabled: Boolean(canEnable && connection.enabled),
  };
}


export function imageApiStatusText(connection) {
  if (!connection) {
    return "Sin conectar. Puedes seguir viendo tus publicaciones.";
  }
  if (connection.authInvalid) {
    return "Este teléfono ya no tiene acceso. Vuelve a conectarlo desde el ordenador.";
  }
  return connection.enabled
    ? "Teléfono conectado. Las imágenes se guardarán en este teléfono."
    : "Teléfono conectado. Activa la descarga automática para conservar las imágenes.";
}


export function pairingStatusText(snapshot) {
  switch (snapshot?.phase) {
    case "claiming":
      return "Conectando…";
    case "waiting":
      return "Esperando autorización en el ordenador…";
    case "connected":
      return "Teléfono conectado.";
    case "rejected":
      return "El ordenador rechazó la conexión.";
    case "expired":
      return "La conexión ha caducado. Pide un código nuevo en el ordenador.";
    case "cancelled":
    case "origin_cancelled":
      return "Conexión cancelada.";
    case "error":
      return (
        snapshot?.last_error ||
        "No se pudo conectar. Comprueba la conexión e inténtalo de nuevo."
      );
    default:
      return "";
  }
}


export function imageSyncPermissionFromStatus(status) {
  return Boolean(
    status &&
      status.channel === "push" &&
      status.image_sync_allowed === true
  );
}


export function canStartImageSync(connection, status) {
  return Boolean(
    canEnableImageApi(connection) &&
      connection.enabled &&
      imageSyncPermissionFromStatus(status)
  );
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

export function createObjectUrlRegistry(urlApi = globalThis.URL) {
  const entries = new Map();
  const revoke = (entry) => {
    try {
      urlApi?.revokeObjectURL?.(entry.url);
    } catch {
      // Revocation is best effort; the entry is forgotten either way.
    }
  };
  return {
    acquire(imageId, blob) {
      if (typeof imageId !== "string" || !imageId || !blob) return null;
      const existing = entries.get(imageId);
      // imageId is the SHA-256 of the content: the same key means the same
      // image, even if IndexedDB returns a fresh Blob wrapper.
      if (existing) return existing.url;
      if (typeof urlApi?.createObjectURL !== "function") return null;
      let url;
      try {
        url = urlApi.createObjectURL(blob);
      } catch {
        return null;
      }
      entries.set(imageId, { url, blob });
      return url;
    },
    get(imageId) {
      return entries.get(imageId)?.url ?? null;
    },
    release(imageId) {
      const entry = entries.get(imageId);
      if (!entry) return false;
      revoke(entry);
      entries.delete(imageId);
      return true;
    },
    retain(usedImageIds) {
      const used =
        usedImageIds instanceof Set
          ? usedImageIds
          : new Set(usedImageIds || []);
      for (const [imageId, entry] of entries) {
        if (!used.has(imageId)) {
          revoke(entry);
          entries.delete(imageId);
        }
      }
    },
    clear() {
      for (const entry of entries.values()) revoke(entry);
      entries.clear();
    },
    size() {
      return entries.size;
    },
  };
}

const imageObjectUrls = createObjectUrlRegistry();


export function listingImageSource(record) {
  const local = record?.localImage;
  if (
    typeof record?.imageId === "string" &&
    record.imageId &&
    local?.blob &&
    local.sha256 === record.imageId
  ) {
    return { kind: "local", imageId: record.imageId, blob: local.blob };
  }
  if (typeof record?.imageUrl === "string" && record.imageUrl) {
    return { kind: "remote", url: record.imageUrl };
  }
  return { kind: "none" };
}


function createListingLink(record, title) {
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
  return link;
}


function createDeleteButton(record) {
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
  return remove;
}


function createCompactCard(record) {
  const item = document.createElement("li");
  item.className = "listing-card compact";
  const icon = document.createElement("img");
  icon.className = "compact-icon";
  icon.src = "./assets/icon-192.png";
  icon.alt = "";
  icon.setAttribute("aria-hidden", "true");
  const title = listingTitle(record);
  const link = createListingLink(record, title);
  const titleElement = document.createElement("span");
  titleElement.className = "listing-title compact-title";
  titleElement.textContent = title;
  link.append(titleElement);
  item.append(icon, link, createDeleteButton(record));
  return item;
}


function listingThumbnail(record, source, objectUrls, usedImageIds, onUnavailable) {
  const container = document.createElement("div");
  container.className = "listing-thumb";
  const image = document.createElement("img");
  image.alt = "";
  image.loading = "lazy";
  image.decoding = "async";
  image.referrerPolicy = "no-referrer";
  let attemptedRemote = false;

  if (source.kind === "local") {
    const url = objectUrls.acquire(source.imageId, source.blob);
    if (url) {
      image.src = url;
      usedImageIds.add(source.imageId);
    } else if (record.imageUrl) {
      image.src = record.imageUrl;
      attemptedRemote = true;
    } else {
      return null;
    }
  } else if (source.kind === "remote") {
    image.src = source.url;
    attemptedRemote = true;
  } else {
    return null;
  }

  image.addEventListener("error", () => {
    if (!attemptedRemote && record.imageUrl) {
      attemptedRemote = true;
      image.src = record.imageUrl;
      return;
    }
    // Neither the local Blob nor the remote URL is usable: degrade to the
    // compact card instead of showing a broken-image placeholder.
    delete record.localImage;
    onUnavailable();
  });
  container.append(image);
  return container;
}


export function createListingCard(record, context = {}) {
  const objectUrls = context.objectUrls ?? imageObjectUrls;
  const usedImageIds = context.usedImageIds ?? new Set();
  const source = listingImageSource(record);
  if (source.kind === "none") return createCompactCard(record);

  const item = document.createElement("li");
  item.className = "listing-card";
  const title = listingTitle(record);
  const link = createListingLink(record, title);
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

  const thumbnail = listingThumbnail(
    record,
    source,
    objectUrls,
    usedImageIds,
    () => {
      const compact = createCompactCard(record);
      if (item.parentNode) item.replaceWith(compact);
    }
  );
  if (thumbnail === null) return createCompactCard(record);
  link.append(thumbnail);
  item.append(link, createDeleteButton(record));
  return item;
}


async function loadInboxRows() {
  const rows = await inbox.list();
  return Promise.all(
    rows.map(async (record) => {
      if (!record.imageId) return record;
      try {
        const localImage = await inbox.getImage(record.imageId);
        return localImage?.blob ? { ...record, localImage } : record;
      } catch {
        return record;
      }
    })
  );
}


function renderInbox(rows) {
  const list = byId("inbox-list");
  const usedImageIds = new Set();
  const cards = rows.map((record) =>
    createListingCard(record, {
      objectUrls: imageObjectUrls,
      usedImageIds,
    })
  );
  list.replaceChildren(...cards);
  imageObjectUrls.retain(usedImageIds);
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
}


const refreshInboxData = createInboxRefresher(
  loadInboxRows,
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

function imageSyncQueueInstance() {
  if (inbox === null) return null;
  if (imageSyncQueue === null) {
    imageSyncQueue = createImageSyncQueue({
      inbox,
      permissionCheck: (connection) => imageSyncPermissionGate(connection),
      onAuthInvalid: handleImageAuthInvalid,
      onStatusChange: (snapshot) => {
        if (
          snapshot.pending === 0 &&
          snapshot.active === 0 &&
          snapshot.retries === 0
        ) {
          void refreshInbox();
        }
      },
    });
  }
  return imageSyncQueue;
}


function handleImageAuthInvalid() {
  if (!state.imageApi) return;
  const updated = {
    ...state.imageApi,
    enabled: false,
    authInvalid: true,
  };
  state.imageApi = updated;
  void inbox?.putSetting(IMAGE_API_SETTING_KEY, updated);
  renderImageApiState();
}


export async function fetchImageSyncPermission(connection) {
  if (!connection || typeof connection !== "object") return null;
  const existing = imageSyncPermissionRequests.get(connection);
  if (existing) return existing;
  const request = (async () => {
    try {
      const base = new URL(connection.api_base_url);
      if (base.protocol !== "https:" || !base.hostname) return null;
      const target = new URL("/api/notifications/status", base);
      if (target.origin !== base.origin) return null;
      const response = await withTimeout(
        fetch(target.href, {
          headers: { Authorization: `Bearer ${connection.token}` },
        }),
        10000,
        null
      );
      if (!response) return null;
      if (response.status === 401) {
        handleImageAuthInvalid();
        return null;
      }
      if (!response.ok) return null;
      const data = await response.json();
      return {
        channel: data?.channel,
        image_sync_allowed: data?.image_sync_allowed === true,
      };
    } catch {
      return null;
    } finally {
      imageSyncPermissionRequests.delete(connection);
    }
  })();
  imageSyncPermissionRequests.set(connection, request);
  return request;
}


const imageSyncPermissionGate = createPermissionGate(async (connection) => {
  const status = await fetchImageSyncPermission(connection);
  return canStartImageSync(connection, status);
});


export function createImageSyncStarter({
  getQueue,
  getConnection,
  gate,
  listRecords,
}) {
  let activeConnection = null;
  return async function startImageSync() {
    const queue = getQueue();
    if (!queue) return;
    const connection = getConnection();
    if (!connection) {
      queue.stop();
      activeConnection = null;
      return;
    }
    let allowed = false;
    try {
      allowed = Boolean(await gate(connection));
    } catch {
      allowed = false;
    }
    if (!allowed) {
      queue.stop();
      // A later Push decision must be able to reset the stopped queue even
      // when the connection object is exactly the same.
      activeConnection = null;
      return;
    }
    if (activeConnection !== connection) {
      queue.setConnection(connection);
      activeConnection = connection;
    }
    // Let already-started jobs release their active keys before re-enqueuing;
    // otherwise a resumed queue could skip the listing that was in flight.
    await queue.waitForIdle();
    try {
      queue.enqueueAll(await listRecords());
    } catch {
      // Image synchronization is optional; inbox errors stay in their layer.
    }
  };
}


const imageSyncStarter = createImageSyncStarter({
  getQueue: () => imageSyncQueue,
  getConnection: () => state.imageApi,
  gate: (connection) => imageSyncPermissionGate(connection),
  listRecords: () => inbox.list(),
});


async function syncPendingImages() {
  const connection = state.imageApi;
  if (
    inbox === null ||
    !connection ||
    !connection.enabled ||
    connection.authInvalid
  ) {
    imageSyncQueue?.stop();
    return;
  }
  imageSyncQueueInstance();
  await imageSyncStarter();
}


function pairingManagerInstance() {
  if (inbox === null) return null;
  if (pairingManager === null) {
    pairingManager = createPairingManager({
      inbox,
      confirmOrigin: async (parsed) => {
        if (typeof window.confirm !== "function") return true;
        return window.confirm(
          `Vas a conectar con «${parsed.hostname}». ` +
            "Comprueba que es tu ordenador. ¿Continuar?"
        );
      },
      onStateChange: (snapshot) => {
        renderPairingState(snapshot);
        if (snapshot.phase === "connected") {
          void loadImageApiState();
        }
      },
    });
  }
  return pairingManager;
}


function renderPairingState(snapshot) {
  const form = byId("image-pairing-form");
  const start = byId("image-pairing-start");
  const message = byId("image-pairing-message");
  if (!form || !start || !message) return;
  const phase = snapshot?.phase || "idle";
  const pending =
    phase === "claiming" ||
    phase === "waiting" ||
    (phase === "error" && (snapshot?.has_pairing || snapshot?.attempts > 0));
  start.hidden = Boolean(state.imageApi) || pending || phase === "connected";
  form.hidden = !pending;
  message.textContent = pairingStatusText(snapshot);
}


async function resumePairing() {
  const manager = pairingManagerInstance();
  if (manager === null) return;
  await manager.load();
  await manager.resume();
}


async function startPairing() {
  const form = byId("image-pairing-form");
  const entry = byId("image-pairing-code");
  if (!form || !entry) return;
  form.hidden = false;
  entry.focus();
  entry.value = "";
  const message = byId("image-pairing-message");
  if (message) message.textContent = "";
}


async function connectPairing() {
  const entry = byId("image-pairing-code");
  const button = byId("image-pairing-connect");
  if (!entry) return;
  const invitation = entry.value.trim();
  if (!invitation) {
    const message = byId("image-pairing-message");
    if (message) message.textContent = "Pega el código que aparece en el ordenador.";
    return;
  }
  const manager = pairingManagerInstance();
  if (manager === null) {
    const message = byId("image-pairing-message");
    if (message) message.textContent = "El almacenamiento local no está disponible.";
    return;
  }
  if (button) button.sensitive = false;
  try {
    const deviceId = byId("device-id")?.textContent || "";
    const deviceName =
      byId("device-name")?.value.trim() || "Teléfono Android";
    const result = await manager.connect(invitation, {
      deviceId,
      deviceName,
    });
    if (result.phase !== "origin_cancelled") entry.value = "";
  } catch (error) {
    const message = byId("image-pairing-message");
    if (message) {
      message.textContent =
        error?.code === "pairing_pending"
          ? "Ya hay una conexión pendiente. Cancélala antes de usar otro código."
          : "El código no es válido. Revisa que lo hayas pegado completo.";
    }
  } finally {
    if (button) button.sensitive = true;
  }
}


async function cancelPairing() {
  const manager = pairingManagerInstance();
  if (manager === null) return;
  await manager.cancel();
}


async function cancelPairingIfPending() {
  if (pairingManager === null) return;
  const snapshot = pairingManager.snapshot();
  if (
    snapshot.phase === "claiming" ||
    snapshot.phase === "waiting" ||
    snapshot.phase === "error"
  ) {
    await pairingManager.cancel();
  }
}


function setImageApiMessage(text, kind = "muted") {
  const element = byId("image-api-message");
  if (!element) return;
  element.textContent = text;
  element.dataset.kind = kind;
  element.hidden = !text;
}


function renderImageApiState() {
  const status = byId("image-api-status");
  const enabled = byId("image-api-enabled");
  const remove = byId("image-api-remove");
  if (!status || !enabled || !remove) return;
  const connection = state.imageApi;
  const control = imageApiControlState(connection);
  enabled.disabled = !control.canEnable;
  enabled.checked = control.enabled;
  remove.disabled = !connection;
  status.textContent = imageApiStatusText(connection);
}


async function loadImageApiState() {
  if (inbox === null) {
    state.imageApi = null;
    renderImageApiState();
    return;
  }
  try {
    const stored = await inbox.getSetting(IMAGE_API_SETTING_KEY);
    state.imageApi = canEnableImageApi(stored) ? stored : null;
  } catch {
    state.imageApi = null;
  }
  renderImageApiState();
  if (state.imageApi?.enabled) {
    void syncPendingImages();
  }
}


async function importImageApiConnection() {
  const entry = byId("image-api-json");
  if (!entry) return;
  let parsed;
  try {
    parsed = parseApiConnectionDocument(entry.value);
  } catch (error) {
    setImageApiMessage(error.message, "error");
    return;
  }
  if (inbox === null) {
    setImageApiMessage("El almacenamiento local no está disponible.", "error");
    return;
  }
  const connection = { ...parsed, enabled: false, imported_at: Date.now() };
  try {
    await inbox.putSetting(IMAGE_API_SETTING_KEY, connection);
  } catch {
    setImageApiMessage("No se pudo guardar la vinculación.", "error");
    return;
  }
  state.imageApi = connection;
  imageSyncQueue?.stop();
  await cancelPairingIfPending();
  entry.value = "";
  setImageApiMessage(
    "Conexión guardada. Activa la descarga automática si lo deseas.",
    "success"
  );
  renderImageApiState();
}


async function setImageApiEnabled(event) {
  const checkbox = event?.target ?? byId("image-api-enabled");
  const status = byId("image-api-status");
  if (
    !state.imageApi ||
    !canEnableImageApi(state.imageApi) ||
    state.imageApi.authInvalid ||
    inbox === null
  ) {
    if (checkbox) checkbox.checked = false;
    if (status) {
      status.textContent = "Conecta primero el teléfono con el ordenador.";
    }
    return;
  }
  const updated = { ...state.imageApi, enabled: Boolean(checkbox?.checked) };
  try {
    await inbox.putSetting(IMAGE_API_SETTING_KEY, updated);
  } catch {
    if (checkbox) checkbox.checked = Boolean(state.imageApi.enabled);
    if (status) {
      status.textContent = "No se pudo guardar el cambio. Inténtalo de nuevo.";
    }
    return;
  }
  state.imageApi = updated;
  renderImageApiState();
  if (updated.enabled) {
    void syncPendingImages();
  } else {
    imageSyncQueue?.stop();
  }
}


async function removeImageApiConnection() {
  if (!state.imageApi) return;
  const proceed =
    typeof window.confirm === "function"
      ? window.confirm(
          "¿Eliminar la conexión de este teléfono? " +
            "No se borrarán las publicaciones ni las imágenes guardadas."
        )
      : true;
  if (!proceed) return;
  if (inbox === null) {
    setImageApiMessage("El almacenamiento local no está disponible.", "error");
    return;
  }
  try {
    await inbox.deleteSetting(IMAGE_API_SETTING_KEY);
  } catch {
    setImageApiMessage("No se pudo eliminar la vinculación.", "error");
    return;
  }
  state.imageApi = null;
  imageSyncQueue?.stop();
  await cancelPairingIfPending();
  renderImageApiState();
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
    void syncPendingImages();
    void resumePairing();
  });
  registerServiceWorkerMessages(
    globalThis.navigator?.serviceWorker,
    () => {
      refreshInbox();
      void syncPendingImages();
    }
  );
  window.addEventListener("online", () => {
    void syncPendingImages();
    void resumePairing();
  });
  refreshInbox();
  renderStatusPage();
  await loadImageApiState();
  void resumePairing();

  window.addEventListener("popstate", () => {
    setRoute(routeFromHash(location.hash));
  });
  byId("settings-button").addEventListener("click", () => navigate("settings"));
  byId("status-button").addEventListener("click", () => navigate("status"));
  byId("settings-back").addEventListener("click", backToHome);
  byId("status-back").addEventListener("click", backToHome);
  byId("clear-inbox-button").addEventListener("click", clearAllListings);
  byId("image-api-import")?.addEventListener("click", importImageApiConnection);
  byId("image-api-enabled")?.addEventListener("change", setImageApiEnabled);
  byId("image-api-remove")?.addEventListener("click", removeImageApiConnection);
  byId("image-pairing-start")?.addEventListener("click", startPairing);
  byId("image-pairing-connect")?.addEventListener("click", connectPairing);
  byId("image-pairing-cancel")?.addEventListener("click", cancelPairing);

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
