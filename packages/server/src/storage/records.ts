import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, rm } from "node:fs/promises";
import path from "node:path";
import { logger } from "../utils/logger.js";
import { renameWithWin32Retry } from "../utils/win32.js";

const CASE_INSENSITIVE_FS = process.platform === "darwin" || process.platform === "win32";
const writeQueues = new Map<string, Promise<unknown>>();

function queueKey(file: string) {
    const normalized = path.resolve(file).normalize("NFC");
    return CASE_INSENSITIVE_FS ? normalized.toLowerCase() : normalized;
}

function enqueueFileOperation<T>(file: string, operation: () => Promise<T>): Promise<T> {
    const key = queueKey(file);
    const previous = writeQueues.get(key) ?? Promise.resolve();
    const current = previous.then(operation, operation);
    const tracked = current.catch(() => undefined).finally(() => {
        if (writeQueues.get(key) === tracked) writeQueues.delete(key);
    });
    writeQueues.set(key, tracked);
    return current;
}

/** 等待所有进行中的单路径原子 JSON 写入完成（供退出/关闭阶段调用）。 */
export async function flushDiskJsonWrites(): Promise<void> {
    while (writeQueues.size > 0) {
        await Promise.allSettled([...writeQueues.values()]);
    }
}

async function writeAtomicText(target: string, content: string) {
    const temporary = `${target}.${randomUUID()}.tmp`;
    let handle;
    try {
        handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
        await handle.writeFile(content, "utf8");
        await handle.sync();
        await handle.close();
        handle = undefined;
        await renameWithWin32Retry(temporary, target);
        await syncDirectoryBestEffort(path.dirname(target));
    } finally {
        if (handle) await handle.close().catch(() => undefined);
        await rm(temporary, { force: true }).catch(() => undefined);
    }
}

export async function syncDirectoryBestEffort(directory: string, platform: NodeJS.Platform = process.platform): Promise<boolean> {
    if (platform === "win32") return false;
    let dirHandle;
    try {
        dirHandle = await open(directory, constants.O_RDONLY);
        await dirHandle.sync();
        return true;
    } catch {
        // 部分文件系统（如网络盘、exFAT 或特定沙盒）不支持目录 fd fsync，忽略即可。
        return false;
    } finally {
        if (dirHandle) await dirHandle.close().catch(() => undefined);
    }
}

async function parseJsonFile<T>(file: string): Promise<{ state: "ok"; value: T; raw: string } | { state: "missing" } | { state: "corrupt"; error: unknown }> {
    let raw: string;
    try {
        raw = await readFile(file, "utf8");
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return { state: "missing" };
        throw error;
    }
    try {
        if (!raw.trim()) return { state: "corrupt", error: new SyntaxError("Empty JSON file") };
        return { state: "ok", value: JSON.parse(raw) as T, raw };
    } catch (error) {
        return { state: "corrupt", error };
    }
}

export async function readDiskJson<T>(file: string): Promise<T | null> {
    const key = queueKey(file);
    const pending = writeQueues.get(key);
    if (pending) await pending;

    const primary = await parseJsonFile<T>(file);
    if (primary.state === "ok") return primary.value;

    const backupFile = `${file}.bak`;
    const backup = await parseJsonFile<T>(backupFile);
    if (backup.state === "ok") {
        logger.warn("检测到 JSON 文件损坏或缺失，已自动从 .bak 备份恢复", {
            file: path.basename(file),
            reason: primary.state,
        });
        await enqueueFileOperation(file, async () => {
            // 若并发写入已先修复主文件，则不覆盖更新的主文件。
            const latest = await parseJsonFile<T>(file);
            if (latest.state !== "ok") await writeAtomicText(file, backup.raw);
        }).catch((error) => {
            logger.warn("回写恢复后的 JSON 主文件失败，本次先返回备份数据", { file: path.basename(file), error });
        });
        return backup.value;
    }

    if (primary.state === "missing") return null;
    throw primary.error;
}

export async function writeDiskJson(file: string, value: unknown, options?: { keepBackup?: boolean }) {
    const serialized = JSON.stringify(value, null, 2);
    if (typeof serialized !== "string") throw new TypeError("Cannot serialize value to JSON");
    const keepBackup = options?.keepBackup !== false;
    return enqueueFileOperation(file, async () => {
        await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
        if (keepBackup) {
            const current = await parseJsonFile<unknown>(file);
            if (current.state === "ok") {
                await writeAtomicText(`${file}.bak`, current.raw);
            }
        }
        await writeAtomicText(file, serialized);
    });
}

export async function removeDiskJson(file: string) {
    return enqueueFileOperation(file, async () => {
        await rm(file, { force: true });
        await rm(`${file}.bak`, { force: true });
    });
}
