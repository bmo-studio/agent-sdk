import { Buffer } from "node:buffer";
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import process from "node:process";
import { fileURLToPath, URL } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("..", import.meta.url));
const TARGET = `${root}src/admin/assets.generated.ts`;

/** The UI as a module of strings, so a Worker that bundles the SDK's source needs no asset step. */
export async function generate() {
  const { outputFiles } = await build({
    absWorkingDir: root,
    entryPoints: [{ in: "admin-ui/main.tsx", out: "app" }, { in: "admin-ui/app.css", out: "app" }],
    outdir: "out",
    entryNames: "[name]",
    // The chat brings React and assistant-ui, so it is a file of its own that loads when someone opens it.
    splitting: true,
    chunkNames: "[name]-[hash]",
    assetNames: "[name]-[hash]",
    loader: { ".woff2": "file" },
    bundle: true,
    minify: true,
    write: false,
    format: "esm",
    target: "es2023",
    charset: "utf8",
    legalComments: "inline",
    jsx: "automatic",
    jsxImportSource: "preact",
    tsconfigRaw: {},
  });
  const text = (name) => outputFiles.find((file) => basename(file.path) === name).text;
  const chunks = Object.fromEntries(outputFiles.filter((file) => /-[A-Z0-9]{8}\.js$/.test(file.path)).map((file) => [basename(file.path), file.text]));
  const fonts = Object.fromEntries(
    outputFiles.filter((file) => file.path.endsWith(".woff2")).map((file) => [basename(file.path), Buffer.from(file.contents).toString("base64")]),
  );
  const assets = { html: readFileSync(`${root}admin-ui/index.html`, "utf8"), js: text("app.js"), css: text("app.css"), chunks, fonts };
  const lines = Object.entries(assets).map(([name, value]) => `export const ${name} = ${JSON.stringify(value)};\n`);
  return `// Generated from admin-ui/ by \`npm run build:admin-ui\`. Do not edit.\n${lines.join("")}`;
}

export const current = () => readFileSync(TARGET, "utf8");

if (process.argv[1] === fileURLToPath(import.meta.url)) writeFileSync(TARGET, await generate());
