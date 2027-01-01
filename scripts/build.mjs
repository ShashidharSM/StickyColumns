import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const template = await readFile(new URL("../src/template.html", import.meta.url), "utf8");
const { outputFiles } = await build({
  entryPoints: [fileURLToPath(new URL("../src/app.jsx", import.meta.url))],
  bundle: true,
  minify: true,
  write: false,
  legalComments: "inline",
  define: { "process.env.NODE_ENV": '"production"' },
});
const licenses = await Promise.all(["react", "react-dom", "scheduler"].map(async name => {
  const license = await readFile(new URL("../node_modules/" + name + "/LICENSE", import.meta.url), "utf8");
  return name + "\n" + license.trim();
}));
const bundled = "/*!\n" + licenses.join("\n\n") + "\n*/\n" + outputFiles[0].text;
const script = bundled.replace(/<\/script/gi, "<\\/script");
const html = template.replace("<!-- APP_SCRIPT -->", () => "<script>" + script + "</script>");
const hashes = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)]
  .map(([, body]) => "'sha256-" + createHash("sha256").update(body).digest("base64") + "'");
const policy = `default-src 'none'; script-src ${hashes.join(" ")}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
const release = html.replace("<head>", () => '<head>\n  <meta http-equiv="Content-Security-Policy" content="' + policy + '">');
const dist = new URL("../dist/", import.meta.url);
const target = new URL("StickyColumns.html", dist);
if (process.argv.includes("--check")) {
  const existing = await readFile(target).catch(error => {
    if (error.code === "ENOENT") return null;
    throw error;
  });
  if (!existing?.equals(Buffer.from(release))) {
    throw new Error("dist/StickyColumns.html is missing or stale. Run npm run build.");
  }
  console.log("dist/StickyColumns.html matches the current source.");
} else {
  await mkdir(dist, { recursive: true });
  await writeFile(target, release);
}
