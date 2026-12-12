import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
const base = fileURLToPath(new URL("../../packages/server/", import.meta.url));
const { build } = createRequire(createRequire(import.meta.url).resolve("vite"))("esbuild");
const sdk =
    process.env.CGER_SDK_PATH ||
    resolve(dirname(createRequire(base + "package.json").resolve("@modelcontextprotocol/sdk/server/index.js")), "../../..");
await build({
    entryPoints: [base + "src/personal/stdio.ts"],
    bundle: true,
    platform: "node",
    target: "node20",
    format: "cjs",
    alias: { "@modelcontextprotocol/sdk": sdk + "/dist/esm" },
    outfile: resolve(process.argv[2]),
    legalComments: "inline",
});
