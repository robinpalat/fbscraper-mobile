import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const exists = (path) => existsSync(new URL(`../${path}`, import.meta.url));

test("index.html only uses relative asset paths", () => {
  const html = read("index.html");
  for (const expected of [
    'href="./manifest.webmanifest"',
    'href="./styles/main.css"',
    'src="./src/app.js"',
    'src="./src/inbox-core.js"',
    'src="./src/vendor/qrcode.js"',
    'src="./assets/icon-192.png"',
  ]) {
    assert.ok(html.includes(expected), `missing ${expected}`);
  }
  assert.doesNotMatch(html, /(?:href|src)="\/(?!\/)/);
});

test("manifest is scoped to its own directory for GitHub Pages", () => {
  const manifest = JSON.parse(read("manifest.webmanifest"));
  assert.equal(manifest.name, "FBScraper Mobile");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "./");
  assert.equal(manifest.scope, "./");
  assert.equal(manifest.id, "./");
  for (const icon of manifest.icons) {
    assert.match(icon.src, /^\.\//);
    assert.ok(exists(icon.src), `missing icon ${icon.src}`);
    const png = readFileSync(new URL(`../${icon.src}`, import.meta.url));
    assert.equal(png.subarray(1, 4).toString("ascii"), "PNG");
    const size = `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
    assert.equal(size, icon.sizes);
  }
});

test("home shows only the inbox; settings and status keep the rest", () => {
  const html = read("index.html");
  const settingsAt = html.indexOf('id="view-settings"');
  const statusAt = html.indexOf('id="view-status"');
  const home = html.slice(html.indexOf('id="view-home"'), settingsAt);
  const settings = html.slice(settingsAt, statusAt);
  const status = html.slice(statusAt);

  assert.match(home, /id="inbox-list"/);
  assert.doesNotMatch(home, /id="inbox-title"/);
  for (const id of [
    "status-title",
    "device-title",
    "notifications-title",
    "pairing-title",
    "image-api-title",
  ]) {
    assert.doesNotMatch(home, new RegExp(`id="${id}"`));
  }

  for (const id of [
    "device-title",
    "notifications-title",
    "pairing-title",
    "image-api-title",
  ]) {
    assert.match(settings, new RegExp(`id="${id}"`));
  }

  for (const id of [
    "status-support",
    "status-permission",
    "status-subscription",
    "status-linkage",
  ]) {
    assert.match(status, new RegExp(`id="${id}"`));
  }

  assert.match(html, /id="settings-button"/);
  assert.match(html, /id="status-button"/);
  assert.match(html, /id="clear-inbox-button"/);
  assert.match(html, /id="image-api-enabled" type="checkbox" disabled/);
});

test("every local asset referenced by index.html exists", () => {
  const html = read("index.html");
  const references = [
    ...html.matchAll(/(?:href|src)="(\.\/[^"]+)"/g),
  ].map((match) => match[1]);
  assert.ok(references.length > 0);
  for (const reference of references) {
    assert.ok(exists(reference), `missing ${reference}`);
  }
});

test("GitHub Pages preparation files are present", () => {
  assert.ok(exists(".nojekyll"));
  const workflow = read(".github/workflows/pages.yml");
  assert.match(workflow, /path: \./);
  assert.match(workflow, /actions\/configure-pages@/);
  assert.match(workflow, /actions\/upload-pages-artifact@/);
  assert.match(workflow, /actions\/deploy-pages@/);
  assert.doesNotMatch(workflow, /path: fbscraper/);
});

test("no references to the mother repository or personal paths", () => {
  const textExtensions = new Set([
    ".js",
    ".html",
    ".css",
    ".json",
    ".md",
    ".yml",
    ".webmanifest",
  ]);
  const root = new URL("../", import.meta.url);
  const skip = new Set([".git", "node_modules"]);
  const forbidden = [
    ["fbscraper", "mobile"].join("_"),
    ["", "home", "robin"].join("/"),
    ["fb", "marketplace", "scraper"].join("-"),
    ["1", "Devin"].join(""),
  ];

  const walk = (directory) => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const child = new URL(`${entry.name}${entry.isDirectory() ? "/" : ""}`, directory);
      if (entry.isDirectory()) {
        walk(child);
        continue;
      }
      const extension = entry.name.includes(".")
        ? `.${entry.name.split(".").pop()}`
        : "";
      if (!textExtensions.has(extension)) continue;
      const content = readFileSync(child, "utf8");
      for (const needle of forbidden) {
        assert.equal(
          content.includes(needle),
          false,
          `${entry.name} references ${needle}`
        );
      }
    }
  };
  walk(root);
});

test("service worker and config use relative URLs", () => {
  const config = read("src/config.js");
  assert.match(config, /SERVICE_WORKER_URL\s*=\s*"\.\/service-worker\.js"/);
  assert.match(config, /SERVICE_WORKER_SCOPE\s*=\s*"\.\/"/);

  const worker = read("service-worker.js");
  // Classic worker: no imports, so it works in every supported browser.
  assert.doesNotMatch(worker, /^\s*import\s/m);
  assert.match(worker, /importScripts\("\.\/src\/inbox-core\.js"\)/);
  assert.match(worker, /addEventListener\("push"/);
  assert.match(worker, /addEventListener\("notificationclick"/);
  assert.ok(exists("src/inbox-core.js"));
});

test("the vendored QR encoder is present with its MIT notice", () => {
  const vendor = read("src/vendor/qrcode.js");
  assert.match(vendor, /MIT/);
  assert.match(vendor, /Kazuhiko Arase/);
});

test("image API settings keep technical details inside advanced options", () => {
  const html = read("index.html");
  const start = html.indexOf('id="image-api-title"');
  const end = html.indexOf('class="hint privacy-note"');
  const section = html.slice(start, end);
  assert.match(section, /Imágenes en el teléfono/);
  assert.match(section, /Descargar imágenes automáticamente/);
  for (const pairingId of [
    'image-pairing-start',
    'image-pairing-code',
    'image-pairing-connect',
    'image-pairing-cancel',
  ]) {
    assert.match(section, new RegExp(`id="${pairingId}"`));
  }
  const advancedAt = section.indexOf('<details class="advanced-options">');
  const jsonAt = section.indexOf('id="image-api-json"');
  assert.ok(advancedAt >= 0, "advanced options are missing");
  assert.ok(jsonAt > advancedAt, "manual import must be inside advanced options");
  const normal = section.slice(0, advancedAt);
  for (const forbidden of [
    "device_id",
    "api_base_url",
    "fbs1_",
    "Documento de conexión fbscraper-api",
    "<textarea",
  ]) {
    assert.equal(normal.includes(forbidden), false, forbidden);
  }
});
