import { create } from "zustand";
import { nanoid } from "nanoid";
import { canvasDocumentSchema, type CanvasDocument, type CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { mapCanvasResources } from "@infinite-canvas/shared/canvas/ops/archive-resources";
import type { ArchiveResource } from "@infinite-canvas/shared/work-archive";
import { normalizePosixCloudPath, redactSecrets, sha256Hex } from "@infinite-canvas/plugin-sdk";
import { cloneNodeForCopy } from "@workbench/lib/canvas/node-copy";
import { getPluginContext, pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { initialPreferences, useCanvasStore, type CanvasProject } from "@workbench/stores/canvas/use-canvas-store";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { workspaceConfig } from "./workspace-config/runtime";
import { storage } from "./storage/runtime";
import {
    CloudDriverError,
    createCloudStorageDriver,
    type CloudDriverEnvironment,
    type CloudEndpointConfig,
    type CloudS3Settings,
    type CloudStorageDriver,
    type CloudWebdavSettings,
} from "./cloud-storage-driver";

export type CloudSnapshotReason = "manual" | "auto" | "pre-rollback-guard" | "conflict-guard";

export type CloudSyncPreferences = {
    engine: "s3" | "webdav";
    /** 为 true 时直接复用「设置 → 对象存储」中的桶与密钥，仅使用下方独立同步前缀目录。 */
    useWorkspaceObjectStorage: boolean;
    syncPrefix: string;
    s3: CloudS3Settings;
    webdav: CloudWebdavSettings;
    autoBackupEnabled: boolean;
    autoBackupDebounceSec: number;
    keepHistory: boolean;
    maxSnapshots: number;
};

export type LocalProjectSyncRecord = {
    projectId: string;
    lastSyncedHash: string;
    lastSyncedAt: string;
    remoteUpdatedAt: string;
};

export type CloudProjectSummary = {
    projectId: string;
    title: string;
    updatedAt: string;
    syncedAt: string;
    nodeCount: number;
    connectionCount: number;
    byteSize: number;
    contentHash: string;
};

export type CloudHistorySnapshot = {
    snapshotId: string;
    key: string;
    projectId: string;
    title: string;
    createdAt: string;
    nodeCount: number;
    connectionCount: number;
    byteSize: number;
    contentHash: string;
    reason: CloudSnapshotReason;
};

export type CloudAttachmentEntry = {
    sha256: string;
    collection: ArchiveResource["collection"];
    owner?: string;
    key: string;
    mimeType: string;
    bytes: number;
};

export type CloudCanvasEnvelope = {
    app: "infinite-canvas-cloud";
    version: 1;
    projectId: string;
    title: string;
    updatedAt: string;
    syncedAt: string;
    contentHash: string;
    baseHash?: string;
    nodeCount: number;
    connectionCount: number;
    reason: CloudSnapshotReason;
    document: CanvasDocument;
    attachments: CloudAttachmentEntry[];
};

export type ConflictDecision =
    | { action: "push-create" }
    | { action: "up-to-date" }
    | { action: "fast-forward-push" }
    | { action: "fast-forward-pull" }
    | { action: "conflict"; newerSide: "remote" | "local" | "diverged" };

export type CloudSyncConflictInfo = {
    projectId: string;
    title: string;
    newerSide: "remote" | "local" | "diverged";
    localUpdatedAt: string;
    localNodeCount: number;
    localHash: string;
    remoteUpdatedAt: string;
    remoteSyncedAt: string;
    remoteNodeCount: number;
    remoteHash: string;
};

export type ConflictResolutionStrategy = "check" | "keep-both" | "force-local" | "force-remote";

export type CloudProjectSyncResult =
    | { status: "pushed" | "up-to-date" | "pulled" | "kept-both"; projectId: string; copyProjectId?: string; contentHash: string; syncedAt: string; snapshotKey?: string }
    | { status: "conflict"; conflict: CloudSyncConflictInfo };

const CLOUD_SETTINGS_STORE = "builtin-cloud-sync";
const SETTINGS_KEY = "preferences-v1";
const SYNC_RECORDS_KEY = "project-records-v1";
const MAX_INLINE_BLOB_BYTES = 50 * 1024 * 1024;

export const defaultCloudSyncPreferences: CloudSyncPreferences = {
    engine: "s3",
    useWorkspaceObjectStorage: true,
    syncPrefix: "cger-cloud-sync",
    s3: {
        provider: "s3",
        endpoint: "",
        region: "",
        bucket: "",
        prefix: "cger-cloud-sync",
        accessKeyId: "",
        secretAccessKey: "",
        securityToken: "",
        publicBaseUrl: "",
        forcePathStyle: false,
        signedRead: false,
        expiresSeconds: "86400",
    },
    webdav: {
        url: "",
        directory: "cger-cloud-sync",
        username: "",
        password: "",
    },
    autoBackupEnabled: false,
    autoBackupDebounceSec: 30,
    keepHistory: true,
    maxSnapshots: 10,
};

const SECRET_METADATA_KEYS = new Set([
    "apikey",
    "api_key",
    "secretaccesskey",
    "accesskeysecret",
    "accesskeyid",
    "securitytoken",
    "ststoken",
    "password",
    "authorization",
    "token",
    "secret",
    "privatekey",
    "upstream",
]);

export function stableJsonStringify(value: unknown): string {
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map(stableJsonStringify).join(",")}]`;
    const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJsonStringify(v)}`).join(",")}}`;
}

export async function collectRuntimeSecrets(extraPrefs?: CloudSyncPreferences): Promise<string[]> {
    const secrets = new Set<string>();
    const add = (val?: string) => {
        const trimmed = val?.trim();
        if (trimmed && trimmed.length >= 6) secrets.add(trimmed);
    };

    const aiConfig = useConfigStore.getState().config;
    add(aiConfig.apiKey);
    for (const channel of aiConfig.channels) {
        for (const group of channel.groups) add(group.apiKey);
    }

    const wsObj = useWorkspaceConfigStore.getState().objectStorage;
    add(wsObj.secretAccessKey);
    add(wsObj.securityToken);
    add(wsObj.alternate?.secretAccessKey);
    add(wsObj.alternate?.securityToken);

    try {
        const savedWs = await workspaceConfig.load();
        if (savedWs) {
            add(savedWs.objectStorage.secretAccessKey);
            add(savedWs.objectStorage.securityToken);
            for (const byPkg of Object.values(savedWs.syncConnections)) {
                for (const conn of Object.values(byPkg)) {
                    for (const [k, v] of Object.entries(conn.values)) {
                        if (/password|secret|token|key/i.test(k)) add(v);
                    }
                }
            }
        }
    } catch {
        // Ignore workspace read error during pure tests.
    }

    if (extraPrefs) {
        add(extraPrefs.s3.secretAccessKey);
        add(extraPrefs.s3.securityToken);
        add(extraPrefs.webdav.password);
    }
    return [...secrets];
}

function scrubValueDeep<T>(value: T, knownSecrets: readonly string[]): T {
    if (typeof value === "string") {
        // 保留 data:image/... base64 素材不误伤，仅对普通文本执行密钥脱敏
        if (/^data:(?:image|video|audio)\//i.test(value)) return value;
        return redactSecrets(value, knownSecrets) as T;
    }
    if (Array.isArray(value)) return value.map((item) => scrubValueDeep(item, knownSecrets)) as T;
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
        if (SECRET_METADATA_KEYS.has(key.toLowerCase())) continue;
        out[key] = scrubValueDeep(item, knownSecrets);
    }
    return out as T;
}

function normalizeSyncedNode(node: CanvasNodeData, knownSecrets: readonly string[]): CanvasNodeData {
    const cloned = cloneNodeForCopy(node);
    const cleaned = scrubValueDeep(cloned, knownSecrets);
    if (cleaned.metadata?.status === "loading") {
        cleaned.metadata = { ...cleaned.metadata, status: "idle" };
    }
    if (Array.isArray(cleaned.metadata?.images)) {
        cleaned.metadata = {
            ...cleaned.metadata,
            images: cleaned.metadata.images.map((img) =>
                img.status === "loading" ? { ...img, status: "error" as const } : img,
            ),
        };
    }
    return cleaned;
}

export function sanitizeCanvasDocumentForCloud(doc: CanvasDocument, knownSecrets: readonly string[] = []): CanvasDocument {
    const normalized: CanvasDocument = {
        schemaVersion: doc.schemaVersion,
        id: doc.id,
        title: redactSecrets(doc.title, knownSecrets),
        createdAt: doc.createdAt,
        updatedAt: doc.updatedAt,
        nodes: doc.nodes.map((node) => normalizeSyncedNode(node, knownSecrets)),
        connections: doc.connections.map((conn) => ({ ...conn })),
        ...(doc.pluginDomains?.length ? { pluginDomains: scrubValueDeep(structuredClone(doc.pluginDomains), knownSecrets) } : {}),
    };
    return canvasDocumentSchema.parse(normalized);
}

export async function computeCanvasContentHash(doc: Pick<CanvasDocument, "title" | "nodes" | "connections" | "pluginDomains">): Promise<string> {
    const canonical = stableJsonStringify({
        title: doc.title,
        nodes: doc.nodes.map((node) => {
            const copy = cloneNodeForCopy(node);
            if (copy.metadata?.status === "loading") {
                copy.metadata = { ...copy.metadata, status: "idle" };
            }
            return copy;
        }),
        connections: doc.connections,
        pluginDomains: doc.pluginDomains ?? [],
    });
    return sha256Hex(canonical);
}

export function evaluateCanvasConflict(input: {
    localHash: string;
    localUpdatedAt: string;
    remoteHash: string | null;
    remoteUpdatedAt?: string;
    baseSyncedHash?: string | null;
}): ConflictDecision {
    const { localHash, localUpdatedAt, remoteHash, remoteUpdatedAt, baseSyncedHash } = input;
    if (!remoteHash) return { action: "push-create" };
    if (localHash === remoteHash) return { action: "up-to-date" };
    if (baseSyncedHash && baseSyncedHash === remoteHash) return { action: "fast-forward-push" };
    if (baseSyncedHash && baseSyncedHash === localHash) return { action: "fast-forward-pull" };

    const localMs = Date.parse(localUpdatedAt);
    const remoteMs = remoteUpdatedAt ? Date.parse(remoteUpdatedAt) : NaN;
    let newerSide: "remote" | "local" | "diverged" = "diverged";
    if (Number.isFinite(localMs) && Number.isFinite(remoteMs) && localMs !== remoteMs) {
        newerSide = remoteMs > localMs ? "remote" : "local";
    }
    return { action: "conflict", newerSide };
}

export function resolveEffectiveEndpointConfig(prefs: CloudSyncPreferences): CloudEndpointConfig {
    const cleanPrefix = normalizePosixCloudPath(prefs.syncPrefix) || "cger-cloud-sync";
    if (prefs.engine === "webdav") {
        return {
            engine: "webdav",
            url: prefs.webdav.url.trim(),
            directory: normalizePosixCloudPath(prefs.webdav.directory) || cleanPrefix,
            username: prefs.webdav.username.trim(),
            password: prefs.webdav.password,
        };
    }
    if (prefs.useWorkspaceObjectStorage) {
        const ws = useWorkspaceConfigStore.getState().objectStorage;
        const basePrefix = normalizePosixCloudPath(ws.prefix ?? "");
        return {
            engine: "s3",
            provider: ws.provider ?? "s3",
            endpoint: ws.endpoint,
            region: ws.region,
            bucket: ws.bucket,
            prefix: [basePrefix, cleanPrefix].filter(Boolean).join("/"),
            accessKeyId: ws.accessKeyId,
            secretAccessKey: ws.secretAccessKey,
            securityToken: ws.securityToken,
            publicBaseUrl: ws.publicBaseUrl,
            forcePathStyle: ws.forcePathStyle,
            signedRead: ws.signedRead,
            expiresSeconds: ws.expiresSeconds,
        };
    }
    return {
        engine: "s3",
        ...prefs.s3,
        prefix: normalizePosixCloudPath(prefs.s3.prefix) || cleanPrefix,
    };
}

export function isCloudEndpointConfigured(prefs: CloudSyncPreferences): boolean {
    const resolved = resolveEffectiveEndpointConfig(prefs);
    if (resolved.engine === "webdav") {
        return Boolean(resolved.url.trim());
    }
    return Boolean(resolved.bucket.trim() && resolved.accessKeyId.trim() && resolved.secretAccessKey.trim() && (resolved.endpoint.trim() || (resolved.provider === "oss" && resolved.region.trim())));
}

export async function loadCloudSyncPreferences(): Promise<CloudSyncPreferences> {
    const saved = await storage.pluginData(CLOUD_SETTINGS_STORE).getItem<Partial<CloudSyncPreferences>>(SETTINGS_KEY);
    if (!saved) return structuredClone(defaultCloudSyncPreferences);
    return {
        ...defaultCloudSyncPreferences,
        ...saved,
        s3: { ...defaultCloudSyncPreferences.s3, ...(saved.s3 ?? {}) },
        webdav: { ...defaultCloudSyncPreferences.webdav, ...(saved.webdav ?? {}) },
        maxSnapshots: Math.max(1, Math.min(50, Math.floor(saved.maxSnapshots ?? 10))),
        autoBackupDebounceSec: Math.max(10, Math.min(600, Math.floor(saved.autoBackupDebounceSec ?? 30))),
    };
}

export async function saveCloudSyncPreferences(prefs: CloudSyncPreferences): Promise<CloudSyncPreferences> {
    const normalized: CloudSyncPreferences = {
        ...prefs,
        syncPrefix: normalizePosixCloudPath(prefs.syncPrefix) || "cger-cloud-sync",
        s3: { ...prefs.s3, prefix: normalizePosixCloudPath(prefs.s3.prefix) },
        webdav: { ...prefs.webdav, directory: normalizePosixCloudPath(prefs.webdav.directory) },
        maxSnapshots: Math.max(1, Math.min(50, Math.floor(prefs.maxSnapshots || 10))),
        autoBackupDebounceSec: Math.max(10, Math.min(600, Math.floor(prefs.autoBackupDebounceSec || 30))),
    };
    await storage.pluginData(CLOUD_SETTINGS_STORE).setItem(SETTINGS_KEY, normalized);
    useCloudSyncStore.setState({ preferences: normalized });
    syncAutoBackupSubscription();
    return normalized;
}

async function readLocalSyncRecords(): Promise<Record<string, LocalProjectSyncRecord>> {
    return (await storage.pluginData(CLOUD_SETTINGS_STORE).getItem<Record<string, LocalProjectSyncRecord>>(SYNC_RECORDS_KEY)) ?? {};
}

async function writeLocalSyncRecord(record: LocalProjectSyncRecord): Promise<void> {
    const current = await readLocalSyncRecords();
    current[record.projectId] = record;
    await storage.pluginData(CLOUD_SETTINGS_STORE).setItem(SYNC_RECORDS_KEY, current);
}

function formatSnapshotKey(projectId: string, createdAtIso: string, nodeCount: number, connectionCount: number, reason: CloudSnapshotReason, contentHash: string): string {
    const compactTime = createdAtIso.replace(/[:.]/g, "-");
    const shortHash = contentHash.slice(0, 12);
    return `projects/${projectId}/history/${compactTime}__n${nodeCount}__c${connectionCount}__r-${reason}__h-${shortHash}.json`;
}

export function parseSnapshotMetaFromKey(projectId: string, key: string, size: number, lastModified: string): CloudHistorySnapshot | null {
    const posixKey = key.replace(/\\+/g, "/");
    const filename = posixKey.split("/").pop() ?? "";
    if (!filename.endsWith(".json")) return null;
    const stem = filename.slice(0, -5);
    const match = stem.match(/^(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3})?Z)__n(\d+)__c(\d+)__r-([a-z-]+)__h-([a-f0-9]+)$/i);
    if (match) {
        const rawTime = match[1].replace(
            /^(\d{4}-\d{2}-\d{2}T\d{2})-(\d{2})-(\d{2})(?:-(\d{3}))?Z$/,
            (_, h, m, s, ms) => `${h}:${m}:${s}${ms ? `.${ms}` : ""}Z`,
        );
        const reasonRaw = match[4] as CloudSnapshotReason;
        const reason: CloudSnapshotReason = ["manual", "auto", "pre-rollback-guard", "conflict-guard"].includes(reasonRaw)
            ? reasonRaw
            : "manual";
        return {
            snapshotId: stem,
            key: posixKey,
            projectId,
            title: "",
            createdAt: Number.isFinite(Date.parse(rawTime)) ? rawTime : lastModified || new Date().toISOString(),
            nodeCount: Number.parseInt(match[2], 10) || 0,
            connectionCount: Number.parseInt(match[3], 10) || 0,
            byteSize: size,
            contentHash: match[5],
            reason,
        };
    }
    return {
        snapshotId: stem,
        key: posixKey,
        projectId,
        title: "",
        createdAt: lastModified || new Date().toISOString(),
        nodeCount: 0,
        connectionCount: 0,
        byteSize: size,
        contentHash: "",
        reason: "manual",
    };
}

function collectionForResource(ref: ArchiveResource) {
    return ref.collection === "plugin-files" ? storage.pluginFiles(ref.owner) : storage[ref.collection];
}

async function syncOutgoingAttachments(
    driver: CloudStorageDriver,
    doc: CanvasDocument,
    signal?: AbortSignal,
    onProgress?: (msg: string) => void,
): Promise<CloudAttachmentEntry[]> {
    const refs: ArchiveResource[] = [];
    mapCanvasResources(doc, (ref) => {
        refs.push(ref);
        return ref.key;
    });
    if (!refs.length) return [];

    const existingBlobs = new Set(
        (await driver.listObjects("blobs", signal).catch(() => [])).map((item) => item.key.replace(/\\+/g, "/").split("/").pop() ?? ""),
    );

    const seen = new Set<string>();
    const attachments: CloudAttachmentEntry[] = [];
    let index = 0;
    for (const ref of refs) {
        signal?.throwIfAborted();
        const dedupId = `${ref.collection}:${"owner" in ref ? ref.owner : ""}:${ref.key}`;
        if (seen.has(dedupId)) continue;
        seen.add(dedupId);
        index++;

        const blob = await collectionForResource(ref).getItem<Blob>(ref.key).catch(() => null);
        if (!blob || blob.size === 0 || blob.size > MAX_INLINE_BLOB_BYTES) continue;

        const hash = await sha256Hex(blob);
        if (!existingBlobs.has(hash)) {
            onProgress?.(`上传引用素材 ${index}/${refs.length}…`);
            await driver.putObject(
                `blobs/${hash}`,
                blob,
                { contentType: blob.type || "application/octet-stream" },
                signal,
            );
            existingBlobs.add(hash);
        }
        attachments.push({
            sha256: hash,
            collection: ref.collection,
            ...("owner" in ref ? { owner: ref.owner } : {}),
            key: ref.key,
            mimeType: blob.type || "application/octet-stream",
            bytes: blob.size,
        });
    }
    return attachments;
}

async function restoreIncomingAttachments(
    driver: CloudStorageDriver,
    attachments: readonly CloudAttachmentEntry[],
    signal?: AbortSignal,
    onProgress?: (msg: string) => void,
): Promise<void> {
    let index = 0;
    for (const item of attachments) {
        signal?.throwIfAborted();
        index++;
        const store = item.collection === "plugin-files" && item.owner
            ? storage.pluginFiles(item.owner)
            : item.collection !== "plugin-files"
                ? storage[item.collection]
                : null;
        if (!store) continue;
        const local = await store.getItem<Blob>(item.key).catch(() => null);
        if (local && local.size === item.bytes) continue;

        onProgress?.(`拉取素材附件 ${index}/${attachments.length}…`);
        const downloaded = await driver.getObject(`blobs/${item.sha256}`, signal);
        if (!downloaded) continue;
        const verifiedHash = await sha256Hex(downloaded.bytes);
        if (verifiedHash !== item.sha256) {
            throw new CloudDriverError("云端素材附件哈希校验未通过，已中止写入。", "REQUEST_FAILED");
        }
        const copy = new Uint8Array(downloaded.bytes.byteLength);
        copy.set(downloaded.bytes);
        await store.setItem(item.key, new Blob([copy], { type: item.mimeType || "application/octet-stream" }));
    }
}

export function parseCloudEnvelope(rawText: string): CloudCanvasEnvelope {
    const parsed = JSON.parse(rawText) as CloudCanvasEnvelope;
    if (!parsed || parsed.app !== "infinite-canvas-cloud" || parsed.version !== 1 || !parsed.document) {
        throw new CloudDriverError("云端画布快照格式无效或版本不受支持。", "REQUEST_FAILED");
    }
    const document = canvasDocumentSchema.parse(parsed.document);
    return {
        ...parsed,
        document,
        attachments: Array.isArray(parsed.attachments) ? parsed.attachments : [],
    };
}

function readLocalProjectSnapshot(projectId: string): CanvasDocument | null {
    const state = useCanvasStore.getState();
    const project = state.openProject(projectId);
    if (!project) return null;
    if (pluginProjectBinding?.projectId === projectId) {
        try {
            const live = getPluginContext("builtin")?.canvas().getSnapshot();
            if (live && live.projectId === projectId) {
                const { viewport: _v, backgroundMode: _b, showImageInfo: _s, ...doc } = project;
                return {
                    ...doc,
                    nodes: live.nodes.map(cloneNodeForCopy),
                    connections: live.connections.map((c) => ({ ...c })),
                };
            }
        } catch {
            // Fall back to store project below.
        }
    }
    const { viewport: _v, backgroundMode: _b, showImageInfo: _s, ...doc } = project;
    return doc;
}

async function applyDocumentToWorkspace(doc: CanvasDocument, asNewCopyTitle?: string): Promise<string> {
    const storeState = useCanvasStore.getState();
    if (asNewCopyTitle) {
        const newId = nanoid();
        const now = new Date().toISOString();
        const copyProject: CanvasProject = {
            ...doc,
            id: newId,
            title: asNewCopyTitle,
            createdAt: now,
            updatedAt: now,
            ...initialPreferences,
        };
        storeState.replaceProjects(
            [copyProject, ...storeState.projects],
            storeState.deletedProjects,
        );
        await storeState.flush(newId);
        return newId;
    }

    const existing = storeState.openProject(doc.id);
    if (existing && pluginProjectBinding?.projectId === doc.id) {
        const builtinCtx = getPluginContext("builtin");
        if (builtinCtx) {
            try {
                const liveCanvas = builtinCtx.canvas();
                if (liveCanvas.projectId === doc.id) {
                    await liveCanvas.transact([
                        {
                            type: "replace_graph",
                            graph: {
                                nodes: doc.nodes.map(cloneNodeForCopy),
                                connections: doc.connections.map((c) => ({ ...c })),
                            },
                        },
                    ]);
                    storeState.updateProject(doc.id, {
                        title: doc.title,
                        ...(doc.pluginDomains !== undefined ? { pluginDomains: doc.pluginDomains } : {}),
                    });
                    await liveCanvas.flush();
                    return doc.id;
                }
            } catch {
                // Fall back to store replacement below.
            }
        }
    }

    const prefs = existing
        ? { viewport: existing.viewport, backgroundMode: existing.backgroundMode, showImageInfo: existing.showImageInfo }
        : initialPreferences;
    const mergedProject: CanvasProject = { ...doc, ...prefs };
    const nextProjects = existing
        ? storeState.projects.map((p) => (p.id === doc.id ? mergedProject : p))
        : [mergedProject, ...storeState.projects];
    const nextDeleted = storeState.deletedProjects.filter((d) => d.id !== doc.id);
    storeState.replaceProjects(nextProjects, nextDeleted);
    await storeState.flush(doc.id);
    return doc.id;
}

async function createLocalBackupCopy(doc: CanvasDocument, suffixLabel: string): Promise<string> {
    const timeTag = new Date().toLocaleTimeString("zh-CN", { hour12: false });
    const title = `${doc.title || "未命名画布"} · ${suffixLabel} ${timeTag}`;
    return applyDocumentToWorkspace(doc, title);
}

async function writeHistorySnapshotAndPrune(
    driver: CloudStorageDriver,
    envelope: CloudCanvasEnvelope,
    maxSnapshots: number,
    signal?: AbortSignal,
): Promise<string> {
    const snapshotKey = formatSnapshotKey(
        envelope.projectId,
        envelope.syncedAt,
        envelope.nodeCount,
        envelope.connectionCount,
        envelope.reason,
        envelope.contentHash,
    );
    await driver.putObject(
        snapshotKey,
        JSON.stringify(envelope),
        { contentType: "application/json; charset=utf-8" },
        signal,
    );

    if (maxSnapshots > 0) {
        const historyEntries = await driver.listObjects(`projects/${envelope.projectId}/history`, signal).catch(() => []);
        const snapshots = historyEntries
            .map((entry) => parseSnapshotMetaFromKey(envelope.projectId, entry.key, entry.size, entry.lastModified))
            .filter((item): item is CloudHistorySnapshot => item !== null)
            .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.key.localeCompare(a.key));

        if (snapshots.length > maxSnapshots) {
            for (const stale of snapshots.slice(maxSnapshots)) {
                await driver.deleteObject(stale.key, signal).catch(() => {});
            }
        }
    }
    return snapshotKey;
}

async function updateCloudCatalog(
    driver: CloudStorageDriver,
    summary: CloudProjectSummary,
    signal?: AbortSignal,
): Promise<void> {
    const catalogKey = "catalog.json";
    let entries: CloudProjectSummary[] = [];
    const current = await driver.getObject(catalogKey, signal).catch(() => null);
    if (current) {
        try {
            const parsed = JSON.parse(current.text()) as { projects?: CloudProjectSummary[] };
            if (Array.isArray(parsed?.projects)) entries = parsed.projects;
        } catch {
            entries = [];
        }
    }
    const next = [summary, ...entries.filter((item) => item.projectId !== summary.projectId)].sort(
        (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    await driver
        .putObject(
            catalogKey,
            JSON.stringify({ app: "infinite-canvas-cloud-catalog", version: 1, updatedAt: new Date().toISOString(), projects: next }),
            { contentType: "application/json; charset=utf-8" },
            signal,
        )
        .catch(() => {});
}

export async function syncProjectWithCloud(options: {
    projectId: string;
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    strategy?: ConflictResolutionStrategy;
    reason?: CloudSnapshotReason;
    signal?: AbortSignal;
    onProgress?: (stage: string) => void;
}): Promise<CloudProjectSyncResult> {
    const {
        projectId,
        strategy = "check",
        reason = "manual",
        signal,
        onProgress,
    } = options;
    await workspaceConfigWrites.flush().catch(() => {});
    await useCanvasStore.getState().flush(projectId).catch(() => {});

    const prefs = options.prefs ?? (await loadCloudSyncPreferences());
    const driver = options.driver ?? createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs), options.driverEnv);
    const knownSecrets = await collectRuntimeSecrets(prefs);

    const rawLocal = readLocalProjectSnapshot(projectId);
    if (!rawLocal) throw new CloudDriverError("找不到要同步的本地画布，请先保存画布后重试。", "NOT_FOUND");
    const localDoc = sanitizeCanvasDocumentForCloud(rawLocal, knownSecrets);
    const localHash = await computeCanvasContentHash(localDoc);

    onProgress?.("正在检查云端版本状态…");
    const latestKey = `projects/${projectId}/latest.json`;
    const remoteObj = await driver.getObject(latestKey, signal);
    const remoteEnvelope = remoteObj ? parseCloudEnvelope(remoteObj.text()) : null;

    const records = await readLocalSyncRecords();
    const baseSyncedHash = records[projectId]?.lastSyncedHash ?? null;

    const decision = evaluateCanvasConflict({
        localHash,
        localUpdatedAt: localDoc.updatedAt,
        remoteHash: remoteEnvelope?.contentHash ?? null,
        remoteUpdatedAt: remoteEnvelope?.updatedAt,
        baseSyncedHash,
    });

    if (decision.action === "up-to-date") {
        const syncedAt = remoteEnvelope?.syncedAt || new Date().toISOString();
        await writeLocalSyncRecord({
            projectId,
            lastSyncedHash: localHash,
            lastSyncedAt: syncedAt,
            remoteUpdatedAt: remoteEnvelope!.updatedAt,
        });
        return { status: "up-to-date", projectId, contentHash: localHash, syncedAt };
    }

    if (decision.action === "fast-forward-pull" && strategy === "check") {
        onProgress?.("检测到云端有新版本，正在无损拉取…");
        await restoreIncomingAttachments(driver, remoteEnvelope!.attachments, signal, onProgress);
        await applyDocumentToWorkspace(remoteEnvelope!.document);
        const syncedAt = new Date().toISOString();
        await writeLocalSyncRecord({
            projectId,
            lastSyncedHash: remoteEnvelope!.contentHash,
            lastSyncedAt: syncedAt,
            remoteUpdatedAt: remoteEnvelope!.updatedAt,
        });
        return { status: "pulled", projectId, contentHash: remoteEnvelope!.contentHash, syncedAt };
    }

    if (decision.action === "conflict") {
        if (strategy === "check") {
            return {
                status: "conflict",
                conflict: {
                    projectId,
                    title: localDoc.title || remoteEnvelope!.title || "未命名画布",
                    newerSide: decision.newerSide,
                    localUpdatedAt: localDoc.updatedAt,
                    localNodeCount: localDoc.nodes.length,
                    localHash,
                    remoteUpdatedAt: remoteEnvelope!.updatedAt,
                    remoteSyncedAt: remoteEnvelope!.syncedAt,
                    remoteNodeCount: remoteEnvelope!.nodeCount,
                    remoteHash: remoteEnvelope!.contentHash,
                },
            };
        }

        if (strategy === "keep-both") {
            onProgress?.("正在为本地版本另存保护副本，并拉取云端版本…");
            const copyId = await createLocalBackupCopy(localDoc, "本地冲突副本");
            await restoreIncomingAttachments(driver, remoteEnvelope!.attachments, signal, onProgress);
            await applyDocumentToWorkspace(remoteEnvelope!.document);
            const syncedAt = new Date().toISOString();
            await writeLocalSyncRecord({
                projectId,
                lastSyncedHash: remoteEnvelope!.contentHash,
                lastSyncedAt: syncedAt,
                remoteUpdatedAt: remoteEnvelope!.updatedAt,
            });
            return {
                status: "kept-both",
                projectId,
                copyProjectId: copyId,
                contentHash: remoteEnvelope!.contentHash,
                syncedAt,
            };
        }

        if (strategy === "force-remote") {
            onProgress?.("正在自动备份当前本地草稿，随后应用云端版本…");
            const copyId = await createLocalBackupCopy(localDoc, "覆盖前本地备份");
            if (prefs.keepHistory) {
                const guardEnvelope: CloudCanvasEnvelope = {
                    app: "infinite-canvas-cloud",
                    version: 1,
                    projectId,
                    title: localDoc.title,
                    updatedAt: localDoc.updatedAt,
                    syncedAt: new Date().toISOString(),
                    contentHash: localHash,
                    nodeCount: localDoc.nodes.length,
                    connectionCount: localDoc.connections.length,
                    reason: "conflict-guard",
                    document: localDoc,
                    attachments: [],
                };
                await writeHistorySnapshotAndPrune(driver, guardEnvelope, prefs.maxSnapshots, signal).catch(() => {});
            }
            await restoreIncomingAttachments(driver, remoteEnvelope!.attachments, signal, onProgress);
            await applyDocumentToWorkspace(remoteEnvelope!.document);
            const syncedAt = new Date().toISOString();
            await writeLocalSyncRecord({
                projectId,
                lastSyncedHash: remoteEnvelope!.contentHash,
                lastSyncedAt: syncedAt,
                remoteUpdatedAt: remoteEnvelope!.updatedAt,
            });
            return {
                status: "pulled",
                projectId,
                copyProjectId: copyId,
                contentHash: remoteEnvelope!.contentHash,
                syncedAt,
            };
        }

        if (strategy === "force-local" && remoteEnvelope && prefs.keepHistory) {
            onProgress?.("正在将云端旧版归档到历史快照，防止覆盖丢失…");
            await writeHistorySnapshotAndPrune(
                driver,
                { ...remoteEnvelope, syncedAt: new Date().toISOString(), reason: "conflict-guard" },
                prefs.maxSnapshots,
                signal,
            ).catch(() => {});
        }
    }

    onProgress?.("正在检查并上传关联素材…");
    const attachments = await syncOutgoingAttachments(driver, localDoc, signal, onProgress);
    const syncedAt = new Date().toISOString();
    const envelope: CloudCanvasEnvelope = {
        app: "infinite-canvas-cloud",
        version: 1,
        projectId,
        title: localDoc.title,
        updatedAt: localDoc.updatedAt,
        syncedAt,
        contentHash: localHash,
        baseHash: remoteEnvelope?.contentHash,
        nodeCount: localDoc.nodes.length,
        connectionCount: localDoc.connections.length,
        reason,
        document: localDoc,
        attachments,
    };
    const payload = JSON.stringify(envelope);
    const byteSize = new TextEncoder().encode(payload).byteLength;

    onProgress?.("正在上传最新云端画布…");
    await driver.putObject(
        latestKey,
        payload,
        {
            contentType: "application/json; charset=utf-8",
            ...(remoteObj && !remoteObj.weakEtag && remoteObj.etag && strategy === "check"
                ? { ifMatch: remoteObj.etag }
                : !remoteObj && strategy === "check"
                    ? { ifNoneMatch: "*" }
                    : {}),
        },
        signal,
    );

    let snapshotKey: string | undefined;
    if (prefs.keepHistory) {
        onProgress?.("正在生成云端历史版本快照…");
        snapshotKey = await writeHistorySnapshotAndPrune(driver, envelope, prefs.maxSnapshots, signal);
    }

    await updateCloudCatalog(
        driver,
        {
            projectId,
            title: localDoc.title || "未命名画布",
            updatedAt: localDoc.updatedAt,
            syncedAt,
            nodeCount: localDoc.nodes.length,
            connectionCount: localDoc.connections.length,
            byteSize,
            contentHash: localHash,
        },
        signal,
    );

    await writeLocalSyncRecord({
        projectId,
        lastSyncedHash: localHash,
        lastSyncedAt: syncedAt,
        remoteUpdatedAt: localDoc.updatedAt,
    });

    return {
        status: "pushed",
        projectId,
        contentHash: localHash,
        syncedAt,
        snapshotKey,
    };
}

export async function listCloudProjects(options?: {
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    signal?: AbortSignal;
}): Promise<CloudProjectSummary[]> {
    const prefs = options?.prefs ?? (await loadCloudSyncPreferences());
    const driver = options?.driver ?? createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs), options?.driverEnv);
    const signal = options?.signal;

    const byId = new Map<string, CloudProjectSummary>();
    const catalogObj = await driver.getObject("catalog.json", signal).catch(() => null);
    if (catalogObj) {
        try {
            const parsed = JSON.parse(catalogObj.text()) as { projects?: CloudProjectSummary[] };
            for (const item of parsed.projects ?? []) {
                if (item?.projectId) byId.set(item.projectId, item);
            }
        } catch {
            // Fall through to object scan.
        }
    }

    const objects = (await driver.listObjects("projects", signal)).map((entry) => ({
        ...entry,
        key: entry.key.replace(/\\+/g, "/"),
    }));
    const latestFiles = objects.filter((entry) => /^projects\/[^/]+\/latest\.json$/.test(entry.key));
    for (const file of latestFiles) {
        const projectId = file.key.split("/")[1];
        if (!projectId || byId.has(projectId)) continue;
        const downloaded = await driver.getObject(file.key, signal).catch(() => null);
        if (!downloaded) continue;
        try {
            const env = parseCloudEnvelope(downloaded.text());
            byId.set(projectId, {
                projectId,
                title: env.title || "未命名画布",
                updatedAt: env.updatedAt,
                syncedAt: env.syncedAt,
                nodeCount: env.nodeCount,
                connectionCount: env.connectionCount,
                byteSize: file.size || downloaded.bytes.byteLength,
                contentHash: env.contentHash,
            });
        } catch {
            // Skip malformed object.
        }
    }

    const validIds = new Set(latestFiles.map((f) => f.key.split("/")[1]));
    const list = [...byId.values()].filter((item) => !latestFiles.length || validIds.has(item.projectId));
    return list.sort((a, b) => Date.parse(b.syncedAt || b.updatedAt) - Date.parse(a.syncedAt || a.updatedAt));
}

export async function pullCloudProject(options: {
    projectId: string;
    asNewCopy?: boolean;
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    signal?: AbortSignal;
    onProgress?: (stage: string) => void;
}): Promise<{ projectId: string; backupProjectId?: string; contentHash: string }> {
    const prefs = options.prefs ?? (await loadCloudSyncPreferences());
    const driver = options.driver ?? createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs), options.driverEnv);
    const { projectId, asNewCopy = false, signal, onProgress } = options;

    onProgress?.("正在下载云端画布数据…");
    const remoteObj = await driver.getObject(`projects/${projectId}/latest.json`, signal);
    if (!remoteObj) throw new CloudDriverError("云端不存在该画布记录。", "NOT_FOUND");
    const env = parseCloudEnvelope(remoteObj.text());

    let backupProjectId: string | undefined;
    if (!asNewCopy) {
        const localRaw = readLocalProjectSnapshot(projectId);
        if (localRaw) {
            const knownSecrets = await collectRuntimeSecrets(prefs);
            const localClean = sanitizeCanvasDocumentForCloud(localRaw, knownSecrets);
            const localHash = await computeCanvasContentHash(localClean);
            const records = await readLocalSyncRecords();
            const baseHash = records[projectId]?.lastSyncedHash;
            if (localHash !== env.contentHash && localHash !== baseHash) {
                onProgress?.("本地存在未同步修改，正在自动创建本地保护副本…");
                backupProjectId = await createLocalBackupCopy(localClean, "拉取前保护备份");
            }
        }
    }

    await restoreIncomingAttachments(driver, env.attachments, signal, onProgress);
    const targetId = await applyDocumentToWorkspace(
        env.document,
        asNewCopy ? `${env.title || "云端画布"}（云端导入）` : undefined,
    );

    if (!asNewCopy) {
        await writeLocalSyncRecord({
            projectId: targetId,
            lastSyncedHash: env.contentHash,
            lastSyncedAt: new Date().toISOString(),
            remoteUpdatedAt: env.updatedAt,
        });
    }
    return { projectId: targetId, backupProjectId, contentHash: env.contentHash };
}

export async function listProjectSnapshots(options: {
    projectId: string;
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    signal?: AbortSignal;
}): Promise<CloudHistorySnapshot[]> {
    const prefs = options.prefs ?? (await loadCloudSyncPreferences());
    const driver = options.driver ?? createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs), options.driverEnv);
    const entries = await driver.listObjects(`projects/${options.projectId}/history`, options.signal);
    return entries
        .map((entry) => parseSnapshotMetaFromKey(options.projectId, entry.key, entry.size, entry.lastModified))
        .filter((item): item is CloudHistorySnapshot => item !== null)
        .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt) || b.key.localeCompare(a.key));
}

export async function rollbackToCloudSnapshot(options: {
    projectId: string;
    snapshotKey: string;
    createLocalBackup?: boolean;
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    signal?: AbortSignal;
    onProgress?: (stage: string) => void;
}): Promise<{
    projectId: string;
    restoredHash: string;
    localBackupProjectId?: string;
    cloudGuardSnapshotKey?: string;
}> {
    const { projectId, snapshotKey, createLocalBackup = true, signal, onProgress } = options;
    await useCanvasStore.getState().flush(projectId).catch(() => {});

    const prefs = options.prefs ?? (await loadCloudSyncPreferences());
    const driver = options.driver ?? createCloudStorageDriver(resolveEffectiveEndpointConfig(prefs), options.driverEnv);
    const knownSecrets = await collectRuntimeSecrets(prefs);

    onProgress?.("正在读取并校验目标历史快照…");
    const snapshotObj = await driver.getObject(snapshotKey, signal);
    if (!snapshotObj) throw new CloudDriverError("找不到指定的云端历史版本快照。", "NOT_FOUND");
    const targetEnvelope = parseCloudEnvelope(snapshotObj.text());
    if (targetEnvelope.projectId !== projectId) {
        throw new CloudDriverError("历史版本所属画布 ID 与目标画布不一致，已拒绝回滚。", "REQUEST_FAILED");
    }

    let localBackupProjectId: string | undefined;
    let cloudGuardSnapshotKey: string | undefined;

    const currentRaw = readLocalProjectSnapshot(projectId);
    if (currentRaw) {
        const currentClean = sanitizeCanvasDocumentForCloud(currentRaw, knownSecrets);
        const currentHash = await computeCanvasContentHash(currentClean);
        if (currentHash !== targetEnvelope.contentHash) {
            onProgress?.("正在自动保存回滚前保护副本（防止误回滚丢稿）…");
            if (createLocalBackup && currentClean.nodes.length > 0) {
                localBackupProjectId = await createLocalBackupCopy(currentClean, "回滚前保护备份");
            }
            const guardAttachments = await syncOutgoingAttachments(driver, currentClean, signal).catch(() => []);
            const guardEnvelope: CloudCanvasEnvelope = {
                app: "infinite-canvas-cloud",
                version: 1,
                projectId,
                title: currentClean.title,
                updatedAt: currentClean.updatedAt,
                syncedAt: new Date().toISOString(),
                contentHash: currentHash,
                nodeCount: currentClean.nodes.length,
                connectionCount: currentClean.connections.length,
                reason: "pre-rollback-guard",
                document: currentClean,
                attachments: guardAttachments,
            };
            cloudGuardSnapshotKey = await writeHistorySnapshotAndPrune(
                driver,
                guardEnvelope,
                Math.max(prefs.maxSnapshots, 2),
                signal,
            ).catch(() => undefined);
        }
    }

    onProgress?.("正在恢复历史版本素材与画布节点…");
    await restoreIncomingAttachments(driver, targetEnvelope.attachments, signal, onProgress);
    const restoredDoc: CanvasDocument = {
        ...targetEnvelope.document,
        updatedAt: new Date().toISOString(),
    };
    await applyDocumentToWorkspace(restoredDoc);

    const syncedAt = new Date().toISOString();
    const restoredHash = await computeCanvasContentHash(restoredDoc);
    const updatedLatest: CloudCanvasEnvelope = {
        ...targetEnvelope,
        updatedAt: restoredDoc.updatedAt,
        syncedAt,
        contentHash: restoredHash,
        document: restoredDoc,
    };
    await driver
        .putObject(`projects/${projectId}/latest.json`, JSON.stringify(updatedLatest), {
            contentType: "application/json; charset=utf-8",
        }, signal)
        .catch(() => {});

    await writeLocalSyncRecord({
        projectId,
        lastSyncedHash: restoredHash,
        lastSyncedAt: syncedAt,
        remoteUpdatedAt: restoredDoc.updatedAt,
    });

    return {
        projectId,
        restoredHash,
        localBackupProjectId,
        cloudGuardSnapshotKey,
    };
}

type CloudSyncRuntimeState = {
    initialized: boolean;
    dialogOpen: boolean;
    activeTab: "sync" | "history" | "share" | "settings";
    preferences: CloudSyncPreferences;
    autoStatus: "idle" | "pending" | "syncing" | "synced" | "conflict" | "error";
    lastAutoSyncedAt: string;
    lastAutoError: string;
    pendingConflict: CloudSyncConflictInfo | null;
    openDialog: (tab?: "sync" | "history" | "share" | "settings") => void;
    closeDialog: () => void;
    clearConflict: () => void;
};

export const useCloudSyncStore = create<CloudSyncRuntimeState>((set) => ({
    initialized: false,
    dialogOpen: false,
    activeTab: "sync",
    preferences: defaultCloudSyncPreferences,
    autoStatus: "idle",
    lastAutoSyncedAt: "",
    lastAutoError: "",
    pendingConflict: null,
    openDialog: (tab = "sync") => set({ dialogOpen: true, activeTab: tab }),
    closeDialog: () => set({ dialogOpen: false }),
    clearConflict: () => set({ pendingConflict: null, autoStatus: "idle" }),
}));

const autoTimers = new Map<string, ReturnType<typeof setTimeout>>();
let saveUnsubscribe: (() => void) | null = null;
let autoAbort: AbortController | null = null;

function clearAllAutoTimers() {
    for (const timer of autoTimers.values()) clearTimeout(timer);
    autoTimers.clear();
}

export function stopAutoCloudBackup() {
    clearAllAutoTimers();
    autoAbort?.abort();
    autoAbort = null;
    saveUnsubscribe?.();
    saveUnsubscribe = null;
}

function syncAutoBackupSubscription() {
    const { preferences } = useCloudSyncStore.getState();
    if (!preferences.autoBackupEnabled || !isCloudEndpointConfigured(preferences)) {
        stopAutoCloudBackup();
        if (useCloudSyncStore.getState().autoStatus === "pending") {
            useCloudSyncStore.setState({ autoStatus: "idle" });
        }
        return;
    }
    if (saveUnsubscribe) return;
    autoAbort = new AbortController();
    const signal = autoAbort.signal;

    saveUnsubscribe = useCanvasStore.getState().subscribeSaves((receipt) => {
        if (signal.aborted || receipt.status !== "saved" || !receipt.snapshot) return;
        const currentPrefs = useCloudSyncStore.getState().preferences;
        if (!currentPrefs.autoBackupEnabled || !isCloudEndpointConfigured(currentPrefs)) return;

        const projectId = receipt.projectId;
        const existing = autoTimers.get(projectId);
        if (existing) clearTimeout(existing);
        useCloudSyncStore.setState({ autoStatus: "pending", lastAutoError: "" });

        const delayMs = Math.max(10, currentPrefs.autoBackupDebounceSec) * 1000;
        const timer = setTimeout(() => {
            autoTimers.delete(projectId);
            if (signal.aborted) return;
            useCloudSyncStore.setState({ autoStatus: "syncing" });
            void syncProjectWithCloud({
                projectId,
                prefs: useCloudSyncStore.getState().preferences,
                strategy: "check",
                reason: "auto",
                signal,
            })
                .then((res) => {
                    if (signal.aborted) return;
                    if (res.status === "conflict") {
                        useCloudSyncStore.setState({
                            autoStatus: "conflict",
                            pendingConflict: res.conflict,
                            lastAutoError: `检测到「${res.conflict.title}」在云端有其他设备的新修改，已暂停自动覆盖。`,
                        });
                    } else {
                        useCloudSyncStore.setState({
                            autoStatus: "synced",
                            lastAutoSyncedAt: res.syncedAt,
                            lastAutoError: "",
                            pendingConflict: null,
                        });
                    }
                })
                .catch((error) => {
                    if (signal.aborted) return;
                    useCloudSyncStore.setState({
                        autoStatus: "error",
                        lastAutoError: error instanceof Error ? error.message : "自动云备份未完成",
                    });
                });
        }, delayMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        autoTimers.set(projectId, timer);
    });
}

let bootPromise: Promise<void> | null = null;
export function initializeCloudSyncRuntime(): Promise<void> {
    return (bootPromise ??= (async () => {
        const prefs = await loadCloudSyncPreferences();
        useCloudSyncStore.setState({ initialized: true, preferences: prefs });
        syncAutoBackupSubscription();
    })().catch(() => {
        bootPromise = null;
    }));
}
