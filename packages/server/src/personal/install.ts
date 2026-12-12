import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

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
export function atomic(file: string, value: string) {
    const temp = file + "." + randomUUID() + ".tmp";
    writeFileSync(temp, value, { mode: 0o600, flag: "wx" });
    renameSync(temp, file);
}

export function install(client: string, source: string) {
    const node = process.platform === "darwin" && existsSync("/opt/homebrew/bin/node") ? "/opt/homebrew/bin/node" : process.execPath;
    const appdata = process.platform === "win32" ? process.env.APPDATA || join(home, "AppData/Roaming") : join(home, "Library/Application Support");
    const configs = new Map([
        ["codex", join(home, ".codex/config.toml")],
        ["claude", join(appdata, "Claude/claude_desktop_config.json")],
        ["antigravity", join(home, ".gemini/config/mcp_config.json")],
    ]);
    directory(channel);
    directory(join(channel, "inbox"));
    directory(join(channel, "outbox"));
    const entry = { command: node, args: [source] };
    if (client === "doubao" || client === "deepseek") {
        const title = client === "doubao" ? "豆包桌面版 → 本地电脑 → 新建自定义连接器" : "DeepSeek Harness → 插件 → 连接器 → 添加 MCP 服务器";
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
    mkdirSync(join(file, ".."), { recursive: true, mode: 0o700 });
    const present = existsSync(file);
    if (present && !lstatSync(file).isFile()) throw Error("配置路径异常，未写入");
    const before = present ? readFileSync(file, "utf8") : "";
    const same = "已连接，无需重复安装。";
    const conflict = "已有同名连接或配置格式异常，未覆盖。";
    let next: string;
    if (client === "codex") {
        const block =
            "[mcp_servers.cger_canvas]\ncommand = " +
            JSON.stringify(node) +
            "\nargs = " +
            JSON.stringify(entry.args) +
            "\ntool_timeout_sec = 120\n";
        if (before.includes(block)) return same;
        if (/\bcger_canvas\b/.test(before)) throw Error(conflict);
        next = before + "\n" + block;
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
            throw Error(conflict);
        }
        servers.cger_canvas = entry;
        next = JSON.stringify(obj, null, 2) + "\n";
    }
    if (present) writeFileSync(file + ".cger-" + Date.now() + ".bak", before, { flag: "wx", mode: 0o600 });
    if (existsSync(file) !== present || (present && readFileSync(file, "utf8") !== before)) throw Error("配置正在修改，已停止。");
    atomic(file, next);
    return (present ? "已备份并添加" : "已添加") + " cger_canvas。请完整退出并重启对应客户端。";
}
