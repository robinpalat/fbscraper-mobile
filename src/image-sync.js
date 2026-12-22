// Bounded background synchronization of image blobs for FBScraper Mobile.
// The queue is optional infrastructure: failures never block inbox storage or
// the interface, and every request remains isolated from Web Push.

export const MAX_CONCURRENT_IMAGE_DOWNLOADS = 3;
export const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1000, 5000]);
const IMAGE_PATH_PREFIX = "/api/images/";

export function listingIdFromRecord(record) {
  if (typeof record?.id !== "string") return null;
  const match = /^listing:([1-9]\d*)$/.exec(record.id);
  return match ? match[1] : null;
}

export function resolveApiUrl(apiBaseUrl, path) {
  if (typeof apiBaseUrl !== "string" || !apiBaseUrl.trim()) {
    throw new Error("api_base_url is missing");
  }
  if (typeof path !== "string" || !path.startsWith(IMAGE_PATH_PREFIX)) {
    throw new Error("unsupported API path");
  }
  let base;
  try {
    base = new URL(apiBaseUrl.trim());
  } catch {
    throw new Error("api_base_url is invalid");
  }
  if (
    base.protocol !== "https:" ||
    !base.hostname ||
    base.username ||
    base.password
  ) {
    throw new Error("api_base_url must be an HTTPS origin");
  }
  const target = new URL(path, base.href.endsWith("/") ? base.href : `${base.href}/`);
  if (target.protocol !== "https:" || target.origin !== base.origin) {
    throw new Error("API path is outside the configured origin");
  }
  return target;
}

export function createPermissionGate(
  check,
  { ttlMs = 3000, now = () => Date.now() } = {}
) {
  const cache = new WeakMap();
  return function permission(key) {
    if (!key || typeof key !== "object" || typeof check !== "function") {
      return Promise.resolve(false);
    }
    const current = now();
    const cached = cache.get(key);
    if (cached && cached.expiresAt > current) return cached.promise;
    const promise = Promise.resolve()
      .then(() => check(key))
      .then(
        (value) => {
          const allowed = Boolean(value);
          cache.set(key, {
            expiresAt: now() + Math.max(0, Number(ttlMs) || 0),
            promise: Promise.resolve(allowed),
          });
          return allowed;
        },
        () => {
          cache.set(key, {
            expiresAt: now() + Math.max(0, Number(ttlMs) || 0),
            promise: Promise.resolve(false),
          });
          return false;
        }
      );
    cache.set(key, { expiresAt: current + Math.max(0, Number(ttlMs) || 0), promise });
    return promise;
  };
}


export async function sha256Hex(buffer, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.subtle?.digest) {
    throw new Error("SHA-256 is not available");
  }
  const digest = await cryptoImpl.subtle.digest("SHA-256", buffer);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function isImageId(value) {
  return typeof value === "string" && /^[0-9a-f]{64}$/.test(value);
}

function header(response, name) {
  const headers = response?.headers;
  if (!headers) return null;
  if (typeof headers.get === "function") return headers.get(name);
  return headers[name] ?? headers[name.toLowerCase()] ?? null;
}

function retryAfterMilliseconds(response, nowMs) {
  const value = header(response, "retry-after");
  if (value === null || value === undefined || value === "") return 60000;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(String(value));
  if (!Number.isNaN(date)) return Math.max(0, date - nowMs);
  return 60000;
}

function isTransientStatus(status) {
  return status === 408 || status === 425 || status >= 500;
}

