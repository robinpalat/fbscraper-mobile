// Classic Service Worker: receives Web Push messages and opens the PWA.
// It is intentionally self-contained (no imports) for maximum browser
// compatibility; the testable helpers are plain top-level functions.

const DEDUPE_DB = "fbscraper-notifications";
const DEDUPE_STORE = "seen";
const DEDUPE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

if (typeof importScripts === "function") {
  importScripts("./src/inbox-core.js");
}

function safeHttpUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function safeHttpsUrl(value) {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.href : null;
  } catch {
    return null;
  }
}

function parsePushPayload(raw) {
  let data = raw;
  if (typeof raw === "string") {
    try {
      data = JSON.parse(raw);
    } catch {
      data = null;
    }
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    return {
      valid: false,
      eventId: null,
      tag: null,
      title: "FBScraper",
      body: "Notificación recibida.",
      url: null,
      listingIds: [],
      items: [],
      reason: "invalid-payload",
    };
  }
  const eventId =
    typeof data.event_id === "string" && data.event_id.trim()
      ? data.event_id.trim()
      : null;
  const listingIds = Array.isArray(data.listing_ids)
    ? data.listing_ids
        .filter(
          (value) =>
            typeof value === "number" || typeof value === "string"
        )
        .map(String)
    : [];
  const items = Array.isArray(data.items)
    ? data.items
        .filter((item) => item && typeof item === "object")
        .map((item) => ({
          listing_id:
            typeof item.listing_id === "number" ||
            typeof item.listing_id === "string"
              ? item.listing_id
              : null,
          url: safeHttpUrl(item.url),
          image_url: safeHttpsUrl(item.image_url),
          title:
            typeof item.title === "string" && item.title.trim()
              ? item.title.trim().slice(0, 200)
              : null,
        }))
        .filter((item) => item.url !== null)
    : [];
  const url =
    safeHttpUrl(data.url) ?? (items.length ? items[0].url : null);
  return {
    valid: eventId !== null,
    eventId,
    // Policy: without event_id nothing is deduplicated and every
    // notification is shown. A synthetic id is never invented.
    tag: eventId,
    title:
      typeof data.title === "string" && data.title.trim()
        ? data.title.trim()
        : "FBScraper",
    body: typeof data.body === "string" ? data.body : "",
    url,
    listingIds,
    items,
    reason: eventId === null ? "missing-event-id" : null,
  };
}

function notificationOptions(parsed, scope) {
  const base = new URL("./", scope || "https://example.invalid/");
  return {
    body: parsed.body || "",
    tag: parsed.tag ?? undefined,
    data: { event_id: parsed.eventId, url: parsed.url },
    icon: new URL("assets/icon-192.png", base).href,
    badge: new URL("assets/icon-192.png", base).href,
  };
}

function createMemoryStore() {
  const seen = new Set();
  return {
    async addIfAbsent(key) {
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    },
  };
}

