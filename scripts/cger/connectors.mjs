import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { installer, clients } from "../../packages/workbench/src/components/agent/connector.mjs";

const helper = readFileSync("dist/cger-canvas-mcp.cjs","utf8");
mkdirSync("dist/release", { recursive: true });
for (const client of clients) {
    for (const windows of [true, false]) {
        const name = "dist/release/CGER-" + client + (windows ? ".cmd" : ".command");
        writeFileSync(name, installer(client, windows, helper), {mode: windows ? 0o644 : 0o755});
    }
}
