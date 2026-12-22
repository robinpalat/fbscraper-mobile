// Guided pairing between FBScraper Mobile and the private Debian image API.
// The API token never leaves the phone except as the Authorization header for
// image requests; pairing sends only its SHA-256 hash.

export const IMAGE_API_SETTING_KEY = "imageApi";
export const PAIRING_PENDING_KEY = "imagePairingPending";
const INVITATION_PREFIX = "FBPAIR1";
const CODE_RE = /^[A-Za-z0-9_-]{16,128}$/;

export class PairingError extends Error {
  constructor(code, message) {
    super(message || code);
    this.code = code;
  }
}

function base64UrlEncode(bytes) {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(text) {
  const value = String(text || "").replace(/-/g, "+").replace(/_/g, "/");
  const padded = value + "=".repeat((4 - (value.length % 4)) % 4);
  const binary = atob(padded);
  return Uint8Array.from(binary, (character) => character.charCodeAt(0));
}

export function parsePairingInvitation(raw) {
  if (typeof raw !== "string" || !raw.trim()) {
    throw new PairingError("invalid_invitation", "El código no es válido.");
  }
  const parts = raw.trim().split(".");
  if (parts.length !== 3 || parts[0] !== INVITATION_PREFIX) {
    throw new PairingError("invalid_invitation", "El código no es válido.");
  }
  if (!CODE_RE.test(parts[2])) {
    throw new PairingError("invalid_invitation", "El código no es válido.");
  }
  let base;
  try {
    base = new TextDecoder().decode(base64UrlDecode(parts[1]));
  } catch {
    throw new PairingError("invalid_invitation", "El código no es válido.");
  }
  let url;
  try {
    url = new URL(base);
  } catch {
    throw new PairingError("invalid_invitation", "El código no es válido.");
  }
  if (
    url.protocol !== "https:" ||
    !url.hostname ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new PairingError(
      "invalid_origin",
      "La dirección del ordenador no es una URL HTTPS válida."
    );
  }
  return {
    apiBaseUrl: url.href.replace(/\/+$/, ""),
    origin: url.origin,
    hostname: url.hostname,
    code: parts[2],
    invitation: raw.trim(),
  };
}

export function generateApiToken(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.getRandomValues) {
    throw new PairingError(
      "crypto_unavailable",
      "No se puede generar una conexión segura en este navegador."
    );
  }
  const bytes = new Uint8Array(32);
  cryptoImpl.getRandomValues(bytes);
  return "fbs1_" + base64UrlEncode(bytes);
}

export function generateClaimSecret(cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.getRandomValues) {
    throw new PairingError(
      "crypto_unavailable",
      "No se puede generar una conexión segura en este navegador."
    );
  }
  const bytes = new Uint8Array(32);
  cryptoImpl.getRandomValues(bytes);
  return base64UrlEncode(bytes);
}

export async function sha256Text(value, cryptoImpl = globalThis.crypto) {
  if (!cryptoImpl?.subtle?.digest) {
    throw new PairingError(
      "crypto_unavailable",
      "No se puede verificar la conexión en este navegador."
    );
  }
  const data = new TextEncoder().encode(String(value));
  const digest = await cryptoImpl.subtle.digest("SHA-256", data);
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, "0")
  ).join("");
}

function pairingUrl(apiBaseUrl, path) {
  if (typeof path !== "string" || !path.startsWith("/api/pairing/")) {
    throw new PairingError("invalid_path", "La ruta de conexión no es válida.");
  }
  const base = new URL(apiBaseUrl);
  if (base.protocol !== "https:" || !base.hostname) {
    throw new PairingError("invalid_origin", "La dirección no es HTTPS.");
  }
  const target = new URL(path, base.href.endsWith("/") ? base.href : `${base.href}/`);
  if (target.origin !== base.origin || target.protocol !== "https:") {
    throw new PairingError("invalid_origin", "La ruta no pertenece al servidor.");
  }
  return target.href;
}

function expiryTime(value) {
  if (typeof value === "number") return value;
  if (typeof value !== "string" || !value.trim()) return null;
  let text = value.trim();
  if (!/[zZ]|[+-]\d\d:?\d\d$/.test(text)) {
    text = text.replace(" ", "T") + "Z";
  }
  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

function retryAfterMs(response, nowMs) {
  const value = response?.headers?.get?.("retry-after");
  if (!value) return 60000;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000);
  const date = Date.parse(String(value));
  return Number.isNaN(date) ? 60000 : Math.max(0, date - nowMs);
}

