import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open, readFile, readdir, rm, stat, statfs, type FileHandle } from "node:fs/promises";
import path from "node:path";
import { tryLock } from "fs-native-extensions";
import { isDeepStrictEqual } from "node:util";
import { Readable } from "node:stream";
import { canvasDocumentSchema, type CanvasDocument, type PluginStandaloneWork } from "@infinite-canvas/shared/canvas/schema/canvas";
import {
    canCompareChatSync, canCompareWorkSync, chatSyncBaseline, nextRecordUpdatedAt, ordinaryChatWrite, projectDeletionSchema, sameChatSyncRecord, sameWorkOwner,
    serializeCanvasDocument, serializeStandaloneWork, serializeStorageData, storedChatSyncRecord, storedWorkSyncRecord, StorageError, workSyncBaseline,
    type ChatSyncRecord, type ProjectDeletion, type StorageChange, type StorageRecord, type WorkSyncRecord,
} from "@infinite-canvas/shared/storage-data";
import { storageCategoryInfo, type StorageCategoryUsage, type StorageEntry, type StorageUsage } from "@infinite-canvas/shared/storage-inspection";
import { collectStorageReferences, collectStringValues, referenceCollections, type StorageReference } from "@infinite-canvas/shared/resource-references";
import { logger } from "../utils/logger.js";
import { isPathInsideRoot, isUnsafeCrossPlatformFilename, isWindowsReservedDeviceName, renameWithWin32Retry } from "../utils/win32.js";
import { archiveResourceSchema, type ArchiveInstall, type ArchiveResource } from "@infinite-canvas/shared/work-archive";
import { applyAssetEdits, assetLibraryEditsSchema, type AssetLibraryEdits } from "@infinite-canvas/shared/sync-records";
import { flushDiskJsonWrites, readDiskJson, removeDiskJson, writeDiskJson } from "./records.js";
import { pluginSyncStorageKey, pluginSyncStoragePrefix, type PluginSyncDomainSnapshot } from "@infinite-canvas/shared/sync-data";
import { applyWorkspaceConfigMutation, defaultWorkspaceConfig, storedWorkspaceConfigSchema, type WorkspaceConfigMutation } from "@infinite-canvas/shared/workspace-config";

const directories: Record<string, string> = {
    projects: "projects", works: "works", library: "library", scripts: "scripts", state: "state", preferences: "preferences",
    imageRecords: "records/image", videoRecords: "records/video", audioRecords: "records/audio", agentRecords: "records/agent", chats: "chats",
    images: "assets/images", previews: "assets/previews", media: "assets/media", privateChannels: "private/channels", privateConfig: "private/config", task: "private/task",
};
export const publicStorageCollections = ["projects", "works", "library", "scripts", "state", "preferences", "imageRecords", "videoRecords", "audioRecords", "agentRecords", "chats", "images", "previews", "media"] as const;
const binaryDirectories = ["assets/images", "assets/previews", "assets/media"];
const recordDirectories = [...Object.values(directories).filter((directory) => !directory.startsWith("assets/") && !directory.startsWith("private/")), directories.task];
const pluginData = "plugins/data", pluginFiles = "plugins/files";
const extensions: Record<string, string> = {
    "image/png": "png", "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif", "image/avif": "avif", "image/svg+xml": "svg", "image/bmp": "bmp",
    "video/mp4": "mp4", "video/webm": "webm", "video/quicktime": "mov",
    "audio/mpeg": "mp3", "audio/wav": "wav", "audio/x-wav": "wav", "audio/wave": "wav", "audio/ogg": "ogg", "audio/mp4": "m4a", "audio/x-m4a": "m4a", "audio/webm": "weba", "audio/opus": "opus", "audio/aac": "aac", "audio/flac": "flac",
};

function normalizeMime(mime: string) {
    const cleaned = mime.split(";")[0]?.trim().toLowerCase();
    return cleaned && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(cleaned) ? cleaned : "application/octet-stream";
}

