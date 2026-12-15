import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
const base = fileURLToPath(new URL("../../", import.meta.url));
const req = createRequire(join(base, "packages", "workbench", "package.json"));
const ort = dirname(req.resolve("onnxruntime-web/wasm"));
const { build } = createRequire(createRequire(join(base, "apps", "web", "package.json")).resolve("vite"))("esbuild");
export async function voiceAssets() {
    const url = "https://huggingface.co/audiojs/mrx/resolve/dedc823a0bea2ed085d19e8b7f32589d35169ee8/mrx.int8.onnx";
    const hash = "d876c92d224f5d8cd2207d528b23369da895a6de71fb24132416fcb16f9f8424";
    const dir = join(base, "dist", "voice"),
        path = join(dir, "mrx.int8.onnx");
    mkdirSync(dir, { recursive: true });
    if (!existsSync(path)) {
        const curlExe = process.platform === "win32"
            ? join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "System32", "curl.exe")
            : "curl";
        const bytes = execFileSync(curlExe, ["--proto", "=https", "--proto-redir", "=https", "--retry", "3", "-fsSL", url], {
            maxBuffer: 40_000_000,
            windowsHide: true,
        });
        if (createHash("sha256").update(bytes).digest("hex") !== hash) throw Error("Invalid MRX download");
        writeFileSync(path, bytes);
    }
    const model = readFileSync(path);
    if (createHash("sha256").update(model).digest("hex") !== hash) throw Error("Invalid MRX weights");
    const bundle = await build({
        entryPoints: [join(base, "scripts", "cger", "voice-worker.js")],
        platform: "browser",
        format: "iife",
        define: { "import.meta.url": "self.location.href" },
        alias: {
            "onnxruntime-web/wasm": join(ort, "ort.wasm.bundle.min.mjs"),
            "@audio/neural-separate": req.resolve("@audio/neural-separate"),
        },
        plugins: [
            {
                name: "offline",
                setup(b) {
                    b.onResolve({ filter: /^(node:|onnxruntime-web\/(webgpu|webgl))/ }, (a) => ({ path: a.path, external: true }));
                },
            },
        ],
        bundle: true,
        write: false,
        minify: true,
        target: "es2022",
    });
    const data = { worker: bundle.outputFiles[0].contents, wasm: readFileSync(join(ort, "ort-wasm-simd-threaded.wasm")), model };
    return Object.entries(data)
        .map(
            ([key, bytes]) =>
                '<script type="application/octet-stream" id="voice-' +
                key +
                '">' +
                gzipSync(bytes).toString("base64") +
                "</script>",
        )
        .join("\n");
}
