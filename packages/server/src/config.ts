import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { renameSyncWithWin32Retry } from "./utils/win32.js";

export const DEFAULT_PORT = 17371;
export const CONFIG_DIR = path.join(os.homedir(), ".infinite-canvas");
export const CONFIG_FILE = path.join(CONFIG_DIR, "canvas-mcp.json");
export const VERSION = readPackageVersion();
export const AGENT_PROMPT = fs.readFileSync(new URL("../agent-instructions.md", import.meta.url), "utf8");

export type ServerConfig = { url: string; mcp?: { command: string; args: string[] } };

/** 读取本地服务配置，损坏时自动回退 .bak 备份，不存在时生成默认配置。 */
export function loadConfig(create = false): ServerConfig {
    for (const candidate of [CONFIG_FILE, `${CONFIG_FILE}.bak`]) {
        try {
            const parsed = JSON.parse(fs.readFileSync(candidate, "utf8")) as ServerConfig;
            if (typeof parsed?.url === "string" && parsed.url) {
                const result: ServerConfig = { url: parsed.url, ...(parsed.mcp ? { mcp: parsed.mcp } : {}) };
                if (candidate.endsWith(".bak")) {
                    try { writeConfigFile(CONFIG_DIR, CONFIG_FILE, result); } catch { /* 忽略只读环境回写失败 */ }
                }
                return result;
            }
        } catch {
            // 尝试下一个候选文件或使用默认配置
        }
    }
    const config = { url: `http://127.0.0.1:${Number(process.env.PORT) || DEFAULT_PORT}` };
    if (create) saveConfig(config);
    return config;
}

/** 将本地服务配置写入用户配置目录。 */
export function saveConfig(config: ServerConfig) {
    writeConfigFile(CONFIG_DIR, CONFIG_FILE, config);
}

function writeAtomicSync(target: string, content: string) {
    const temp = `${target}.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`;
    let fd: number | undefined;
    try {
        fd = fs.openSync(temp, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
        fs.writeFileSync(fd, content, "utf8");
        fs.fsyncSync(fd);
        fs.closeSync(fd);
        fd = undefined;
        try { fs.chmodSync(temp, 0o600); } catch { /* Windows 等平台忽略 chmod 差异 */ }
        renameSyncWithWin32Retry(temp, target);
        try { fs.chmodSync(target, 0o600); } catch { /* Windows 等平台忽略 chmod 差异 */ }
    } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
        try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    }
}

/** 原子写入配置（同目录临时文件 + fsync + rename + .bak 备份）并强制目录 0700、文件 0600。 */
export function writeConfigFile(dir: string, file: string, config: ServerConfig) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(dir, 0o700); } catch { /* Windows 等平台忽略 chmod 差异 */ }
    try {
        const existing = fs.readFileSync(file, "utf8");
        if (existing.trim()) {
            JSON.parse(existing);
            writeAtomicSync(`${file}.bak`, existing);
        }
    } catch {
        // 原文件不存在或已损坏时不覆盖有效 .bak
    }
    writeAtomicSync(file, JSON.stringify(config, null, 2));
}

/** 从当前包信息中读取 本地服务版本号。 */
function readPackageVersion() {
    try {
        const pkg = JSON.parse(fs.readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { version?: string };
        return pkg.version || "0.0.0";
    } catch {
        return "0.0.0";
    }
}
