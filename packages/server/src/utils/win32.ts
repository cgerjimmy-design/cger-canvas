import { existsSync, renameSync } from "node:fs";
import { rename } from "node:fs/promises";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

/** Windows NTFS 在杀毒扫描（Defender）、资源管理器索引或媒体句柄刚释放时，rename 常瞬态抛出以下错误码。 */
export const WIN32_TRANSIENT_RENAME_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const RENAME_RETRY_DELAYS_MS = [15, 30, 60, 100, 140, 160];

function isTransientRenameError(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return typeof code === "string" && WIN32_TRANSIENT_RENAME_CODES.has(code);
}

/**
 * 兼容 Windows NTFS 瞬态文件锁的异步原子 rename（默认最多重试 6 次：15ms → 160ms）。
 * 非锁类错误（如 ENOENT / ENOSPC / EXDEV）立即原样抛出。
 */
export async function renameWithWin32Retry(
    from: string,
    to: string,
    options?: {
        renameFn?: (source: string, target: string) => Promise<void>;
        delaysMs?: readonly number[];
    },
): Promise<void> {
    const runRename = options?.renameFn ?? rename;
    const delays = options?.delaysMs ?? RENAME_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
        try {
            await runRename(from, to);
            return;
        } catch (error) {
            if (!isTransientRenameError(error) || attempt >= delays.length) throw error;
            await delay(delays[attempt]);
        }
    }
}

const syncSleepBuffer = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms: number) {
    if (ms <= 0) return;
    try {
        Atomics.wait(syncSleepBuffer, 0, 0, ms);
    } catch {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) { /* 主线程不允许 Atomics.wait 时的微秒级回退 */ }
    }
}

/** 兼容 Windows NTFS 瞬态文件锁的同步原子 rename。 */
export function renameSyncWithWin32Retry(
    from: string,
    to: string,
    options?: {
        renameSyncFn?: (source: string, target: string) => void;
        delaysMs?: readonly number[];
    },
): void {
    const runRenameSync = options?.renameSyncFn ?? renameSync;
    const delays = options?.delaysMs ?? RENAME_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt++) {
        try {
            runRenameSync(from, to);
            return;
        } catch (error) {
            if (!isTransientRenameError(error) || attempt >= delays.length) throw error;
            sleepSync(delays[attempt]);
        }
    }
}

/** 统一 Windows 盘符为大写（c:\ -> C:\）及 UNC 主机/共享名为小写，消除大小写不一致误判。 */
export function normalizeWin32DriveCase(input: string): string {
    if (/^[a-z]:/i.test(input)) {
        return input[0].toUpperCase() + input.slice(1);
    }
    const unc = /^(\\\\[^\\]+\\[^\\]+)(.*)$/.exec(input);
    if (unc) {
        return unc[1].toLowerCase() + unc[2];
    }
    return input;
}

/**
 * 严格跨平台子路径边界校验（支持显式指定 win32 模式进行跨平台模拟单测）：
 * - 拦截跨盘符（C:\ws vs D:\evil -> path.win32.relative 返回绝对路径 'D:\evil'）
 * - 兼容盘符大小写差异（c:\ws vs C:\ws\projects\p1.json -> 合法放行）
 * - 拦截 .. 越界、前缀同名兄弟目录（C:\ws vs C:\ws-evil）与根目录自身
 */
export function isPathInsideRoot(root: string, target: string, options?: { win32?: boolean }): boolean {
    if (!root || !target || root.includes("\0") || target.includes("\0")) return false;
    const win32 = options?.win32 ?? (process.platform === "win32");
    const p = win32 ? path.win32 : path.posix;
    const resolvedRoot = win32 ? normalizeWin32DriveCase(p.resolve(root)) : p.resolve(root);
    const resolvedTarget = win32 ? normalizeWin32DriveCase(p.resolve(target)) : p.resolve(target);

    if (win32) {
        const rootParsed = p.parse(resolvedRoot);
        const targetParsed = p.parse(resolvedTarget);
        if (!rootParsed.root || rootParsed.root.toLowerCase() !== targetParsed.root.toLowerCase()) {
            return false;
        }
    }

    const rel = p.relative(resolvedRoot, resolvedTarget);
    if (!rel || rel === "." || rel === "..") return false;
    if (rel.startsWith(`..${p.sep}`) || rel.startsWith("../") || rel.startsWith("..\\")) return false;
    if (p.isAbsolute(rel) || (win32 && /^[a-zA-Z]:/.test(rel))) return false;
    return true;
}

