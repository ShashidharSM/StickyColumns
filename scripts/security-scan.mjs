import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const read = path => readFile(new URL("../" + path, import.meta.url), "utf8");
const [html, template, app, board, manifestText, lockText] = await Promise.all([
  "dist/StickyColumns.html", "src/template.html", "src/app.jsx", "src/board.mjs",
  "package.json", "package-lock.json",
].map(read));

const policy = html.match(/http-equiv="Content-Security-Policy" content="([^"]+)"/)?.[1];
assert.match(policy ?? "", /default-src 'none'/);
assert.match(policy, /(?:^|; )script-src (?:'sha256-[A-Za-z0-9+/=]+' ?)+(?:;|$)/);
const scripts = [...html.matchAll(/<script([^>]*)>([\s\S]*?)<\/script>/gi)];
assert.equal(scripts.length, 2, "Expected only the two built-in scripts");
for (const [, attributes, source] of scripts) {
  assert.equal(attributes, "", "Scripts must be inline");
  const hash = createHash("sha256").update(source).digest("base64");
  assert.ok(policy.includes("'sha256-" + hash + "'"), "Script must match the CSP");
}
assert.doesNotMatch(template, /\b(?:src|srcset)\s*=/i, "Unexpected resource URL");
assert.doesNotMatch(app + board, /dangerouslySetInnerHTML|\b(?:innerHTML|outerHTML|insertAdjacentHTML|eval|fetch|XMLHttpRequest|WebSocket|sendBeacon)\b/);
const manifest = JSON.parse(manifestText);
const lock = JSON.parse(lockText);
for (const [name, version] of Object.entries({ ...manifest.dependencies, ...manifest.devDependencies })) {
  assert.match(version, /^\d+\.\d+\.\d+$/);
  assert.equal(lock.packages["node_modules/" + name]?.version, version);
}
for (const [name, dependency] of Object.entries(lock.packages)) {
  if (!name) continue;
  assert.match(dependency.resolved, /^https:\/\/registry\.npmjs\.org\//);
  assert.match(dependency.integrity, /^sha512-/);
}
console.log("Local security checks passed for CSP hashes, resource loading, source sinks, and dependency pins.");