/** 小写字母、数字、下划线和连字符组成的键直接作文件名，其余统一 NFC 归一化后取哈希，避免 macOS NFD/NFC 编码分裂、Windows 保留字、路径穿越和大小写冲突。 */
function safeName(key: string) {
    const normalized = key.normalize("NFC");
    return /^[a-z0-9_-]{1,100}$/.test(normalized) && !isWindowsReservedDeviceName(normalized)
        ? normalized
        : createHash("sha256").update(normalized).digest("hex");
}

function binaryFile(base: string, mime: string) {
    const normalized = normalizeMime(mime);
    return `${base}.${extensions[normalized] ?? "bin"}`;
}

function isBinary(collection: string) {
    return collection === "images" || collection === "previews" || collection === "media" || collection.startsWith("plugin-files:");
}

function assertInsideDirectory(root: string, target: string) {
    if (!isPathInsideRoot(root, target)) {
        throw new StorageError("STORAGE_INVALID");
    }
}

async function readNames(directory: string) {
    return readdir(directory).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
}

/** 读取目录中的 .json 记录（优先走 .bak 备份自动恢复；若主备均损坏则隔离损坏文件并记录错误，防止单文件损坏导致整库崩溃）。 */
async function readRows(directory: string) {
    const names = (await readNames(directory)).filter((name) => name.endsWith(".json"));
    const rows = await Promise.all(names.map(async (name) => {
        const file = path.join(directory, name);
        try {
            const row = await readDiskJson<StorageRecord>(file);
            if (!row || typeof row !== "object" || typeof row.key !== "string") return null;
            return { base: path.join(directory, name.slice(0, -5)), row };
        } catch (error) {
            const quarantine = `${file}.corrupt-${Date.now()}`;
            await renameWithWin32Retry(file, quarantine).catch(() => undefined);
            logger.error("存储 JSON 记录损坏且无有效 .bak 备份，已隔离保留原文件", { file: name, quarantine: path.basename(quarantine), error });
            return null;
        }
    }));
    return rows.filter((entry): entry is { base: string; row: StorageRecord } => entry !== null);
}

