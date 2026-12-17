"use strict";
// One invocation per user action. Started by the local desktop host.
// No shell, listening port, caller-supplied executable, config file or API credential.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawn, execFileSync } = require("node:child_process");
const { createInterface } = require("node:readline");
const home = os.homedir();
const root = fs.mkdtempSync(path.join(os.tmpdir(), "cger-work-"));
const env = Object.fromEntries(
    ["USER", "HOME", "TMPDIR", "LANG", "LC_ALL"].filter((k) => process.env[k]).map((k) => [k, process.env[k]]),
);
const windows = process.platform === "win32";
if (windows) {
    for (const key of ["USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP", "SystemRoot", "COMSPEC", "ProgramFiles", "USERNAME"]) {
        if (process.env[key]) env[key] = process.env[key];
    }
    env.SystemRoot = env.SystemRoot || process.env.WINDIR || "C:\\Windows";
    env.LOCALAPPDATA = env.LOCALAPPDATA || path.join(home, "AppData", "Local");
    env.APPDATA = env.APPDATA || path.join(home, "AppData", "Roaming");
    env.ProgramFiles = env.ProgramFiles || "C:\\Program Files";
}
env.PATH = windows ? [path.dirname(process.execPath), path.join(env.SystemRoot, "System32"), env.SystemRoot].join(";")
    : [path.dirname(process.execPath), home + "/.local/bin", "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":");
const TRANSIENT_FS_LOCK_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const sleepBuffer = new Int32Array(new SharedArrayBuffer(4));
function renameSyncWithRetry(from, to, attempts = 6) {
    let delayMs = 15;
    for (let i = 0; ; i++) {
        try {
            fs.renameSync(from, to);
            return;
        } catch (err) {
            if (!err || !TRANSIENT_FS_LOCK_CODES.has(err.code) || i + 1 >= attempts) throw err;
            try { Atomics.wait(sleepBuffer, 0, 0, delayMs); } catch {}
            delayMs = Math.min(160, delayMs * 2);
        }
    }
}
const tasks = new Set();
function stop(p) {
    if (p && p.exitCode === null && !p.signalCode) {
        try {
            if (windows && p.pid) {
                execFileSync(path.join(env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe"), ["/PID", String(p.pid), "/T", "/F"], {
                    windowsHide: true,
                    stdio: "ignore",
                });
            } else if (windows) {
                p.kill();
            } else {
                process.kill(-p.pid, "SIGTERM");
            }
        } catch {
            try { p.kill(); } catch {}
        }
    }
}
function finish() {
    for (const p of tasks) stop(p);
    fs.rmSync(root, { force: true, recursive: true });
}
process.on("exit", finish);
process.on("SIGTERM", () => process.exit(130));
process.on("SIGINT", () => process.exit(130));
function child(file, args, diagnose = false) {
    if (file.endsWith(".js")) {
        args = [file, ...args];
        file = process.execPath;
    }
    const p = spawn(file, args, {
        windowsHide: true,
        env,
        cwd: root,
        stdio: ["pipe", "pipe", diagnose ? "pipe" : "ignore"],
        detached: !windows,
        shell: false,
    });
    tasks.add(p);
    p.on("exit", () => tasks.delete(p));
    p.stdin.on("error", () => {});
    return p;
}
class Problem extends Error {}
function refuse(message) {
    throw new Problem(message);
}
function find(locations) {
    return locations.find((file) => {
        try {
            fs.accessSync(file, file.endsWith(".js") ? fs.constants.R_OK : fs.constants.X_OK);
            return fs.statSync(file).isFile();
        } catch {
            return false;
        }
    });
}
function windowsClient(name) {
    const local = env.LOCALAPPDATA;
    const known = [
        path.join(home, ".local", "bin", "agy.exe"),
        path.join(local, "Programs", "Antigravity", "resources", "app", "bin", "agy.exe"),
        path.join(env.ProgramFiles, "Antigravity", "resources", "app", "bin", "agy.exe"),
    ];
    const dirs = (process.env.PATH || "").split(";").filter((dir) => /^[a-zA-Z]:[\\/]/.test(dir));
    return find([...known, ...dirs.map((dir) => path.join(dir, name + ".exe"))]);
}
let codex = windows ? undefined : find(
    [
        "/Applications/ChatGPT.app",
        "/Applications/Codex.app",
        home + "/Applications/ChatGPT.app",
        home + "/Applications/Codex.app",
    ].map((p) => p + "/Contents/Resources/codex-cli/bin/codex"),
);
// Classify locally. Never return raw output, account details or proxy URLs to the web view.
function connectionError(code, diagnostics) {
    if (/专用代理|代理组|安全路由|不回退直连|proxy group/i.test(diagnostics))
        return "专用代理不可用。请在代理客户端恢复专用线路或切回之前可用的配置。画布没有改走直连。";
    if (
        /unauthenticated|authentication required|mcode login|not (?:logged|signed) in|sign[ -]?in required|log[ -]?in required|invalid_grant|expired token|401\b|未登录|请.{0,3}登录/i.test(
            diagnostics,
        )
    )
        return "登录已失效。请在官方客户端完成登录，使用同一账号授权官方命令行。";
    if (/network|proxy|connection|timed? ?out|econn|enotfound|unreachable|dns|tls|网络|连接超时/i.test(diagnostics))
        return "网络连接失败。请检查网络或换一条可用的代理线路。";
    if (/quota|rate.limit|resource.exhausted|429\b|额度不足/i.test(diagnostics))
        return "官方订阅额度不足或请求过于频繁。请查看官方客户端的额度和恢复时间。";
    return code === 75
        ? "本机启动检查暂未通过。请检查代理客户端是否运行。"
        : "官方客户端未返回可用模型。请检查登录或更新官方命令行。";
}
function runProgram(bin, args, input, diagnose = false) {
    return new Promise((resolve, reject) => {
        const p = child(bin, args, diagnose);
        let diagnostics = "";
        p.stderr?.setEncoding("utf8");
        p.stderr?.on("data", (part) => {
            diagnostics += part;
        });
        let output = "";
        p.on("error", reject);
        p.stdout.setEncoding("utf8");
        p.stdout.on("data", (part) => (output += part));
        p.stdin.end(input);
        p.once("close", (code) =>
            code === 0 && (!diagnose || output.trim())
                ? resolve(output)
                : diagnose
                  ? reject(new Problem(connectionError(code, diagnostics + "\n" + output)))
                  : reject(new Problem("客户端未完成任务，请在官方客户端核对模型权限与额度。未改用其他线路。")),
        );
    });
}
const levels = ["none", "minimal", "low", "medium", "high", "xhigh", "max"];
function validEffort(id) {
    return typeof id === "string" && /^[a-z][a-z0-9_-]*$/.test(id);
}
async function codexCatalog() {
    if (!codex) refuse(windows ? "未找到可用的 Codex CLI。请先打开官方桌面版，或检测并安装命令行。" : "未找到官方桌面版自带的 Codex。");
    const p = child(codex, ["app-server"], true);
    let diagnostics = "";
    p.stderr.setEncoding("utf8").on("data", part => { diagnostics += part; });
    let seq = 0;
    const requests = new Map();
    const send = (message) => p.stdin.write(JSON.stringify(message) + "\n");
    const rpc = (method, params = {}) =>
        new Promise((resolve, reject) => {
            if (p.exitCode !== null || p.signalCode) return reject(Error("closed"));
            const id = ++seq;
            requests.set(id, { resolve, reject });
            send({ id, method, params });
        });
    const fail = () => {
        for (const r of requests.values()) r.reject(Error("closed"));
        requests.clear();
    };
    // Bound the catalog handshake only. Generation runs in a separate process.
    const deadline = setTimeout(() => {
        diagnostics += " connection timeout";
        fail();
        stop(p);
    }, 40000);
    p.on("error", fail);
    p.on("close", fail);
    const lines = createInterface({ input: p.stdout, crlfDelay: Infinity });
    lines.on("line", (line) => {
        let msg;
        try {
            msg = JSON.parse(line);
        } catch {
            return;
        }
        if (msg.method) return;
        const r = requests.get(msg.id);
        if (!r) return;
        requests.delete(msg.id);
        if (msg.error) r.reject(Error("rpc"));
        else r.resolve(msg.result);
    });

    try {
        await rpc("initialize", { clientInfo: { name: "cger_canvas", title: "CGER Canvas", version: "1.4.8" } });
        send({ method: "initialized", params: {} });
        const { account } = await rpc("account/read", { refreshToken: false });
        if (!account) refuse("未登录 Codex。请在官方桌面版用 ChatGPT 登录。" + (windows ? "使用 WSL 时还需在 Windows 端登录。" : ""));
        if (account.type !== "chatgpt") refuse("请用 ChatGPT 账号登录 Codex。API Key 登录不能作为订阅使用。");
        const list = new Map(),
            seen = new Set();
        let cursor;
        do {
            const page = await rpc("model/list", { cursor, includeHidden: false });
            for (const m of page.data)
                if (!m.hidden && /^[\w.:-]+$/.test(m.model)) {
                    list.set(m.model, {
                        id: m.model,
                        label: m.displayName || m.model,
                        primary: !!m.isDefault,
                        efforts: [
                            ...new Set((m.supportedReasoningEfforts || []).map((x) => x.reasoningEffort).filter(validEffort)),
                        ],
                        defaultEffort: validEffort(m.defaultReasoningEffort) ? m.defaultReasoningEffort : undefined,
                        vision: m.inputModalities?.includes("image") || false,
                    });
                }
            cursor = page.nextCursor;
            if (cursor && seen.has(cursor)) refuse("模型目录不完整，请刷新。");
            seen.add(cursor);
        } while (cursor);
        const r = await rpc("account/rateLimits/read").catch(() => null);
        const limits = r?.rateLimitsByLimitId?.codex || r?.rateLimits;
        const quotaWindows = [limits?.primary, limits?.secondary]
            .filter((x) => Number.isFinite(x?.usedPercent))
            .map((x) => ({
                minutes: x.windowDurationMins,
                remaining: Math.max(0, 100 - x.usedPercent),
                reset: x.resetsAt,
            }));
        const blocked =
            !r || !quotaWindows.length
                ? "暂时无法核实订阅额度。"
                : r.ordinaryUsageAllowed === false || quotaWindows.some((x) => x.remaining <= 0)
                  ? "订阅额度不足，已停止。"
                  : "";
        return { models: [...list.values()], plan: account.planType || "ChatGPT", windows: quotaWindows, blocked };
    } catch (e) {
        if (e instanceof Problem) throw e;
        refuse(connectionError(p.exitCode, diagnostics));
    } finally {
        clearTimeout(deadline);
        lines.close();
        p.stdin.end();
        stop(p);
    }
}
async function codexRun(req, model) {
    const out = path.join(root, "reply.txt");
    const args = [
        "exec",
        "--json",
        ...(req.cwd ? ["--cd", req.cwd] : []),
        "--ephemeral",
        "--ignore-user-config",
        "--skip-git-repo-check",
        "--sandbox",
        "read-only",
        "-c",
        'web_search="disabled"',
        "-c",
        "project_doc_max_bytes=0",
        "-c",
        'model_provider="openai"',
        ...(req.effort ? ["-c", "model_reasoning_effort=" + JSON.stringify(req.effort)] : []),
        ...[
            "shell_tool",
            "unified_exec",
            "multi_agent",
            "hooks",
            ...(req.kind === "image" ? [] : ["image_generation"]),
            "apps",
            "plugins",
            "memories",
        ].flatMap((s) => ["--disable", s]),
        "--model",
        model.id,
        "--output-last-message",
        out,
    ];
    for (const [i, data] of (req.images || []).entries()) {
        if (!model.vision) refuse("所选模型不支持图片输入。");
        const match = /^data:image\/(png|jpeg|webp);base64,([a-zA-Z0-9+/]+={0,2})$/.exec(data);
        if (!match) refuse("请使用 PNG、JPEG 或 WebP 参考图。");
        const file = path.join(root, i + "." + match[1]);
        fs.writeFileSync(file, Buffer.from(match[2], "base64"), { mode: 0o600 });
        args.push("--image", file);
    }
    const image = req.kind === "image";
    if (image) args.push("--enable", "image_generation");
    const prefix = image
        ? "请仅使用内置 image_generation 工具生成一张图片。不要使用任何其他工具、命令或付费 API。图片要求如下。\n"
        : "";
    const events = await runProgram(codex, [...args, "-"], prefix + req.text);
    if (image) {
        // Only the host's new thread may supply an artifact. Never trust paths written in a model reply.
        const start = events
            .split("\n")
            .flatMap((line) => {
                try {
                    return [JSON.parse(line)];
                } catch {
                    return [];
                }
            })
            .find((x) => x.type === "thread.started");
        if (/^[a-f0-9-]{36}$/i.test(start?.thread_id || "")) {
            const dir = path.join(env.CODEX_HOME || path.join(home, ".codex"), "generated_images", start.thread_id);
            const realDir = fs.existsSync(dir) ? (fs.realpathSync.native || fs.realpathSync)(dir) : "";
            if (realDir && path.relative(realDir, dir) === "") {
                for (const name of fs.readdirSync(dir)) {
                    const file = path.join(dir, name);
                    if (!name.toLowerCase().endsWith(".png") || !fs.lstatSync(file).isFile()) continue;
                    const data = fs.readFileSync(file);
                    if (data.subarray(0, 8).toString("hex") === "89504e470d0a1a0a")
                        return { image: data.toString("base64"), model: model.id };
                }
            }
        }
        refuse("未收到此任务的图片，请在 Codex 核对生图权限与原任务。未调用 CGER 或自动重试。");
    }
    return fs.readFileSync(out, "utf8").trim();
}
// Use the configured launcher. Never bypass its dedicated proxy or fall back to a raw binary.
const agy = windows ? windowsClient("agy") : find([home + "/.local/bin/agy", "/opt/homebrew/bin/agy", "/usr/local/bin/agy"]);
async function agyCatalog() {
    if (!agy) refuse("未安装官方 Antigravity CLI。可以在桌面端接单。");
    const settings = path.join(home, ".gemini", "antigravity-cli", "settings.json");
    if (fs.existsSync(settings)) {
        const config = JSON.parse(fs.readFileSync(settings, "utf8"));
        if (config.modelProvider && config.modelProvider !== "antigravity") refuse("当前 CLI 使用自配服务，不能作为官方订阅执行。");
    }
    const raw = await runProgram(agy, ["models"], "", true);
    const items = new Map();
    for (const row of raw.replace(/\x1B\[[0-9;]*m/g, "").split(/\r?\n/)) {
        const match = /^([a-z][\w.:-]*-[\w.:-]+)(?:\t+| {2,})([^\t]+)$/i.exec(row.trim());
        if (match) items.set(match[1], { id: match[1], label: match[2].trim() });
        else if (/^(?:gemini|claude|gpt|antigravity)-[\w.:-]+$/i.test(row.trim()))
            items.set(row.trim(), { id: row.trim(), label: row.trim() });
    }
    if (!items.size) refuse(connectionError(0, raw));
    // Preserve the official IDs for dispatch. Do not collapse other suffixes such as Orchestrator (Neon).
    const grouped = new Map();
    for (const item of items.values()) {
        const suffix = item.id.slice(item.id.lastIndexOf("-") + 1).toLowerCase();
        const tag = /\s*\(([a-z]+)\)$/i.exec(item.label);
        const base = item.id.slice(0, item.id.lastIndexOf("-"));
        if (!levels.includes(suffix) || (item.label !== item.id && tag?.[1].toLowerCase() !== suffix) || items.has(base)) {
            grouped.set(item.id, item);
            continue;
        }
        const group = grouped.get(base) || {
            id: base,
            label: tag ? item.label.slice(0, tag.index).trim() : base,
            defaultEffort: suffix,
            efforts: [],
            variants: new Map(),
        };
        group.variants.set(suffix, item.id);
        group.efforts = levels.filter((level) => group.variants.has(level));
        grouped.set(base, group);
    }
    return { models: [...grouped.values()], plan: "Antigravity", windows: [], blocked: "" };
}
async function agyRun(req, model) {
    const output = await runProgram(
        agy,
        [
            "--input-format",
            "stream-json",
            "--output-format",
            "stream-json",
            "--model",
            model.variants ? model.variants.get(req.effort) : model.id,
            "--mode",
            "plan",
            "--disable-slash-commands",
            "--settings",
            '{"useG1Credits":false}',
        ],
        JSON.stringify({ event: "user", message: { content: req.text } }) + "\n",
    );
    for (const line of output.split("\n")) {
        if (!line.startsWith("{")) continue;
        const e = JSON.parse(line);
        if (e.event === "result" && e.result?.status === "SUCCESS" && e.result.response) return e.result.response.trim();
    }
    refuse("Antigravity 未完成请求，请在客户端检查额度或登录状态。");
}
const bundled = path.join(__dirname, "runtime", process.platform + "-" + process.arch, "node_modules", "@minimax-ai", "code", "cli.js");
const mcode = find([bundled, process.env.CGER_MCODE_BIN, ...(windows
    ? [path.join(env.APPDATA, "npm", "node_modules", "@minimax-ai", "code", "cli.js")]
    : [home + "/.local/bin/mcode", "/opt/homebrew/bin/mcode", "/usr/local/bin/mcode"])].filter(Boolean));

async function checkTokenPlan() {
    if (!mcode) refuse("未找到官方 mcode。请安装 MiniMax Code 命令行并登录同一账号。");
    env.MCODE_DISABLE_TELEMETRY = "1";
    const data = JSON.parse(await runProgram(mcode, ["provider", "list", "--json"], "", true));
    const token = data.providers?.some((p) => p.providerId === "minimax_oauth" && p.kind === "minimax-oauth" && p.enabled && p.active);
    if (data.minimaxModelSource !== "token_plan" || !token)
        refuse("请在 MiniMax Code 登录并选择 Token Plan。画布不会改用 API Key。");
}

async function miniCatalog() {
    await checkTokenPlan();
    // ACP exposes the official model list. Do not run prompts or attach the project to this session.
    const proc = child(mcode, ["acp"]);
    const lines = createInterface({ input: proc.stdout });
    const call = (id, method, params) => proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    proc.once("error", () => lines.close());
    try {
        call(1, "initialize", { protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "cger_canvas", version: "1.4.8" } });
        for await (const line of lines) {
            if (!line.startsWith("{")) continue;
            const res = JSON.parse(line);
            if (res.error) refuse(connectionError(1, JSON.stringify(res.error)));
            if (res.id === 1) call(2, "session/new", { cwd: root, mcpServers: [] });
            if (res.id !== 2) continue;
            const { models, configOptions } = res.result;
            const current = models?.currentModelId;
            const effort = configOptions?.find((o) => o.id === "thinkingEffort");
            const groups = new Map();
            for (const { modelId } of models?.availableModels || []) {
                const match = /^minimax\/([A-Za-z0-9._-]+)(?:#(none-thinking|thinking))?$/.exec(modelId);
                if (!match) continue;
                const [, id, variant] = match;
                const m = groups.get(id) || { id, label: id };
                if (modelId === current) m.primary = true;
                if (variant) {
                    m.variants ??= new Map();
                    const key = variant === "thinking" ? "thinking" : "none";
                    m.variants.set(key, modelId);
                    m.efforts = [...m.variants.keys()];
                    if (!m.defaultEffort || modelId === current) m.defaultEffort = key;
                } else if (m.primary && effort) {
                    m.efforts = effort.options.map((o) => o.value).filter(validEffort);
                    m.defaultEffort = effort.currentValue;
                }
                groups.set(id, m);
            }
            if (!groups.size) break;
            return { models: [...groups.values()], plan: "MiniMax Token Plan", windows: [] };
        }
        refuse("请登录 MiniMax Code，核对 Token Plan 后重新检测。");
    } finally {
        lines.close();
        proc.stdin.end();
        stop(proc);
    }
}

async function miniRun(req, model) {
    const file = path.join(root, "answer");
    const id = model.variants ? model.variants.get(req.effort) : "minimax/" + model.id;
    const effort = !model.variants && req.effort && req.effort !== "default" ? ["--effort", req.effort] : [];
    const args = ["exec", "--model", id, ...effort, "--input", "-", "--mode", "lightweight", "--advisor", "off",
        "--output-last-message", file, "--output-format", "json"];
    await runProgram(mcode, args, req.text, true);
    if (!fs.existsSync(file)) refuse("MiniMax 未返回正文，请检查登录和 Token Plan 额度。");
    return fs.readFileSync(file, "utf8").trim();
}

const doubaoRoot = path.join(home, "CGER-Canvas-MCP");
const mailbox = path.join(doubaoRoot, "doubao");
function privateFile(file, folder = false) {
    if (!fs.existsSync(file)) return false;
    const stat = fs.lstatSync(file);
    if ((folder ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) || (!windows && (stat.uid !== process.getuid() || stat.mode & 0o077)))
        refuse("请重新连接当前用户的豆包画布连接器。");
    return true;
}
function connected() {
    if (!privateFile(doubaoRoot, true) || !privateFile(mailbox, true)) return;
    const file = path.join(mailbox, "client.json");
    if (!privateFile(file)) return;
    const identity = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!Number.isSafeInteger(identity.pid) || identity.pid <= 0 || !identity.instance) return;
    try { process.kill(identity.pid, 0); } catch { return; }
    return identity.instance;
}
function doubaoCatalog() {
    const instance = connected();
    if (!instance) refuse("请在豆包电脑版的「插件 · 技能」连接或重连 cger_canvas，再用本地电脑新对话接单。");
    const ready = path.join(mailbox, "waiting.json");
    if (!privateFile(ready) || JSON.parse(fs.readFileSync(ready, "utf8")).instance !== instance)
        refuse("豆包已连接，请在专用新对话开启接单。若已发送任务，请等本次回复。");
    return { models: [{ id: "doubao", label: "豆包当前对话" }], plan: "豆包账号", windows: [], instance };
}
async function doubaoRun(req, model, catalog) {
    const { instance } = catalog;
    const id = require("node:crypto").randomUUID();
    const [temp, ask, taken, answer] = ["tmp-", "ask-", "taken-", "answer-"].map((prefix) => path.join(mailbox, prefix + id));
    const clean = () => {
        for (const file of [temp, ask, taken, answer]) fs.rmSync(file, { force: true });
    };
    process.once("exit", clean);
    try {
        const expires = Date.now() + 40000; // existing MCP acknowledgement window; no generation deadline
        fs.writeFileSync(temp, JSON.stringify({ id, instance, pid: process.pid, expires, text: req.text }), { mode: 0o600, flag: "wx" });
        renameSyncWithRetry(temp, ask);
        while (!privateFile(answer)) {
            if (connected() !== instance) refuse("豆包连接已断开，请在豆包核对该任务。未自动重发。");
            if (Date.now() >= expires && privateFile(ask)) refuse("豆包未接单，请在专用对话重新启动接单。未自动重发。");
            await new Promise((resolve) => setTimeout(resolve, 150));
        }
        const result = JSON.parse(fs.readFileSync(answer, "utf8"));
        if (result.id !== id || result.instance !== instance || typeof result.text !== "string") refuse("豆包回复与本次任务不符。");
        return result.text.trim();
    } finally {
        process.off("exit", clean);
        clean();
    }
}

const providers = {
    minimax: { list: miniCatalog, run: miniRun },
    doubao: { list: doubaoCatalog, run: doubaoRun },
    antigravity: { list: agyCatalog, run: agyRun }, codex: { list: codexCatalog, run: codexRun } };
async function main(req) {
    if (!Object.hasOwn(providers, req.provider)) refuse("请选择官方客户端。");
    if (windows && req.provider === "codex") {
        if (process.env.CODEX_HOME) env.CODEX_HOME = process.env.CODEX_HOME;
        codex = await require("./codex.cjs").cli(env);
        if (req.op === "probe") return {found:!!codex};
    }
    const provider = providers[req.provider],
        catalog = await provider.list();
    if (req.op === "catalog") return { ...catalog, instance: undefined, models: catalog.models.map(({ variants, ...info }) => info) };
    if (req.op !== "run" || typeof req.text !== "string" || !req.text.trim()) refuse("请输入任务。");
    const model = catalog.models.find((m) => m.id === req.model);
    if (!model) refuse("该账号的可用模型已变更，请刷新列表。");
    if (catalog.blocked) refuse(catalog.blocked);
    if (["minimax", "doubao"].includes(req.provider) && (req.images?.length || (req.kind && req.kind !== "text")))
        refuse("该客户端目前仅接收文字。");
    if (req.kind === "image" && req.provider !== "codex") refuse("请在官方桌面端生成图片。");
    if (req.effort !== undefined && !model.efforts?.includes(req.effort)) refuse("该模型不支持所选思考强度，请刷新目录。");
    if (!req.effort && model.efforts?.includes(model.defaultEffort)) req.effort = model.defaultEffort;
    if (model.variants && !model.variants.has(req.effort)) refuse("请选择可用的思考强度。");
    const text = await provider.run(req, model, catalog);
    if (req.kind === "image") return text;
    if (!text) refuse("客户端没有返回正文。请在客户端核对原任务，未自动重试。");
    return { text, model: model.id };
}
async function receive() {
    let raw = "";
    process.stdin.setEncoding("utf8");
    if (windows) {
        return new Promise((resolve, reject) => {
            const input = createInterface({ input: process.stdin });
            let started = false;
            input.on("line", (line) => {
                if (started) process.exit(130);
                started = true;
                try { main(JSON.parse(line)).then(resolve, reject).finally(() => { input.close();process.stdin.destroy(); }); }
                catch (e) { reject(e); }
            });
            input.once("close", () => { if (!started) reject(Error("empty")); });
        });
    }
    for await (const str of process.stdin) raw += str;
    return main(JSON.parse(raw));
}
receive()
    .then((result) => process.stdout.write(JSON.stringify(result)))
    .catch((e) =>
        process.stdout.write(
            JSON.stringify({ error: e instanceof Problem ? e.message : "无法连接官方客户端，请检查登录和网络。未转用 CGER。" }),
        ),
    );
