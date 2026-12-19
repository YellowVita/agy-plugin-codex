import { build } from "esbuild";
import { readFileSync, writeFileSync } from "node:fs";
const root = "plugins/agy";
const output = root + "/dist/server.mjs";
const { outputFiles } = await build({
  entryPoints: [root + "/src/server.ts"],
  outfile: output,
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node18.18",
  banner: { js: 'import {createRequire} from "node:module"; const require=createRequire(import.meta.url);' },
  minify: true,
  write: false,
});
if (process.argv.includes("--check")) {
  if (!readFileSync(output).equals(outputFiles[0].contents))
    throw Error("Outdated bundle. Run npm run build");
} else {
  const { mkdirSync } = await import("node:fs");
  mkdirSync(root + "/dist", { recursive: true });
  writeFileSync(output, outputFiles[0].contents);
}