/**
 * 检测 Windows Win32 保留设备名（含带任意扩展名如 CON.txt、NUL.json、COM1.mp4、LPT9.a.b 及上标数字 COM¹）。
 */
export function isWindowsReservedDeviceName(filename: string): boolean {
    const trimmed = filename.trim();
    if (!trimmed) return false;
    const base = trimmed.split(/[/\\]/).pop() ?? "";
    const stem = base.split(".")[0]?.trim() ?? "";
    return /^(?:con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/i.test(stem);
}

/**
 * 检测跨平台（含 Windows NTFS/Win32）不安全或非法单层文件名：
 * - 控制字符、路径分隔符、Windows 非法字符 <>:"/\|?*
 * - Windows 尾部空格或尾部句号（如 "foo."、"bar "，Win32 API 会静默截断引发文件错位）
 * - Windows 保留设备名（含带扩展名 CON.txt / NUL.json / COM1.mp4）
 */
export function isUnsafeCrossPlatformFilename(name: string): boolean {
    if (!name || name.length > 200) return true;
    if (name === "." || name === "..") return true;
    if (/[\x00-\x1f\x7f<>:"/\\|?*]/.test(name)) return true;
    if (/[. ]$/.test(name)) return true;
    if (isWindowsReservedDeviceName(name)) return true;
    return false;
}

/** 将任意外部文件名清洗为 Windows / macOS / Linux 全平台安全文件名（统一 NFC 编码）。 */
export function sanitizeCrossPlatformFilename(name: string, fallback = "file"): string {
    let cleaned = name
        .normalize("NFC")
        .replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_")
        .replace(/[. ]+$/g, "")
        .trim();
    if (!cleaned || cleaned === "." || cleaned === "..") cleaned = fallback;
    if (isWindowsReservedDeviceName(cleaned)) cleaned = `_${cleaned}`;
    if (cleaned.length > 120) {
        const ext = path.extname(cleaned).slice(0, 16);
        const stem = cleaned.slice(0, 120 - ext.length).replace(/[. ]+$/g, "");
        cleaned = `${stem || fallback}${ext}`;
    }
    return cleaned;
}

/**
 * 在 Windows 下按 PATH + PATHEXT 解析可执行文件的真实完整路径（兼容 .exe / .cmd / .bat）。
 */
export function resolveExecutableForPlatform(
    command: string,
    options?: {
        platform?: NodeJS.Platform;
        env?: NodeJS.ProcessEnv;
        existsSyncFn?: (candidate: string) => boolean;
    },
): string {
    const platform = options?.platform ?? process.platform;
    if (platform !== "win32" || !command) return command;
    const env = options?.env ?? process.env;
    const checkExists = options?.existsSyncFn ?? existsSync;
    const p = path.win32;

    const pathextRaw = env.PATHEXT || ".COM;.EXE;.BAT;.CMD";
    const extensions = pathextRaw
        .split(";")
        .map((ext) => ext.trim())
        .filter((ext) => ext.startsWith("."));
    const hasKnownExt = extensions.some((ext) => command.toLowerCase().endsWith(ext.toLowerCase()));

    const hasDir = command.includes("\\") || command.includes("/") || /^[a-zA-Z]:/.test(command);
    const searchDirs = hasDir
        ? [""]
        : (env.PATH || env.Path || "")
            .split(";")
            .map((dir) => dir.trim().replace(/^"+|"+$/g, ""))
            .filter(Boolean);

    for (const dir of searchDirs) {
        const base = dir ? p.join(dir, command) : command;
        if (hasKnownExt && checkExists(base)) return base;
        for (const ext of extensions) {
            const withExt = `${base}${ext.toLowerCase()}`;
            if (checkExists(withExt)) return withExt;
            const withUpperExt = `${base}${ext.toUpperCase()}`;
            if (withUpperExt !== withExt && checkExists(withUpperExt)) return withUpperExt;
        }
        if (!hasKnownExt && checkExists(base)) return base;
    }
    return command;
}

/** 生成 Windows 进程树强杀（taskkill /PID <pid> /T /F + windowsHide: true）调用规格。 */
export function buildWin32TaskkillCommand(pid: number, env: NodeJS.ProcessEnv = process.env) {
    if (!Number.isSafeInteger(pid) || pid <= 0) throw new RangeError(`Invalid PID: ${pid}`);
    const systemRoot = env.SystemRoot || env.WINDIR || "C:\\Windows";
    return {
        file: path.win32.join(systemRoot, "System32", "taskkill.exe"),
        args: ["/PID", String(pid), "/T", "/F"],
        options: { windowsHide: true, stdio: "ignore" as const },
    };
}
