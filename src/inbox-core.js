// Permanent inbox shared by the page and the Service Worker.
//
// Classic script on purpose: index.html loads it with <script> and the Service
// Worker with importScripts(). It never stores image binaries, descriptions or
// seller data: only a stable id, the Facebook URL, an optional remote image
// reference, an optional price and the reception timestamp. Records never
// expire.

(function (global) {
  "use strict";

  const DB_NAME = "fbscraper-inbox";
  const DB_VERSION = 2;
  const STORE = "listings";
  const IMAGES_STORE = "images";
  const SETTINGS_STORE = "settings";
  const IMAGE_API_SETTING_KEY = "imageApi";
  const MAX_IMAGE_URL_LENGTH = 8192;
  const MAX_TITLE_LENGTH = 200;
  const FACEBOOK_HOSTS = Object.freeze(["facebook.com", "fb.com", "fb.watch"]);

  function isFacebookHost(hostname) {
    const host = String(hostname || "").toLowerCase();
    return FACEBOOK_HOSTS.some(
      (domain) => host === domain || host.endsWith("." + domain)
    );
  }

  function normalizeFacebookUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      return null;
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    if (url.username || url.password) return null;
    if (!isFacebookHost(url.hostname)) return null;
    // Canonical form: HTTPS, no query, no fragment, no trailing slash. The
    // query of a Marketplace item is tracking; the path identifies it.
    let path = url.pathname || "/";
    if (path.length > 1) path = path.replace(/\/+$/, "");
    return `https://${url.hostname.toLowerCase()}${path}`;
  }

  function normalizeImageUrl(raw) {
    if (typeof raw !== "string" || !raw.trim()) return null;
    let url;
    try {
      url = new URL(raw.trim());
    } catch {
      return null;
    }
    if (url.protocol !== "https:") return null;
    if (!url.hostname || url.username || url.password) return null;
    // Canonical URL: spaces and other unsafe characters are encoded.
    const text = url.href;
    return text.length > MAX_IMAGE_URL_LENGTH ? null : text;
  }

  function normalizeTitle(raw) {
    if (typeof raw !== "string") return null;
    const text = raw.trim();
    if (!text || text.length > MAX_TITLE_LENGTH) return null;
    if (Array.from(text).some((character) => character.charCodeAt(0) < 32)) {
      return null;
    }
    return text;
  }

  function formatAmount(amount, currency) {
    const code =
      typeof currency === "string" ? currency.trim().toUpperCase() : "";
    if (typeof Intl === "undefined") return String(amount);
    try {
      if (code) {
        return new Intl.NumberFormat("es", {
          style: "currency",
          currency: code,
          maximumFractionDigits: 2,
        }).format(amount);
      }
    } catch {
      // Unknown currency code: fall back to the plain number.
    }
    return new Intl.NumberFormat("es", { maximumFractionDigits: 2 }).format(
      amount
    );
  }

  // Accepts the structured price as delivered by FBScraper: an already
  // formatted string, a number (optionally with a currency code) or an object
  // with a label or an amount. It never reads the title.
  function normalizePrice(raw, currency) {
    let text = null;
    if (typeof raw === "string") {
      text = raw.trim();
    } else if (typeof raw === "number" && Number.isFinite(raw)) {
      text = formatAmount(raw, currency);
    } else if (raw && typeof raw === "object") {
      const label = [raw.formatted, raw.display, raw.label, raw.text].find(
        (value) => typeof value === "string" && value.trim()
      );
      if (label) {
        text = label.trim();
      } else if (typeof raw.amount === "number" && Number.isFinite(raw.amount)) {
        text = formatAmount(raw.amount, raw.currency ?? currency);
      }
    }
    if (!text) return null;
    text = text.replace(/\s+/g, " ");
    if (Array.from(text).some((character) => character.charCodeAt(0) < 32)) {
      return null;
    }
    return text;
  }

  function stableListingId({ listingId, url }) {
    const id =
      listingId === null || listingId === undefined
        ? ""
        : String(listingId).trim();
    // Never use event_id here: one event may carry several publications.
    return id ? `listing:${id}` : `url:${url}`;
  }

  function itemsFromPayload(payload) {
    if (!payload || typeof payload !== "object") return [];
    if (Array.isArray(payload.items) && payload.items.length) {
      return payload.items;
    }
    // Backward compatibility with the pre-items payload.
    if (typeof payload.url === "string" && payload.url.trim()) {
      const ids = Array.isArray(payload.listing_ids)
        ? payload.listing_ids
        : [];
      return [
        {
          listing_id: ids.length === 1 ? ids[0] : null,
          url: payload.url,
          image_url: null,
        },
      ];
    }
    return [];
  }

  function createMemoryBackend() {
    const byId = new Map();
    const byUrl = new Map();
    const images = new Map();
    const settings = new Map();
    return {
      async add(record) {
        if (byId.has(record.id) || byUrl.has(record.url)) {
          return { saved: false, reason: "duplicate", id: record.id };
        }
        byId.set(record.id, { ...record });
        byUrl.set(record.url, record.id);
        return { saved: true, id: record.id };
      },
      async put(record) {
        if (!byId.has(record.id)) return false;
        byId.set(record.id, { ...record });
        byUrl.set(record.url, record.id);
        return true;
      },
      async get(id) {
        const record = byId.get(id);
        return record ? { ...record } : null;
      },
      async findByUrl(url) {
        const id = byUrl.get(url);
        return id ? { ...byId.get(id) } : null;
      },
      async list() {
        return Array.from(byId.values(), (record) => ({ ...record }));
      },
      async remove(id) {
        const record = byId.get(id);
        if (!record) return false;
        byId.delete(id);
        byUrl.delete(record.url);
        return true;
      },
      async clear() {
        const deleted = byId.size;
        byId.clear();
        byUrl.clear();
        return deleted;
      },
      async getImage(imageId) {
        const record = images.get(imageId);
        return record ? { ...record } : null;
      },
      async putImage(record) {
        images.set(record.imageId, { ...record });
        return record.imageId;
      },
      async deleteImage(imageId) {
        return images.delete(imageId);
      },
      async getSetting(key) {
        return settings.has(key) ? settings.get(key) : null;
      },
      async putSetting(key, value) {
        settings.set(key, value);
        return key;
      },
      async deleteSetting(key) {
        return settings.delete(key);
      },
    };
  }

  function openDatabase(indexedDb, dbName) {
    return new Promise((resolve, reject) => {
      const request = indexedDb.open(dbName, DB_VERSION);
      request.onupgradeneeded = () => {
        const database = request.result;
        if (!database.objectStoreNames.contains(STORE)) {
          const store = database.createObjectStore(STORE, { keyPath: "id" });
          store.createIndex("url", "url", { unique: true });
          store.createIndex("receivedAt", "receivedAt");
        }
        if (!database.objectStoreNames.contains(IMAGES_STORE)) {
          database.createObjectStore(IMAGES_STORE, { keyPath: "imageId" });
        }
        if (!database.objectStoreNames.contains(SETTINGS_STORE)) {
          database.createObjectStore(SETTINGS_STORE, { keyPath: "key" });
        }
      };
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  function createIndexedDbBackend(
    indexedDb = global.indexedDB,
    { dbName = DB_NAME } = {}
  ) {
    if (!indexedDb) {
      throw new Error("IndexedDB no está disponible.");
    }
    const open = () => openDatabase(indexedDb, dbName);
    return {
      async add(record) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readwrite");
          const store = transaction.objectStore(STORE);
          const request = store.add(record);
          let outcome = { saved: false, reason: "duplicate", id: record.id };
          request.onsuccess = () => {
            outcome = { saved: true, id: record.id };
          };
          request.onerror = (event) => {
            if (request.error?.name === "ConstraintError") {
              event.preventDefault();
              event.stopPropagation();
              outcome = { saved: false, reason: "duplicate", id: record.id };
            }
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(outcome);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error || request.error);
          };
        });
      },
      async put(record) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readwrite");
          const request = transaction.objectStore(STORE).put(record);
          transaction.oncomplete = () => {
            database.close();
            resolve(true);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error || request.error);
          };
        });
      },
      async get(id) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readonly");
          const request = transaction.objectStore(STORE).get(id);
          let value = null;
          request.onsuccess = () => {
            value = request.result ?? null;
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(value);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async findByUrl(url) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readonly");
          const request = transaction.objectStore(STORE).index("url").get(url);
          let value = null;
          request.onsuccess = () => {
            value = request.result ?? null;
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(value);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async list() {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readonly");
          const request = transaction.objectStore(STORE).getAll();
          let rows = [];
          request.onsuccess = () => {
            rows = request.result ?? [];
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(rows);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async remove(id) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readwrite");
          const store = transaction.objectStore(STORE);
          const lookup = store.get(id);
          let deleted = false;
          lookup.onsuccess = () => {
            if (lookup.result) {
              deleted = true;
              store.delete(id);
            }
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(deleted);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async clear() {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(STORE, "readwrite");
          const store = transaction.objectStore(STORE);
          let deleted = 0;
          const count = store.count();
          count.onsuccess = () => {
            deleted = count.result ?? 0;
          };
          store.clear();
          transaction.oncomplete = () => {
            database.close();
            resolve(deleted);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async getImage(imageId) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(IMAGES_STORE, "readonly");
          const request = transaction.objectStore(IMAGES_STORE).get(imageId);
          let value = null;
          request.onsuccess = () => {
            value = request.result ?? null;
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(value);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async putImage(record) {
        if (!record || typeof record.imageId !== "string" || !record.imageId) {
          throw new TypeError("imageId is required");
        }
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(IMAGES_STORE, "readwrite");
          transaction.objectStore(IMAGES_STORE).put(record);
          transaction.oncomplete = () => {
            database.close();
            resolve(record.imageId);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async deleteImage(imageId) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(IMAGES_STORE, "readwrite");
          const store = transaction.objectStore(IMAGES_STORE);
          const lookup = store.get(imageId);
          let deleted = false;
          lookup.onsuccess = () => {
            if (lookup.result !== undefined) {
              deleted = true;
              store.delete(imageId);
            }
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(deleted);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async getSetting(key) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(SETTINGS_STORE, "readonly");
          const request = transaction.objectStore(SETTINGS_STORE).get(key);
          let value = null;
          request.onsuccess = () => {
            value = request.result?.value ?? null;
          };
          transaction.oncomplete = () => {
            database.close();
            resolve(value);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async putSetting(key, value) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(SETTINGS_STORE, "readwrite");
          transaction.objectStore(SETTINGS_STORE).put({ key, value });
          transaction.oncomplete = () => {
            database.close();
            resolve(key);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
      async deleteSetting(key) {
        const database = await open();
        return new Promise((resolve, reject) => {
          const transaction = database.transaction(SETTINGS_STORE, "readwrite");
          transaction.objectStore(SETTINGS_STORE).delete(key);
          transaction.oncomplete = () => {
            database.close();
            resolve(true);
          };
          transaction.onabort = () => {
            database.close();
            reject(transaction.error);
          };
        });
      },
    };
  }

  function createInbox(backend) {
    async function save({
      listingId,
      url,
      imageUrl,
      title,
      price,
      currency,
      imageId,
      imageStatus,
      imageUpdatedAt,
      imageError,
      receivedAt,
    } = {}) {
      const canonical = normalizeFacebookUrl(url);
      if (!canonical) {
        return { saved: false, reason: "invalid-url" };
      }
      const id = stableListingId({ listingId, url: canonical });
      const normalizedImage = normalizeImageUrl(imageUrl);
      const normalizedPrice = normalizePrice(price, currency);
      const existing =
        (await backend.get(id)) || (await backend.findByUrl(canonical));
      if (existing) {
        const storedImage =
          typeof existing.imageUrl === "string" ? existing.imageUrl : null;
        const storedPrice =
          typeof existing.price === "string" ? existing.price : null;
        const imageChanged = Boolean(
          normalizedImage && normalizedImage !== storedImage
        );
        const priceChanged = Boolean(
          normalizedPrice && normalizedPrice !== storedPrice
        );
        if (
          (imageChanged || priceChanged) &&
          typeof backend.put === "function"
        ) {
          try {
            // Only the refreshed fields change: id, URL, title and reception
            // date stay untouched.
            const updated = await backend.put({
              ...existing,
              ...(imageChanged ? { imageUrl: normalizedImage } : {}),
              ...(priceChanged ? { price: normalizedPrice } : {}),
            });
            if (updated) {
              return {
                saved: false,
                reason: "duplicate",
                id: existing.id,
                updated: true,
              };
            }
          } catch {
            // A failed refresh is still a duplicate, never a new entry.
          }
        }
        return { saved: false, reason: "duplicate", id: existing.id };
      }
      const record = {
        id,
        url: canonical,
        imageUrl: normalizedImage,
        title: normalizeTitle(title),
        ...(normalizedPrice ? { price: normalizedPrice } : {}),
        ...(typeof imageId === "string" && imageId ? { imageId } : {}),
        ...(typeof imageStatus === "string" ? { imageStatus } : {}),
        ...(Number.isFinite(imageUpdatedAt) ? { imageUpdatedAt } : {}),
        ...(typeof imageError === "string" ? { imageError } : {}),
        receivedAt: Number.isFinite(receivedAt) ? receivedAt : Date.now(),
      };
      return backend.add(record);
    }

    async function savePayload(payload) {
      const results = [];
      for (const item of itemsFromPayload(payload)) {
        try {
          results.push(
            await save({
              listingId: item.listing_id,
              url: item.url,
              imageUrl: item.image_url,
              title: item.title,
              price: item.price,
              currency: item.currency,
            })
          );
        } catch {
          // One broken item never discards the rest of the event.
          results.push({ saved: false, reason: "error" });
        }
      }
      return results;
    }

    async function list() {
      const rows = await backend.list();
      return rows.sort((left, right) => right.receivedAt - left.receivedAt);
    }

    async function update(id, fields) {
      const current = await backend.get(id);
      if (!current) return null;
      const updated = { ...current, ...fields };
      const stored = await backend.put(updated);
      return stored ? updated : null;
    }

    return {
      save,
      savePayload,
      list,
      update,
      remove: (id) => backend.remove(id),
      clear: () => backend.clear(),
      get: (id) => backend.get(id),
      getImage: (imageId) => backend.getImage(imageId),
      putImage: (record) => backend.putImage(record),
      deleteImage: (imageId) => backend.deleteImage(imageId),
      getSetting: (key) => backend.getSetting(key),
      putSetting: (key, value) => backend.putSetting(key, value),
      deleteSetting: (key) => backend.deleteSetting(key),
    };
  }

  global.FBScraperInbox = Object.freeze({
    DB_NAME,
    IMAGE_API_SETTING_KEY,
    FACEBOOK_HOSTS,
    normalizeFacebookUrl,
    normalizeImageUrl,
    normalizeTitle,
    normalizePrice,
    stableListingId,
    itemsFromPayload,
    createMemoryBackend,
    createIndexedDbBackend,
    createInbox,
  });
})(globalThis);