async function cleanStaleTempFiles(directory: string) {
    const entries = await readdir(directory, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    await Promise.all(entries.map(async (entry) => {
        const fullPath = path.join(directory, entry.name);
        if (entry.isDirectory()) {
            if (entry.name.startsWith(".install-") || entry.name.startsWith(".backup-")) return;
            await cleanStaleTempFiles(fullPath);
        } else if (entry.isFile() && entry.name.endsWith(".tmp")) {
            await rm(fullPath, { force: true }).catch(() => undefined);
        }
    }));
}

export class FsStorage {
    private queue: Promise<unknown> = Promise.resolve();
    private listeners = new Set<(event: StorageChange) => void>();
    private closing = false;
    private constructor(readonly directory: string, private readonly lock: FileHandle) {}

    static async open(directory: string) {
        const resolvedDirectory = path.resolve(directory);
        await mkdir(resolvedDirectory, { recursive: true, mode: 0o700 });
        const lock = await open(path.join(resolvedDirectory, ".canvas.lock"), "a+", 0o600);
        try {
            if (!tryLock(lock.fd)) throw new StorageError("WORKSPACE_LOCKED");
            await cleanStaleTempFiles(resolvedDirectory);
            const manifest = path.join(resolvedDirectory, "workspace.json");
            const data = await readDiskJson<{ schemaVersion?: number; id?: string }>(manifest).catch(() => {
                throw new StorageError("STORAGE_INVALID");
            });
            if (data === null) {
                await writeDiskJson(manifest, { schemaVersion: 1, id: randomUUID() });
            } else if (data.schemaVersion !== 1) {
                throw new StorageError("STORAGE_INVALID");
            }
            return new FsStorage(resolvedDirectory, lock);
        } catch (error) {
            await lock.close();
            throw error;
        }
    }

    private collectionPath(collection: string) {
        const relative = collection.startsWith("plugin:") ? `${pluginData}/${safeName(collection.slice("plugin:".length))}` : collection.startsWith("plugin-files:") ? `${pluginFiles}/${safeName(collection.slice("plugin-files:".length))}` : directories[collection];
        if (!relative) throw new StorageError("STORAGE_INVALID");
        const target = path.join(this.directory, relative);
        assertInsideDirectory(this.directory, target);
        return target;
    }

    private recordPath(collection: string, key: string) {
        if (!key || key.includes("\0")) throw new StorageError("STORAGE_INVALID");
        if (collection === "projects" && (!/^[\w-]{1,120}$/.test(key) || isUnsafeCrossPlatformFilename(key))) throw new StorageError("STORAGE_INVALID");
        const target = path.join(this.collectionPath(collection), `${collection === "projects" ? key : safeName(key)}.json`);
        assertInsideDirectory(this.directory, target);
        return target;
    }

    private binaryPath(collection: string, key: string, mime: string) {
        const target = binaryFile(this.recordPath(collection, key).slice(0, -5), mime);
        assertInsideDirectory(this.directory, target);
        return target;
    }

    private binaryCandidates(collection: string, key: string, mime: string) {
        const base = this.recordPath(collection, key).slice(0, -5);
        const primary = binaryFile(base, mime);
        const fallback = `${base}.bin`;
        return primary === fallback ? [primary] : [primary, fallback];
    }

    read<T = unknown>(collection: string, key: string) {
        return readDiskJson<StorageRecord<T>>(this.recordPath(collection, key));
    }

    async list(collection: string) {
        return (await readRows(this.collectionPath(collection))).map(({ row }) => row);
    }

    async inspectEntries(collection: string) {
        if (!publicStorageCollections.some((name) => name === collection)) throw new StorageError("STORAGE_INVALID");
        const records = (await this.list(collection)).filter((record) => record.value !== null);
        return Promise.all(records.map(async (record): Promise<StorageEntry> => {
            const binary = isBinary(collection);
            const mime = binary ? normalizeMime((record.value as { mime: string }).mime) : null;
            let bytes = 0;
            if (binary) {
                for (const candidate of this.binaryCandidates(collection, record.key, (record.value as { mime: string }).mime)) {
                    const size = await stat(candidate).then((s) => s.size, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? null : Promise.reject(e));
                    if (size !== null) { bytes = size; break; }
                }
            } else {
                bytes = await stat(this.recordPath(collection, record.key)).then((s) => s.size, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? 0 : Promise.reject(e));
            }
            return { key: record.key, name: record.key, bytes, mimeType: mime };
        }));
    }

    inspectImagePreview(key: string) {
        return this.openAsset("previews", key);
    }

    /** 插件设置的正文不参与盘点，只解析以同步域信封开头的记录。 */
    private async listSyncDomains(collection: string) {
        const directory = this.collectionPath(collection), header = `{\n  "key": "${pluginSyncStoragePrefix}`;
        const names = (await readNames(directory)).filter((name) => name.endsWith(".json"));
        const rows: StorageRecord[] = [];
        for (const name of names) {
            const file = path.join(directory, name);
            const raw = await readFile(file, "utf8").catch((e: NodeJS.ErrnoException) => e.code === "ENOENT" ? "" : Promise.reject(e));
            if (!raw.startsWith(header) && !(await readFile(`${file}.bak`, "utf8").catch(() => "")).startsWith(header)) continue;
            try {
                const parsed = await readDiskJson<StorageRecord>(file);
                if (parsed && typeof parsed.key === "string" && parsed.key.startsWith(pluginSyncStoragePrefix)) rows.push(parsed);
            } catch {
                throw new StorageError("STORAGE_INVALID");
            }
        }
        return rows;
    }

    async inspectReferences(resource: ArchiveResource, signal?: AbortSignal) {
        if (!archiveResourceSchema.safeParse(resource).success) throw new StorageError("STORAGE_INVALID");
        const references: StorageReference[] = [];
        for (const collection of referenceCollections(resource)) {
            signal?.throwIfAborted();
            const rows = collection === "library" ? [await this.read("library", "state")] : collection.startsWith("plugin:") ? await this.listSyncDomains(collection) : await this.list(collection);
            for (const row of rows) if (row) references.push(...collectStorageReferences(resource, collection, row.key, row.value));
        }
        signal?.throwIfAborted();
        return references;
    }

    async inspectUsage(): Promise<StorageUsage> {
        const [files, disk] = await Promise.all([readFileSizes(this.directory), statfs(this.directory)]);
        const categories: StorageCategoryUsage[] = [];
        const takeFiles = (prefix: string) => {
            let bytes = 0;
            let records = 0;
            for (const [name, size] of files) {
                if (!name.startsWith(`${prefix}/`)) continue;
                bytes += size;
                records += 1;
                files.delete(name);
            }
            return { bytes, records };
        };
        for (const id of publicStorageCollections) {
            const records = (await this.list(id)).filter((record) => record.value !== null);
            categories.push({ id, ...storageCategoryInfo[id], bytes: takeFiles(directories[id]).bytes, records: records.length });
        }
        const pluginDataUsage = [takeFiles(pluginData), takeFiles(pluginFiles)];
        categories.push({ id: "pluginData", ...storageCategoryInfo.pluginData, bytes: pluginDataUsage[0].bytes + pluginDataUsage[1].bytes, records: pluginDataUsage[0].records + pluginDataUsage[1].records });
        for (const [id, directory] of [["private", "private"], ["pluginPackages", "plugins"]] as const) {
            categories.push({ id, ...storageCategoryInfo[id], ...takeFiles(directory) });
        }
        categories.push({ id: "other", ...storageCategoryInfo.other, bytes: [...files.values()].reduce((sum, size) => sum + size, 0), records: files.size });
        return {
            scope: "workspace", categories, contentBytes: categories.reduce((sum, category) => sum + category.bytes, 0),
            usedBytes: (disk.blocks - disk.bfree) * disk.bsize, totalBytes: disk.blocks * disk.bsize, availableBytes: disk.bavail * disk.bsize,
        };
    }

    /** 删除没有被任何记录引用的原件及缩略图，返回删除的文件数与字节数。 */
    cleanup() {
        return this.commit(async () => {
            const subdirectories = async (parent: string) => (await readNames(path.join(this.directory, parent))).map((name) => path.join(parent, name));
            const [dataDirectories, fileDirectories] = await Promise.all([subdirectories(pluginData), subdirectories(pluginFiles)]);
            const used = new Set<string>();
            for (const directory of [...recordDirectories, ...dataDirectories]) {
                for (const { row } of await readRows(path.join(this.directory, directory))) collectStringValues(row.value, used);
            }
            let files = 0, bytes = 0;
            for (const directory of [...binaryDirectories, ...fileDirectories]) {
                for (const { base, row } of await readRows(path.join(this.directory, directory))) {
                    if (used.has(row.key)) continue;
                    const mime = (row.value as { mime?: string } | null)?.mime ?? "application/octet-stream";
                    const candidates = new Set([binaryFile(base, mime), `${base}.bin`]);
                    let removedBytes = 0;
                    for (const candidate of candidates) {
                        const size = await stat(candidate).then((s) => s.size, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? null : Promise.reject(e));
                        if (size !== null) {
                            removedBytes += size;
                            await rm(candidate, { force: true });
                        }
                    }
                    bytes += removedBytes;
                    files += 1;
                    await removeDiskJson(`${base}.json`);
                }
            }
            return { files, bytes };
        });
    }

    private commit<T>(operation: () => Promise<T>) {
        if (this.closing) return Promise.reject(new StorageError("STORAGE_UNAVAILABLE"));
        const pending = this.queue.then(operation);
        this.queue = pending.catch(() => undefined);
        return pending;
    }

    private async replace(collection: string, record: StorageRecord, clientId: string) {
        await writeDiskJson(this.recordPath(collection, record.key), record);
        this.notify(collection, record.key, clientId);
        return record;
    }

    private notify(collection: string, key: string, clientId: string) {
        const event = { collection, key, clientId };
        for (const listener of this.listeners) {
            try { listener(event); }
            catch (error) { logger.error("存储变更通知失败", { collection, key, error }); }
        }
    }

    installArchive(install: ArchiveInstall, clientId: string) {
        return this.commit(async () => {
            const { target } = install;
            const [collection, key] = target.kind === "canvas" ? ["projects", target.document.id] : ["works", target.work.workId];
            if ((await this.read(collection, key))?.value) return;
            for (const { resource, blob } of install.files) {
                const owner = resource.collection === "plugin-files" ? `plugin-files:${resource.owner}` : resource.collection;
                await this.writeAsset(owner, resource.key, Readable.from(Buffer.from(await blob.arrayBuffer())), blob.type, clientId);
            }
            if (target.kind === "canvas") {
                for (const thread of target.threads) await this.replace("chats", { key: thread.id, value: thread }, clientId);
                await this.replace(collection, { key, value: serializeCanvasDocument(target.document) }, clientId);
            } else await this.replace(collection, { key, value: serializeStandaloneWork(key, target.work), updatedAt: nextRecordUpdatedAt() }, clientId);
        });
    }

    createWork(key: string, value: unknown, clientId: string) {
        const work = serializeStandaloneWork(key, value);
        return this.commit(async () => {
            const previous = (await this.read<PluginStandaloneWork>("works", key))?.value;
            if (previous) return sameWorkOwner(previous, work) && previous.title === work.title;
            await this.replace("works", { key, value: work, updatedAt: nextRecordUpdatedAt() }, clientId);
            return true;
        });
    }

    compareWorkSync(key: string, expected: string | null, next: WorkSyncRecord, clientId: string) {
        if (key !== next.id) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const record = await this.read<PluginStandaloneWork>("works", key);
            const current = record?.value == null ? null : storedWorkSyncRecord(key, record.value, record.updatedAt);
            const digest = current && createHash("sha256").update(workSyncBaseline(current)).digest("hex");
            if (digest !== expected || !canCompareWorkSync(current, current, next)) return false;
            await this.replace("works", { key, value: next.work, updatedAt: next.updatedAt }, clientId);
            return true;
        });
    }

    writeChat(key: string, next: ChatSyncRecord | null, clientId: string, expected?: string | null) {
        if (next && next.id !== key) throw new StorageError("STORAGE_INVALID");
        return this.commit(async () => {
            const raw = await this.read("chats", key);
            const current = raw && storedChatSyncRecord(raw);
            let record = next;
            if (expected !== undefined) {
                const digest = current && createHash("sha256").update(chatSyncBaseline(current)).digest("hex");
                if (!next || expected !== digest || !canCompareChatSync(current, current, next)) return false;
                if (next.thread && (await this.read<CanvasDocument>("projects", next.projectId))?.value?.id !== next.projectId) return false;
            } else record = ordinaryChatWrite(current, next);
            if (record && (!current || !sameChatSyncRecord(current, record))) {
                return this.replace("chats", { key, value: record.thread, ...(!record.thread && { projectId: record.projectId, deletedAt: record.updatedAt }) }, clientId);
            }
            return raw ?? { key, value: null };
        });
    }

    updateWorkspaceConfig(change: WorkspaceConfigMutation, clientId: string) {
        return this.commit(async () => {
            const previous = await this.read("privateConfig", "workspace");
            const parsed = storedWorkspaceConfigSchema.safeParse(previous?.value ?? defaultWorkspaceConfig);
            if (!parsed.success) throw new StorageError("STORAGE_INVALID");
            const next = applyWorkspaceConfigMutation(parsed.data, change);
            if (!next) return false;
            await this.replace("privateConfig", { key: "workspace", value: next }, clientId);
            return true;
        });
    }

    comparePluginSyncData(owner: string, domainId: string, expected: string | null, next: PluginSyncDomainSnapshot, clientId: string) {
        return this.commit(async () => {
            if (!domainId.startsWith(owner + ":")) throw new StorageError("STORAGE_INVALID");
            const collection = "plugin:" + owner, key = pluginSyncStorageKey(domainId);
            const current = (await this.read<PluginSyncDomainSnapshot>(collection, key))?.value;
            const digest = current == null ? null : createHash("sha256").update(JSON.stringify(current)).digest("hex");
            if (digest !== expected) return false;
            if (current && current.dataVersion !== next.dataVersion) throw new StorageError("STORAGE_INVALID");
            await this.replace(collection, { key, value: next }, clientId);
            return true;
        });
    }

    deleteProject(key: string, deletion: ProjectDeletion, clientId: string) {
        return this.commit(async () => {
            if (!projectDeletionSchema.safeParse(deletion).success || (deletion.expectedDocument && deletion.expectedDocument.id !== key)) throw new StorageError("STORAGE_INVALID");
            const current = await this.read<CanvasDocument>("projects", key);
            if (deletion.deletedAt !== undefined) {
                if (current && (current.deletedAt === deletion.deletedAt || Date.parse(current.value?.updatedAt ?? current.deletedAt!) > Date.parse(deletion.deletedAt))) return current;
            } else if (current && (current.value === null || (deletion.expectedDocument !== undefined && !isDeepStrictEqual(deletion.expectedDocument, current.value)))) {
                return current;
            }
            return this.replace("projects", { key, value: null, deletedAt: deletion.deletedAt ?? new Date().toISOString() }, clientId);
        });
    }

    save(collection: string, key: string, value: unknown, clientId: string) {
        if (isBinary(collection)) return Promise.reject(new StorageError("STORAGE_INVALID"));
        if (collection === "projects" && value === null) return this.deleteProject(key, {}, clientId);
        if (collection === "chats") return this.writeChat(key, value === null ? null : storedChatSyncRecord({ key, value: structuredClone(value) }), clientId).then((record) => {
            if (!record) throw new StorageError("STORAGE_INVALID");
            return record;
        });
        return this.commit(async () => {
            let updatedAt: string | undefined;
            if (collection === "projects" && value !== null) {
                const result = canvasDocumentSchema.safeParse(value);
                if (!result.success || result.data.id !== key) throw new StorageError("STORAGE_INVALID");
                value = serializeCanvasDocument(value as CanvasDocument);
            } else if (collection === "works" && value !== null) {
                const work = serializeStandaloneWork(key, value);
                const previous = await this.read<PluginStandaloneWork>(collection, key);
                if (previous?.value && !sameWorkOwner(previous.value, work)) throw new StorageError("STORAGE_INVALID");
                value = work;
                updatedAt = nextRecordUpdatedAt(previous?.updatedAt);
            } else if (collection !== "library" && !collection.startsWith("plugin:") && !(collection === "privateConfig" && key === "workspace")) value = serializeStorageData(value);
            return this.replace(collection, { key, value, ...(updatedAt && { updatedAt }), ...(value === null && { deletedAt: new Date().toISOString() }) }, clientId);
        });
    }

    editAssetLibrary(edits: AssetLibraryEdits, clientId: string) {
        const change = assetLibraryEditsSchema.safeParse(structuredClone(edits));
        if (!change.success) return Promise.reject(new StorageError("STORAGE_INVALID"));
        return this.commit(async () => {
            const current = await this.read("library", "state");
            await this.replace("library", { key: "state", value: applyAssetEdits(current?.value ?? null, change.data) }, clientId);
        });
    }

    private async writeAsset(collection: string, key: string, source: Readable, mime: string, clientId: string) {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const cleanMime = normalizeMime(mime);
        const previous = await this.read<{ mime: string }>(collection, key).catch(() => null);
        const target = this.binaryPath(collection, key, cleanMime), temporary = `${target}.${randomUUID()}.tmp`;
        await mkdir(path.dirname(target), { recursive: true, mode: 0o700 });
        let handle: FileHandle | undefined;
        try {
            handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
            for await (const chunk of source) {
                const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
                let offset = 0;
                while (offset < buf.byteLength) {
                    const { bytesWritten } = await handle.write(buf, offset, buf.byteLength - offset);
                    offset += bytesWritten;
                }
            }
            await handle.sync();
            await handle.close();
            handle = undefined;
            await renameWithWin32Retry(temporary, target);
        } finally {
            if (handle) await handle.close().catch(() => undefined);
            await rm(temporary, { force: true }).catch(() => undefined);
        }
        await writeDiskJson(this.recordPath(collection, key), { key, value: { mime: cleanMime } });
        if (previous?.value?.mime) {
            for (const oldCandidate of this.binaryCandidates(collection, key, previous.value.mime)) {
                if (oldCandidate !== target) await rm(oldCandidate, { force: true }).catch(() => undefined);
            }
        }
        this.notify(collection, key, clientId);
    }

    saveAsset(collection: string, key: string, source: Readable, mime: string, clientId: string) {
        return this.commit(() => this.writeAsset(collection, key, source, mime, clientId));
    }

    removeAsset(collection: string, key: string, clientId: string) {
        return this.commit(async () => {
            if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
            const record = await this.read<{ mime: string }>(collection, key);
            await removeDiskJson(this.recordPath(collection, key));
            if (record?.value) {
                for (const candidate of this.binaryCandidates(collection, key, record.value.mime)) {
                    await rm(candidate, { force: true });
                }
            }
            this.notify(collection, key, clientId);
        });
    }

    async openAsset(collection: string, key: string) {
        if (!isBinary(collection)) throw new StorageError("STORAGE_INVALID");
        const record = await this.read<{ mime: string }>(collection, key);
        if (!record?.value) return null;
        const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0);
        for (const candidate of this.binaryCandidates(collection, key, record.value.mime)) {
            let handle: FileHandle | undefined;
            try {
                handle = await open(candidate, flags);
                const info = await handle.stat();
                if (!info.isFile()) {
                    await handle.close();
                    continue;
                }
                return { handle, mime: normalizeMime(record.value.mime), size: info.size };
            } catch (error) {
                if (handle) await handle.close().catch(() => undefined);
                if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
                throw error;
            }
        }
        return null;
    }

    subscribe(listener: (event: StorageChange) => void) {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    async close() {
        this.closing = true;
        try {
            await this.queue;
            await flushDiskJsonWrites();
        } finally {
            this.listeners.clear();
            await this.lock.close();
        }
    }
}

async function readFileSizes(directory: string, prefix = ""): Promise<Map<string, number>> {
    const files = new Map<string, number>();
    const entries = await readdir(path.join(directory, prefix), { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return [];
        throw error;
    });
    for (const entry of entries) {
        if (entry.name.endsWith(".tmp")) continue;
        const name = prefix ? `${prefix}/${entry.name}` : entry.name;
        if (entry.isDirectory()) {
            for (const [file, size] of await readFileSizes(directory, name)) files.set(file, size);
        } else if (entry.isFile()) {
            const size = await stat(path.join(directory, name)).then((s) => s.size, (e: NodeJS.ErrnoException) => e.code === "ENOENT" ? null : Promise.reject(e));
            if (size !== null) files.set(name, size);
        }
    }
    return files;
}
