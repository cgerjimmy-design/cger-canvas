import { closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import { renameSyncWithWin32Retry } from "../utils/win32.js";

export const home = homedir();
export const channel = join(home, "CGER-Canvas-MCP");
export function directory(path: string) {
    mkdirSync(path, { recursive: true, mode: 0o700 });
    const st = lstatSync(path);
    if (!st.isDirectory() || (process.getuid && (st.uid !== process.getuid() || st.mode & 0o077))) {
        throw Error("请使用当前用户独占的 MCP 文件夹");
    }
    return path;
}
// The command file belongs to a particular live session and is removed
// after its reply. It cannot be resumed by another instance. Keep the atomic
// publish boundary separate from durable configuration and project writes.
export function publishRequest(dir: string, id: string, payload: string) {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw Error("Invalid request id");
    publish(join(dir, "q-" + id + ".json"), payload, false);
}

export function atomic(file: string, value: string) {
    publish(file, value, true);
}

function publish(file: string, value: string, durable: boolean) {
    const temp = file + "." + randomUUID() + ".tmp";
    let fd: number | undefined;
    try {
        fd = openSync(temp, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        writeFileSync(fd, value, "utf8");
        if (durable) fsyncSync(fd);
        closeSync(fd);
        fd = undefined;
        renameSyncWithWin32Retry(temp, file);
    } finally {
        if (fd !== undefined) { try { closeSync(fd); } catch { /* ignore */ } }
        rmSync(temp, { force: true });
    }
}

export function install(client: string, source: string) {
    const node =
        process.execPath;
    const appdata =
        process.platform === "win32"
            ? process.env.APPDATA || join(home, "AppData", "Roaming")
            : join(home, "Library", "Application Support");
    const codexHome = process.env.CODEX_HOME || join(home, ".codex");
    const validWin32Absolute = process.platform !== "win32" || /^(?:[a-zA-Z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/.test(codexHome);
    if (client === "codex" && (!isAbsolute(codexHome) || !validWin32Absolute)) throw Error("CODEX_HOME 必须是绝对路径，未写入配置。");
    const configs = new Map([
        ["codex", join(codexHome, "config.toml")],
        ["claude", join(appdata, "Claude", "claude_desktop_config.json")],
        ["antigravity", join(home, ".gemini", "config", "mcp_config.json")],
        ["minimax", join(home, ".minimax", "mcp.json")],
    ]);
    directory(channel);
    directory(join(channel, "inbox"));
    directory(join(channel, "outbox"));
    const entry =
        client === "minimax"
            ? { type: "stdio", command: node, args: [source], enabled: true, description: "CGER 无限画布" }
            : { command: node, args: [source] };
    if (client === "doubao" || client === "deepseek") {
        const title =
            client === "doubao"
                ? "豆包桌面版 → 插件 · 技能 → 添加 → 新建自定义连接器。保存后在工作任务中选择「本地电脑」。"
                : "DeepSeek Harness → 插件 → 连接器 → 添加 MCP 服务器";
        const file = join(channel, "cger-connection.json");
        atomic(file, JSON.stringify(entry));
        return [
            title,
            "名称  cger_canvas",
            "类型  STDIO",
            "命令  " + node,
            "参数  " + source,
            "请把参数整行作为一项，在官方客户端确认。连接画布文件夹后，也可在画布中逐项复制。",
        ].join("\n");
    }
    const file = configs.get(client);
    if (!file) throw Error("不支持此客户端");
    const parentDir = dirname(file);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    if (client === "minimax" && !lstatSync(parentDir).isDirectory()) throw Error("MiniMax 配置目录异常，未写入。");
    const present = existsSync(file);
    if (present && !lstatSync(file).isFile()) throw Error("配置路径异常，未写入");
    const before = present ? readFileSync(file, "utf8") : "";
    const same = "配置已存在，无需重复安装。";
    const conflict = "已有同名连接或配置格式异常，未覆盖。";
    let next: string;
    if (client === "codex") {
        const block =
            "[mcp_servers.cger_canvas]\ncommand = " +
            JSON.stringify(node) +
            "\nargs = " +
            JSON.stringify(entry.args) +
            "\ntool_timeout_sec = 120\n";
        const normalized = before.replace(/\r\n/g, "\n");
        const sections = normalized.split(/(?=^[ \t]*\[)/m).map((v) => v.trim());
        const presentBlocks = sections.filter((v) => /^\[\s*mcp_servers\s*\.\s*["']?cger_canvas["']?\s*\]/.test(v));
        if (presentBlocks.length === 1 && presentBlocks[0] === block.trim()) return same;
        if (presentBlocks.length || /^(?!\s*#).*\bcger_canvas\b/m.test(before)) throw Error(conflict);
        const newline = before.includes("\r\n") ? "\r\n" : "\n";
        next = before + newline + block.replace(/\n/g, newline);
    } else {
        let obj;
        try {
            obj = JSON.parse(present ? before.replace(/^\uFEFF/, "") : "{}");
        } catch {
            throw Error(conflict);
        }
        if (!obj || typeof obj !== "object" || Array.isArray(obj)) throw Error(conflict);
        if (!Object.hasOwn(obj, "mcpServers")) obj.mcpServers = {};
        const servers = obj.mcpServers;
        if (!servers || typeof servers !== "object" || Array.isArray(servers)) throw Error(conflict);
        if (Object.hasOwn(servers, "cger_canvas")) {
            if (JSON.stringify(servers.cger_canvas) === JSON.stringify(entry)) return same;
            const previous = servers.cger_canvas;
            if (
                client === "minimax" &&
                previous?.type === "stdio" &&
                previous.command === node &&
                JSON.stringify(previous.args) === JSON.stringify(entry.args)
            ) {
                return previous.enabled === false ? "已有该连接，请在 MiniMax Code 的插件 → MCP 服务器中启用 cger_canvas。" : same;
            }
            throw Error(conflict);
        }
        servers.cger_canvas = entry;
        next = JSON.stringify(obj, null, 2) + "\n";
    }
    if (present) writeFileSync(file + ".cger-" + Date.now() + ".bak", before, { flag: "wx", mode: 0o600 });
    if (existsSync(file) !== present || (present && readFileSync(file, "utf8") !== before)) throw Error("配置正在修改，已停止。");
    atomic(file, next);
    if (readFileSync(file, "utf8") !== next) throw Error("配置写入后校验失败，请检查文件权限。");
    return (present ? "已备份并添加" : "已添加") + " cger_canvas。请完整退出并重启对应客户端。";
}
