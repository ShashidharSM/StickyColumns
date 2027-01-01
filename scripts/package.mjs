import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const dist = new URL("../dist/", import.meta.url);
const releaseFiles = ["StickyColumns.html", "LICENSE", "README.md"];
const archive = "StickyColumns.zip";
const temporaryArchive = `.StickyColumns-${randomUUID()}.zip`;

await Promise.all([
  copyFile(new URL("../LICENSE", import.meta.url), new URL("LICENSE", dist)),
  copyFile(new URL("../docs/release-readme.md", import.meta.url), new URL("README.md", dist)),
]);

try {
  await promisify(execFile)("zip", ["-q", "-X", temporaryArchive, ...releaseFiles], { cwd: fileURLToPath(dist) });
} catch (error) {
  if (error.code === "ENOENT") throw new Error("Install the zip command to package StickyColumns.");
  throw error;
}
await rename(new URL(temporaryArchive, dist), new URL(archive, dist));
console.log(`Packaged dist/${archive}`);