function openDatabase(indexedDb) {
  return new Promise((resolve, reject) => {
    const request = indexedDb.open(DEDUPE_DB, 1);
    request.onupgradeneeded = () => {
      const database = request.result;
      if (!database.objectStoreNames.contains(DEDUPE_STORE)) {
        database.createObjectStore(DEDUPE_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function createIndexedDbStore(indexedDb, now = Date.now) {
  return {
    async addIfAbsent(key) {
      const database = await openDatabase(indexedDb);
      try {
        return await new Promise((resolve, reject) => {
          const transaction = database.transaction(DEDUPE_STORE, "readwrite");
          const store = transaction.objectStore(DEDUPE_STORE);
          const addition = store.add(now(), key);
          let outcome = null;
          addition.onsuccess = () => {
            outcome = true;
          };
          addition.onerror = (event) => {
            if (addition.error?.name === "ConstraintError") {
              event.preventDefault();
              event.stopPropagation();
              outcome = false;
            } else {
              reject(addition.error);
            }
          };
          transaction.oncomplete = () => resolve(outcome === true);
          transaction.onabort = () => {
            if (transaction.error) reject(transaction.error);
          };
          // Best-effort pruning; entries are only timestamps.
          const cursorRequest = store.openCursor();
          cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return;
            if (now() - Number(cursor.value) > DEDUPE_MAX_AGE_MS) {
              cursor.delete();
            }
            cursor.continue();
          };
        });
      } finally {
        database.close();
      }
    },
  };
}

function createDedupeStore(indexedDb = globalThis.indexedDB) {
  const memory = createMemoryStore();
  if (!indexedDb) return memory;
  const persistent = createIndexedDbStore(indexedDb);
  return {
    async addIfAbsent(key) {
      try {
        return await persistent.addIfAbsent(key);
      } catch {
        // Private mode, blocked storage or a closed database: deduplicate
        // for the lifetime of this Service Worker instead of failing.
        return memory.addIfAbsent(key);
      }
    },
  };
}

async function markOnce(store, eventId) {
  if (!eventId) return true;
  if (!store || typeof store.addIfAbsent !== "function") return true;
  return Boolean(await store.addIfAbsent(eventId));
}

function persistInbox(inbox, parsed) {
  if (!inbox || typeof inbox.savePayload !== "function") {
    return Promise.resolve([]);
  }
  try {
    const payload = parsed.items.length
      ? { items: parsed.items }
      : { url: parsed.url, listing_ids: parsed.listingIds };
    // The write starts before deduplication on purpose: the caller still
    // awaits it inside waitUntil, but it never delays the notification.
    return Promise.resolve(inbox.savePayload(payload)).catch(() => [
      { saved: false, reason: "error" },
    ]);
  } catch {
    return Promise.resolve([{ saved: false, reason: "error" }]);
  }
}

async function handlePushData(raw, store, inbox) {
  const parsed = parsePushPayload(raw);
  const persisted = persistInbox(inbox, parsed);
  let first = true;
  try {
    first = await markOnce(store, parsed.eventId);
  } catch {
    // Deduplication is best effort: never lose the notification or the write.
    first = true;
  }
  return {
    shown: first,
    parsed,
    title: first ? parsed.title : undefined,
    reason: first ? null : "duplicate",
    // Promise of the inbox results: the notification does not wait for it.
    inbox: persisted,
  };
}

async function notifyInboxUpdated(
  clientsApi,
  message = { type: "inbox-updated" }
) {
  if (!clientsApi || typeof clientsApi.matchAll !== "function") return 0;
  let windows = [];
  try {
    windows = await clientsApi.matchAll({
      type: "window",
      includeUncontrolled: true,
    });
  } catch {
    return 0;
  }
  let sent = 0;
  for (const client of windows) {
    if (typeof client?.postMessage !== "function") continue;
    try {
      client.postMessage(message);
      sent += 1;
    } catch {
      // A closed window must not break the notification flow.
    }
  }
  return sent;
}

async function processPush(
  raw,
  { store, inbox, clientsApi, showNotification } = {}
) {
  const result = await handlePushData(raw, store, inbox);
  if (result.shown && typeof showNotification === "function") {
    try {
      await showNotification(result.title, result.parsed);
    } catch {
      // The notification is best effort; persistence continues below.
    }
  }
  let inboxResults = [];
  try {
    inboxResults = await result.inbox;
  } catch {
    inboxResults = [];
  }
  // An image refresh of an existing publication also changes what the
  // inbox shows, even though it is not a new publication.
  if (
    Array.isArray(inboxResults) &&
    inboxResults.some((entry) => entry && (entry.saved || entry.updated))
  ) {
    await notifyInboxUpdated(clientsApi);
  }
  return { ...result, inboxResults };
}

function clickTarget(scope) {
  return new URL("./", scope).href;
}

async function focusOrOpen(clientsApi, targetUrl) {
  if (!clientsApi) return null;
  const root = new URL("./", targetUrl).href;
  const windows = await clientsApi.matchAll({
    type: "window",
    includeUncontrolled: true,
  });
  for (const client of windows) {
    if (
      typeof client.url === "string" &&
      client.url.startsWith(root) &&
      typeof client.focus === "function"
    ) {
      return client.focus();
    }
  }
  return typeof clientsApi.openWindow === "function"
    ? clientsApi.openWindow(targetUrl)
    : null;
}

async function openNotificationTarget(clientsApi, scope, url) {
  const root = clickTarget(scope);
  const normalizer = globalThis.FBScraperInbox?.normalizeFacebookUrl;
  const target = typeof normalizer === "function" ? normalizer(url) : null;
  if (!target) {
    return focusOrOpen(clientsApi, root);
  }
  return typeof clientsApi?.openWindow === "function"
    ? clientsApi.openWindow(target)
    : null;
}

function createInboxIfPossible() {
  try {
    const api = globalThis.FBScraperInbox;
    if (!api) return null;
    return api.createInbox(api.createIndexedDbBackend());
  } catch {
    return null;
  }
}

if (typeof self !== "undefined" && self.addEventListener) {
  self.addEventListener("install", (event) => {
    event.waitUntil(self.skipWaiting());
  });

  self.addEventListener("activate", (event) => {
    event.waitUntil(self.clients.claim());
  });

  self.addEventListener("push", (event) => {
    event.waitUntil(
      (async () => {
        try {
          let raw = null;
          try {
            raw = event.data ? event.data.json() : null;
          } catch {
            raw = null; // Invalid payload: show the generic notification.
          }
          const result = await processPush(raw, {
            store: createDedupeStore(),
            inbox: createInboxIfPossible(),
            clientsApi: self.clients,
            showNotification: (title, parsed) =>
              self.registration.showNotification(
                title,
                notificationOptions(parsed, self.registration.scope)
              ),
          });
          if (!result.parsed.valid) {
            // Never log the payload: it may contain the listing or the event.
            console.warn(
              "FBScraper push: payload inválido o sin event_id; no se deduplica."
            );
          }
        } catch {
          // A push must never crash or block the Service Worker.
        }
      })()
    );
  });

  self.addEventListener("notificationclick", (event) => {
    event.notification.close();
    event.waitUntil(
      openNotificationTarget(
        self.clients,
        self.registration.scope,
        event.notification?.data?.url ?? null
      )
    );
  });
}
