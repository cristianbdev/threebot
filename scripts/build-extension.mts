#!/usr/bin/env node
// Builds the My Browser extension into extensions/browser/dist, as ESM and unminified so it can be read. It uses the
// bundler and React that web/ already installs, so it adds no dependency.
//   node scripts/build-extension.mts [--entry <service-worker.mts>] [--out <dir>] [--version 1.2.3]
//   node scripts/build-extension.mts --zip <release dir> [--version 1.2.3]
// --zip also writes threebot-browser-extension.zip there and adds its line to that directory's SHA256SUMS. The name
// has no version, so releases/latest/download/ keeps working.
import { createHash } from "node:crypto";
import { appendFileSync, cpSync, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath, pathToFileURL } from "node:url";

const ZIP_NAME = "threebot-browser-extension.zip";
const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "extensions", "browser");
const option = (name: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const entry = path.resolve(option("--entry") ?? path.join(source, "src", "sw.mts"));
const out = path.resolve(option("--out") ?? path.join(source, "dist"));
const zipTo = option("--zip");
const version = option("--version") ?? (zipTo ? JSON.parse(readFileSync(path.join(root, "package.json"), "utf8")).version as string : undefined);
if (version !== undefined && !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) throw new Error(`Bad version: ${version}`);

const web = createRequire(path.join(root, "web", "package.json"));
const { rolldown } = await import(pathToFileURL(web.resolve("rolldown")).href);

if (existsSync(out)) {
  const entries = readdirSync(out);
  if (entries.length > 0) {
    const looksLikeOurBuild = entries.includes("manifest.json") && entries.includes("sw.js") && (() => {
      try {
        const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8")) as { background?: { service_worker?: string } };
        return manifest.background?.service_worker === "sw.js";
      } catch { return false; }
    })();
    if (!looksLikeOurBuild) {
      throw new Error(`Refusing to delete non-empty --out directory that does not look like a Threebot extension build: ${out}`);
    }
  }
}

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
for (const [input, file, format] of [
  [entry, "sw.js", "esm"],
  [path.join(source, "src", "panel.tsx"), "panel.js", "esm"],
  [path.join(source, "src", "overlay.mts"), "overlay.js", "iife"],
] as const) {
  const bundle = await rolldown({
    cwd: root, input, platform: "browser",
    // Its `paths` point at types, which only the type check wants.
    tsconfig: false,
    resolve: { modules: [path.join(root, "web", "node_modules"), "node_modules"] },
    transform: { define: { "process.env.NODE_ENV": '"production"' }, jsx: "react-jsx" },
  });
  await bundle.write({ file: path.join(out, file), format, minify: false });
  await bundle.close();
}
for (const name of ["manifest.json", "panel.html", "panel.css", "icons", "_locales"]) cpSync(path.join(source, name), path.join(out, name), { recursive: true });
if (version) {
  const manifest = JSON.parse(readFileSync(path.join(out, "manifest.json"), "utf8"));
  // Chrome takes numbers only; the full version is what people read and what Threebot is told.
  Object.assign(manifest, { version: version.split("-")[0], version_name: version });
  writeFileSync(path.join(out, "manifest.json"), JSON.stringify(manifest, null, 2) + "\n");
}
console.log(`My Browser extension built in ${path.relative(root, out) || out}.`);

if (zipTo) {
  const { ZipFile } = createRequire(path.join(root, "server", "package.json"))("yazl");
  const zip = new ZipFile();
  // The same build gives the same bytes anywhere: sorted names, one date (local, so no time zone moves it) and mode.
  const options = { mtime: new Date(1980, 0, 1), mode: 0o100644, forceDosTimestamp: true };
  const files = readdirSync(out, { recursive: true, withFileTypes: true }).filter((item) => item.isFile())
    .map((item) => path.relative(out, path.join(item.parentPath, item.name)).split(path.sep).join("/")).sort();
  for (const name of files) zip.addBuffer(readFileSync(path.join(out, name)), name, options);
  zip.end();
  mkdirSync(zipTo, { recursive: true });
  const archive = path.resolve(zipTo, ZIP_NAME);
  await pipeline(zip.outputStream, createWriteStream(archive));
  const sum = createHash("sha256").update(readFileSync(archive)).digest("hex");
  appendFileSync(path.resolve(zipTo, "SHA256SUMS"), `${sum}  ${ZIP_NAME}\n`);
  console.log(`${archive}\n${sum}`);
}