async function jsonBody(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function syncListingImage(record, options) {
  const {
    inbox,
    connection,
    fetchImpl,
    cryptoImpl = globalThis.crypto,
    now = () => Date.now(),
    imageDownloads = new Map(),
    shouldContinue = () => true,
    shouldFinish = shouldContinue,
    permissionCheck = () => true,
  } = options;
  const listingId = listingIdFromRecord(record);
  if (!listingId) return { terminal: true };
  if (typeof fetchImpl !== "function") {
    return { terminal: true, error: "fetch_unavailable" };
  }
  const permissionAllows = async () => {
    if (typeof permissionCheck !== "function") return true;
    try {
      return Boolean(await permissionCheck(connection));
    } catch {
      return false;
    }
  };

  const updateListing = async (patch, { force = false } = {}) => {
    if (!force && !shouldContinue()) return null;
    return inbox.update(record.id, { ...patch, imageUpdatedAt: now() });
  };

  if (record.imageId && record.imageStatus === "available") {
    const local = await inbox.getImage(record.imageId);
    if (local?.blob && local.sha256 === record.imageId) {
      return { terminal: true, local: true };
    }
  }

  if (!(await permissionAllows())) {
    return { terminal: true, permissionDenied: true };
  }
  if (!shouldContinue()) return { terminal: true, stopped: true };
  await updateListing({ imageStatus: "pending", imageError: null });

  let metadataUrl;
  try {
    metadataUrl = resolveApiUrl(
      connection?.api_base_url,
      `/api/images/by-listing/${listingId}`
    );
  } catch {
    await updateListing({ imageStatus: "failed", imageError: "invalid_api_url" });
    return { terminal: true, error: "invalid_api_url" };
  }

  let metadataResponse;
  try {
    metadataResponse = await fetchImpl(metadataUrl.href, {
      headers: { Authorization: `Bearer ${connection.token}` },
    });
  } catch {
    return { transient: true, error: "network_error" };
  }
  if (metadataResponse.status === 401) return { authInvalid: true };
  if (metadataResponse.status === 429) {
    return {
      retryAfter: retryAfterMilliseconds(metadataResponse, now()),
      error: "rate_limited",
    };
  }
  if (metadataResponse.status === 404) {
    await updateListing({ imageStatus: "missing", imageError: "listing_not_found" });
    return { terminal: true };
  }
  const metadataOk =
    metadataResponse.ok ??
    (metadataResponse.status >= 200 && metadataResponse.status < 300);
  if (!metadataOk) {
    if (isTransientStatus(metadataResponse.status)) {
      return { transient: true, error: `http_${metadataResponse.status}` };
    }
    await updateListing({
      imageStatus: "failed",
      imageError: `http_${metadataResponse.status}`,
    });
    return { terminal: true };
  }

  const metadata = await jsonBody(metadataResponse);
  if (!metadata || typeof metadata !== "object") {
    await updateListing({ imageStatus: "failed", imageError: "invalid_response" });
    return { terminal: true };
  }
  const status = metadata.status;
  if (["none", "pending", "failed", "missing"].includes(status)) {
    await updateListing({ imageStatus: status, imageError: null });
    return { terminal: true };
  }
  if (status !== "available") {
    await updateListing({ imageStatus: "failed", imageError: "unknown_status" });
    return { terminal: true };
  }

  const imageId = metadata.image_id;
  const sizeBytes = Number(metadata.size_bytes);
  if (!isImageId(imageId)) {
    await updateListing({ imageStatus: "failed", imageError: "invalid_image_id" });
    return { terminal: true };
  }
  if (String(metadata.mime_type || "").toLowerCase() !== "image/webp") {
    await updateListing({ imageStatus: "failed", imageError: "invalid_mime" });
    return { terminal: true };
  }
  if (!Number.isSafeInteger(sizeBytes) || sizeBytes <= 0) {
    await updateListing({ imageStatus: "failed", imageError: "invalid_size" });
    return { terminal: true };
  }
  let imageUrl;
  try {
    imageUrl = resolveApiUrl(connection.api_base_url, metadata.image_path);
  } catch {
    await updateListing({ imageStatus: "failed", imageError: "invalid_image_path" });
    return { terminal: true };
  }

  const existingImage = await inbox.getImage(imageId);
  if (existingImage?.blob && existingImage.sha256 === imageId) {
    await updateListing({
      imageId,
      imageStatus: "available",
      imageError: null,
    });
    return { terminal: true, local: true };
  }

  if (!(await permissionAllows())) {
    return { terminal: true, permissionDenied: true };
  }
  if (!shouldContinue()) return { terminal: true, stopped: true };

  const downloadKey = imageId;
  let downloadTask = imageDownloads.get(downloadKey);
  if (!downloadTask) {
    downloadTask = (async () => {
      let imageResponse;
      try {
        imageResponse = await fetchImpl(imageUrl.href, {
          headers: { Authorization: `Bearer ${connection.token}` },
        });
      } catch {
        return { transient: true, error: "network_error" };
      }
      if (imageResponse.status === 401) return { authInvalid: true };
      if (imageResponse.status === 429) {
        return {
          retryAfter: retryAfterMilliseconds(imageResponse, now()),
          error: "rate_limited",
        };
      }
      if (imageResponse.status === 404) {
        return { terminal: true, error: "image_not_found" };
      }
      const imageOk =
        imageResponse.ok ??
        (imageResponse.status >= 200 && imageResponse.status < 300);
      if (!imageOk) {
        if (isTransientStatus(imageResponse.status)) {
          return { transient: true, error: `http_${imageResponse.status}` };
        }
        return { terminal: true, error: `http_${imageResponse.status}` };
      }
      const contentType = String(header(imageResponse, "content-type") || "")
        .split(";")[0]
        .trim()
        .toLowerCase();
      if (contentType !== "image/webp") {
        return { terminal: true, error: "mime_mismatch" };
      }
      const declaredLength = header(imageResponse, "content-length");
      if (
        declaredLength !== null &&
        declaredLength !== undefined &&
        Number(declaredLength) !== sizeBytes
      ) {
        return { terminal: true, error: "size_mismatch" };
      }
      let buffer;
      try {
        buffer = await imageResponse.arrayBuffer();
      } catch {
        return { transient: true, error: "read_error" };
      }
      if (
        buffer === null ||
        buffer === undefined ||
        typeof buffer.byteLength !== "number" ||
        buffer.byteLength !== sizeBytes
      ) {
        return { terminal: true, error: "size_mismatch" };
      }
      let digest;
      try {
        digest = await sha256Hex(buffer, cryptoImpl);
      } catch {
        return { terminal: true, error: "crypto_unavailable" };
      }
      if (digest !== imageId) {
        return { terminal: true, error: "hash_mismatch" };
      }
      if (!shouldFinish()) return { stopped: true };
      try {
        await inbox.putImage({
          imageId,
          blob: new Blob([buffer], { type: "image/webp" }),
          mimeType: "image/webp",
          sizeBytes,
          sha256: digest,
          storedAt: now(),
        });
      } catch {
        return { transient: true, error: "storage_error" };
      }
      return { saved: true, imageId };
    })();
    imageDownloads.set(downloadKey, downloadTask);
    downloadTask.finally(() => imageDownloads.delete(downloadKey));
  }

  const result = await downloadTask;
  if (result.stopped) return { terminal: true, stopped: true };
  if (result.authInvalid) return result;
  if (result.retryAfter !== undefined) return result;
  if (result.transient) return result;
  if (result.saved) {
    if (!shouldFinish()) return { terminal: true, stopped: true };
    await updateListing(
      {
        imageId,
        imageStatus: "available",
        imageError: null,
      },
      { force: true }
    );
    return { terminal: true, saved: true, imageId };
  }
  await updateListing({
    imageStatus: result.error === "image_not_found" ? "missing" : "failed",
    imageError: result.error || "image_error",
  });
  return { terminal: true, error: result.error };
}

export function createImageSyncQueue({
  inbox,
  fetchImpl = globalThis.fetch
    ? (...args) => globalThis.fetch(...args)
    : undefined,
  cryptoImpl = globalThis.crypto,
  concurrency = MAX_CONCURRENT_IMAGE_DOWNLOADS,
  retryDelaysMs = DEFAULT_RETRY_DELAYS_MS,
  setTimeoutImpl = (callback, delay) => setTimeout(callback, delay),
  clearTimeoutImpl = (identifier) => clearTimeout(identifier),
  now = () => Date.now(),
  onAuthInvalid = () => {},
  onStatusChange = () => {},
  permissionCheck = () => true,
} = {}) {
  if (!inbox) throw new Error("inbox is required");
  const limit = Math.max(1, Math.min(3, Number(concurrency) || 3));
  const retryDelays = Array.from(retryDelaysMs || []).filter(
    (value) => Number.isFinite(value) && value >= 0
  );
  let connection = null;
  let stopped = true;
  let authInvalid = false;
  let generation = 0;
  const pending = [];
  const queued = new Set();
  const active = new Set();
  const retries = new Map();
  const imageDownloads = new Map();
  const idleWaiters = [];
  let workers = 0;

  const snapshot = () => ({
    pending: pending.length,
    active: active.size,
    retries: retries.size,
    authInvalid,
    enabled: Boolean(connection?.enabled && !authInvalid && !stopped),
  });
  const notify = () => {
    try {
      onStatusChange(snapshot());
    } catch {
      // A presentation callback must never break synchronization.
    }
  };
  const resolveIdle = () => {
    if (workers !== 0 || pending.length !== 0 || retries.size !== 0) return;
    while (idleWaiters.length) idleWaiters.shift()();
  };
  const clearRetries = () => {
    for (const entry of retries.values()) {
      clearTimeoutImpl(entry.timer);
    }
    retries.clear();
  };
  const scheduleRetry = (job, delay, error) => {
    const existing = retries.get(job.key);
    if (existing) clearTimeoutImpl(existing.timer);
    const timer = setTimeoutImpl(() => {
      retries.delete(job.key);
      if (stopped || authInvalid) {
        resolveIdle();
        return;
      }
      pending.push({ ...job, attempts: job.attempts + 1 });
      queued.add(job.key);
      kick();
    }, Math.max(0, Number(delay) || 0));
    retries.set(job.key, { timer, error });
    notify();
  };
  const markUnavailable = async (key, error) => {
    try {
      const current = await inbox.get(key);
      if (!current) return;
      const patch =
        current.imageId && current.imageStatus === "available"
          ? { imageError: error, imageUpdatedAt: now() }
          : {
              imageStatus: "unavailable",
              imageError: error,
              imageUpdatedAt: now(),
            };
      await inbox.update(key, patch);
    } catch {
      // Stored listings stay untouched if the metadata write fails.
    }
  };

  async function runJob(job) {
    const jobGeneration = generation;
    const jobConnection = connection;
    let outcome = null;
    try {
      const record = await inbox.get(job.key);
      if (!record) return;
      outcome = await syncListingImage(record, {
        inbox,
        connection,
        fetchImpl,
        cryptoImpl,
        now,
        imageDownloads,
        shouldContinue: () =>
          !stopped && !authInvalid && jobGeneration === generation,
        shouldFinish: () =>
          !authInvalid && jobConnection === connection,
        permissionCheck,
      });
    } catch {
      outcome = { transient: true, error: "unexpected_error" };
    }
    if (jobGeneration !== generation) return;
    if (outcome?.authInvalid) {
      const alreadyInvalid = authInvalid;
      authInvalid = true;
      stopped = true;
      clearRetries();
      if (!alreadyInvalid) {
        try {
          onAuthInvalid();
        } catch {
          // The credential state is handled by the caller; sync stays stopped.
        }
      }
      notify();
      return;
    }
    if (stopped || authInvalid) return;
    if (outcome?.retryAfter !== undefined) {
      if (job.attempts <= retryDelays.length) {
        scheduleRetry(job, outcome.retryAfter, outcome.error);
      } else {
        await markUnavailable(job.key, outcome.error || "rate_limited");
      }
      return;
    }
    if (outcome?.transient) {
      const delay = retryDelays[Math.min(job.attempts, retryDelays.length - 1)];
      if (job.attempts < retryDelays.length) {
        scheduleRetry(job, delay, outcome.error);
      } else {
        await markUnavailable(job.key, outcome.error || "transient_error");
      }
    }
  }

  function kick() {
    while (
      !stopped &&
      !authInvalid &&
      workers < limit &&
      pending.length > 0
    ) {
      const job = pending.shift();
      queued.delete(job.key);
      workers += 1;
      active.add(job.key);
      notify();
      runJob(job)
        .finally(() => {
          workers -= 1;
          active.delete(job.key);
          notify();
          kick();
          resolveIdle();
        });
    }
    resolveIdle();
  }

  const enqueue = (record) => {
    if (stopped || authInvalid || !connection?.enabled) return false;
    if (!listingIdFromRecord(record)) return false;
    if (record.imageStatus === "none") return false;
    const key = record.id;
    if (
      queued.has(key) ||
      retries.has(key) ||
      active.has(key) ||
      pending.some((job) => job.key === key)
    ) {
      return false;
    }
    pending.push({ key, attempts: 0 });
    queued.add(key);
    kick();
    return true;
  };
  const enqueueAll = (records) => {
    let count = 0;
    for (const record of records || []) {
      if (enqueue(record)) count += 1;
    }
    return count;
  };

  return {
    setConnection(next) {
      generation += 1;
      connection = next || null;
      authInvalid = Boolean(connection?.authInvalid);
      stopped = !connection?.enabled || authInvalid;
      clearRetries();
      pending.length = 0;
      queued.clear();
      notify();
      if (!stopped) kick();
    },
    enqueue,
    enqueueAll,
    stop() {
      generation += 1;
      stopped = true;
      pending.length = 0;
      queued.clear();
      clearRetries();
      notify();
      resolveIdle();
    },
    snapshot,
    waitForIdle() {
      if (workers === 0 && pending.length === 0 && retries.size === 0) {
        return Promise.resolve();
      }
      return new Promise((resolve) => idleWaiters.push(resolve));
    },
  };
}