async function jsonBody(response) {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export function createPairingManager({
  inbox,
  fetchImpl = globalThis.fetch
    ? (...args) => globalThis.fetch(...args)
    : undefined,
  cryptoImpl = globalThis.crypto,
  now = () => Date.now(),
  setTimeoutImpl = (callback, delay) => setTimeout(callback, delay),
  clearTimeoutImpl = (identifier) => clearTimeout(identifier),
  pollIntervalMs = 2000,
  maxRetries = 3,
  retryDelaysMs = [1000, 5000, 15000],
  onStateChange = () => {},
  confirmOrigin = async () => true,
} = {}) {
  if (!inbox) throw new Error("inbox is required");
  let pending = null;
  let timer = null;
  let running = false;
  let lastTerminal = null;

  const snapshot = () => {
    if (pending) {
      return {
        phase: pending.phase,
        device_name: pending.device_name || null,
        api_base_url: pending.api_base_url || null,
        expires_at: pending.expires_at || null,
        last_error: pending.last_error || null,
        attempts: pending.attempts || 0,
        has_pairing: Boolean(pending.pairing_id),
      };
    }
    return lastTerminal || { phase: "idle" };
  };

  const emit = () => {
    try {
      onStateChange(snapshot());
    } catch {
      // Presentation callbacks never break persistence or polling.
    }
  };

  const stopTimer = () => {
    if (timer !== null) {
      try {
        clearTimeoutImpl(timer);
      } catch {
        // The timer may already have fired.
      }
      timer = null;
    }
  };

  const persist = async () => {
    if (!pending) return;
    await inbox.putSetting(PAIRING_PENDING_KEY, pending);
  };

  const clearPending = async () => {
    stopTimer();
    if (pending) await inbox.deleteSetting(PAIRING_PENDING_KEY);
    pending = null;
  };

  const schedule = (delay, callback) => {
    stopTimer();
    timer = setTimeoutImpl(async () => {
      timer = null;
      try {
        await callback();
      } catch {
        // A scheduled failure remains visible in the pending state.
      }
    }, Math.max(0, Number(delay) || 0));
  };

  const finish = async (phase, message) => {
    lastTerminal = { phase, message };
    await clearPending();
    emit();
  };

  const transient = async (message, retryAfter = null) => {
    if (!pending) return;
    pending.attempts = (pending.attempts || 0) + 1;
    pending.last_error = message;
    if (pending.attempts > maxRetries) {
      pending.phase = "error";
      await persist();
      emit();
      return;
    }
    await persist();
    emit();
    const delay =
      retryAfter ??
      retryDelaysMs[Math.min(pending.attempts - 1, retryDelaysMs.length - 1)] ??
      1000;
    const resume = pending.pairing_id ? pollStatus : claim;
    schedule(delay, resume);
  };

  async function claim() {
    if (!pending || running) return snapshot();
    if (pending.pairing_id) return snapshot();
    running = true;
    try {
      const tokenHash = await sha256Text(pending.token, cryptoImpl);
      const body = {
        code: pending.pairing_code,
        device_id: pending.device_id,
        device_name: pending.device_name,
        claim_secret: pending.claim_secret,
        token_hash: tokenHash,
      };
      let response;
      try {
        response = await fetchImpl(
          pairingUrl(pending.api_base_url, "/api/pairing/claim"),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
          }
        );
      } catch {
        await transient("No se pudo conectar con el ordenador.");
        return snapshot();
      }
      if (response.status === 429) {
        await transient(
          "El ordenador está ocupado. Se reintentará.",
          retryAfterMs(response, now())
        );
        return snapshot();
      }
      if (response.status === 404) {
        await finish("expired", "El código ha caducado o ya está en uso.");
        return snapshot();
      }
      if (response.status === 409) {
        await finish("error", "Otra solicitud utilizó este código.");
        return snapshot();
      }
      if (response.status >= 500 || response.status === 408) {
        await transient("El ordenador no está disponible.");
        return snapshot();
      }
      if (!response.ok) {
        await finish("error", "No se pudo iniciar la conexión.");
        return snapshot();
      }
      const data = await jsonBody(response);
      if (!data || typeof data.pairing_id !== "string") {
        await finish("error", "La respuesta del ordenador no es válida.");
        return snapshot();
      }
      pending.phase = "waiting";
      pending.pairing_id = data.pairing_id;
      pending.expires_at = data.expires_at || null;
      pending.invitation_code = null;
      pending.pairing_code = null;
      pending.attempts = 0;
      pending.last_error = null;
      await persist();
      emit();
      schedule(pollIntervalMs, pollStatus);
      return snapshot();
    } finally {
      running = false;
    }
  }

  async function pollStatus() {
    if (!pending || !pending.pairing_id || running) return snapshot();
    const expiry = expiryTime(pending.expires_at);
    if (expiry !== null && now() >= expiry) {
      await finish("expired", "La conexión ha caducado.");
      return snapshot();
    }
    running = true;
    try {
      let response;
      try {
        response = await fetchImpl(
          pairingUrl(pending.api_base_url, "/api/pairing/status"),
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              pairing_id: pending.pairing_id,
              claim_secret: pending.claim_secret,
            }),
          }
        );
      } catch {
        await transient("Sin conexión con el ordenador.");
        return snapshot();
      }
      if (response.status === 429) {
        await transient(
          "El ordenador está ocupado. Se reintentará.",
          retryAfterMs(response, now())
        );
        return snapshot();
      }
      if (response.status === 404) {
        pending.phase = "error";
        pending.last_error = "La conexión ya no es válida.";
        await persist();
        emit();
        return snapshot();
      }
      if (response.status >= 500 || response.status === 408) {
        await transient("El ordenador no está disponible.");
        return snapshot();
      }
      if (!response.ok) {
        pending.phase = "error";
        pending.last_error = "No se pudo comprobar la conexión.";
        await persist();
        emit();
        return snapshot();
      }
      const data = await jsonBody(response);
      const status = data?.status;
      if (status === "pending") {
        pending.attempts = 0;
        pending.last_error = null;
        await persist();
        emit();
        schedule(pollIntervalMs, pollStatus);
      } else if (status === "authorized") {
        const connection = {
          device_id: pending.device_id,
          api_base_url: pending.api_base_url,
          token: pending.token,
          enabled: false,
          imported_at: now(),
        };
        await inbox.putSetting(IMAGE_API_SETTING_KEY, connection);
        lastTerminal = { phase: "connected", message: "Teléfono conectado." };
        await clearPending();
        emit();
      } else if (status === "rejected") {
        await finish("rejected", "El ordenador rechazó la conexión.");
      } else if (status === "expired") {
        await finish("expired", "La conexión ha caducado.");
      } else {
        pending.phase = "error";
        pending.last_error = "Estado de conexión desconocido.";
        await persist();
        emit();
      }
      return snapshot();
    } finally {
      running = false;
    }
  }

  async function loadPending() {
    pending = await inbox.getSetting(PAIRING_PENDING_KEY);
    if (
      pending &&
      (!pending.token ||
        !pending.claim_secret ||
        !pending.api_base_url ||
        (!pending.pairing_id && !pending.pairing_code))
    ) {
      await clearPending();
    }
    emit();
    return snapshot();
  }

  async function resumePending() {
    if (!pending) await loadPending();
    if (!pending) return snapshot();
    const expiry = expiryTime(pending.expires_at);
    if (expiry !== null && now() >= expiry) {
      await finish("expired", "La conexión ha caducado.");
      return snapshot();
    }
    if (pending.phase === "error" && !pending.pairing_id) return snapshot();
    return pending.pairing_id ? pollStatus() : claim();
  }

  return {
    load: loadPending,
    resume: resumePending,
    async connect(invitation, { deviceId, deviceName } = {}) {
      if (running) throw new PairingError("busy", "Ya hay una conexión en curso.");
      const parsed = parsePairingInvitation(invitation);
      const existing = await inbox.getSetting(IMAGE_API_SETTING_KEY);
      let knownOrigin = null;
      if (existing?.api_base_url) {
        try {
          knownOrigin = new URL(existing.api_base_url).origin;
        } catch {
          knownOrigin = null;
        }
      }
      if (parsed.origin !== knownOrigin) {
        const accepted = await confirmOrigin(parsed);
        if (!accepted) return { phase: "origin_cancelled" };
      }
      if (pending) {
        if (pending.invitation_code !== parsed.invitation) {
          throw new PairingError(
            "pairing_pending",
            "Ya hay una conexión pendiente. Cancélala antes de usar otro código."
          );
        }
        return resumePending();
      }
      if (!deviceId || typeof fetchImpl !== "function") {
        throw new PairingError("invalid_device", "No se pudo identificar el teléfono.");
      }
      const token = generateApiToken(cryptoImpl);
      const claimSecret = generateClaimSecret(cryptoImpl);
      pending = {
        phase: "claiming",
        invitation_code: parsed.invitation,
        pairing_code: parsed.code,
        api_base_url: parsed.apiBaseUrl,
        device_id: String(deviceId),
        device_name: String(deviceName || "Teléfono Android"),
        token,
        claim_secret: claimSecret,
        created_at: now(),
        expires_at: null,
        attempts: 0,
        last_error: null,
      };
      // Persist before the first network request: a lost response can be
      // retried with exactly the same identity.
      await persist();
      emit();
      return claim();
    },
    async cancel() {
      lastTerminal = { phase: "cancelled", message: "Conexión cancelada." };
      await clearPending();
      emit();
      return snapshot();
    },
    stop() {
      stopTimer();
    },
    snapshot,
  };
}
