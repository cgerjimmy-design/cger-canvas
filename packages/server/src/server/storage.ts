import express, { type Express, type Request, type Response } from "express";
import type { FileHandle } from "node:fs/promises";
import { z } from "zod";
import type { WebSocket } from "ws";
import { pluginSyncSnapshotSchema } from "@infinite-canvas/shared/sync-data";
import type { ArchiveThread } from "@infinite-canvas/shared/chat";
import { spawn } from "node:child_process";
import path from "node:path";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { archiveResourceSchema, decodeArchiveInstall } from "@infinite-canvas/shared/work-archive";
import { chatSyncRecordSchema, projectDeletionSchema, StorageError, storageWriteSchema, workSyncRecordSchema } from "@infinite-canvas/shared/storage-data";
import { publicStorageCollections, type FsStorage } from "../storage/fs-storage.js";

const syncWriteSchema = z.object({ expected: z.string().regex(/^[a-f0-9]{64}$/).nullable(), next: pluginSyncSnapshotSchema, clientId: z.string() }).strict();
const workSyncWriteSchema = syncWriteSchema.extend({ next: workSyncRecordSchema });
const chatSyncWriteSchema = syncWriteSchema.extend({ next: chatSyncRecordSchema });
const chatDeletionSchema = z.object({ next: chatSyncRecordSchema, clientId: z.string() }).strict();

const MAX_ARCHIVE_INSTALL_BYTES = 512 * 1024 * 1024; // 512 MiB
const MAX_ASSET_UPLOAD_BYTES = 1024 * 1024 * 1024; // 1 GiB
const SAFE_INLINE_MEDIA_MIME = /^(?:image\/(?:png|jpeg|webp|gif|avif|bmp)|video\/(?:mp4|webm|quicktime|ogg)|audio\/(?:mpeg|wav|x-wav|wave|ogg|mp4|x-m4a|webm|opus|aac|flac))$/i;

class PayloadTooLargeError extends Error {
    readonly type = "entity.too.large";
    constructor() {
        super("Payload too large");
    }
}

export type ParsedByteRange =
    | { kind: "full" }
    | { kind: "partial"; start: number; end: number }
    | { kind: "unsatisfiable" };

/** 解析 RFC 9110 §14.1.2 单段字节 Range 请求头。 */
export function parseByteRange(rangeHeader: string | undefined, totalSize: number): ParsedByteRange {
    if (!rangeHeader || !/^bytes=/i.test(rangeHeader)) return { kind: "full" };
    const spec = rangeHeader.slice(6).trim();
    // 多段 multipart/byteranges 在 <video>/<audio> 场景不使用，按规范回退完整响应或拒绝空语法
    if (!spec || spec.includes(",")) {
        return spec.includes(",") ? { kind: "full" } : { kind: "unsatisfiable" };
    }
    const match = /^(\d*)-(\d*)$/.exec(spec);
    if (!match || (match[1] === "" && match[2] === "")) return { kind: "unsatisfiable" };
    if (totalSize <= 0) return { kind: "unsatisfiable" };

    if (match[1] === "") {
        const suffixLength = Number(match[2]);
        if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0) return { kind: "unsatisfiable" };
        const start = Math.max(0, totalSize - suffixLength);
        return { kind: "partial", start, end: totalSize - 1 };
    }

    const start = Number(match[1]);
    const requestedEnd = match[2] === "" ? totalSize - 1 : Number(match[2]);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(requestedEnd) || start < 0 || start >= totalSize || requestedEnd < start) {
        return { kind: "unsatisfiable" };
    }
    return { kind: "partial", start, end: Math.min(requestedEnd, totalSize - 1) };
}

async function readBoundedBuffer(req: Request, maxBytes: number): Promise<Buffer> {
    const declared = Number(req.headers["content-length"]);
    if (Number.isFinite(declared) && declared > maxBytes) throw new PayloadTooLargeError();
    const chunks: Buffer[] = [];
    let total = 0;
    for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        total += buf.byteLength;
        if (total > maxBytes) throw new PayloadTooLargeError();
        chunks.push(buf);
    }
    return Buffer.concat(chunks, total);
}

function createBoundedPassThrough(maxBytes: number) {
    let total = 0;
    return new Transform({
        transform(chunk: Buffer, _encoding, callback) {
            total += chunk.byteLength;
            if (total > maxBytes) callback(new PayloadTooLargeError());
            else callback(null, chunk);
        },
    });
}

async function sendAsset(req: Request, res: Response, asset: { handle: FileHandle; mime: string; size: number }) {
    try {
        if (res.destroyed) return;
        const safeInline = SAFE_INLINE_MEDIA_MIME.test(asset.mime);
        res.setHeader("Content-Type", asset.mime);
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Cache-Control", "private, no-store");
        res.setHeader("Accept-Ranges", "bytes");
        // 强制沙盒 CSP；对 SVG/HTML/XML/未知二进制继续强制 attachment，彻底阻断同源存储型 XSS。
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'; img-src 'self'; media-src 'self'");
        res.setHeader("Content-Disposition", safeInline ? "inline" : "attachment");

        const range = parseByteRange(req.headers.range, asset.size);
        if (range.kind === "unsatisfiable") {
            res.status(416);
            res.setHeader("Content-Range", `bytes */${asset.size}`);
            res.setHeader("Content-Length", "0");
            res.end();
            return;
        }

        const start = range.kind === "partial" ? range.start : 0;
        const end = range.kind === "partial" ? range.end : asset.size - 1;
        const contentLength = range.kind === "partial" ? end - start + 1 : asset.size;

        if (range.kind === "partial") {
            res.status(206);
            res.setHeader("Content-Range", `bytes ${start}-${end}/${asset.size}`);
        } else {
            res.status(200);
        }
        res.setHeader("Content-Length", String(contentLength));

        if (req.method === "HEAD" || contentLength === 0) {
            res.end();
            return;
        }
        await pipeline(asset.handle.createReadStream({ start, end, autoClose: false }), res);
    } catch (error) {
        if (!res.destroyed && !res.writableEnded) throw error;
    } finally {
        await asset.handle.close().catch(() => undefined);
    }
}

function assetCollection(collection: string) {
    if (!["images", "previews", "media"].includes(collection) && !collection.startsWith("plugin-files:")) throw new StorageError("STORAGE_INVALID");
    return collection;
}

export function mountStorage(app: Express, storage: FsStorage) {
    app.post("/api/archive/install", async (req, res) => {
        const clientId = req.headers["x-canvas-client-id"];
        if (typeof clientId !== "string") throw new StorageError("STORAGE_INVALID");
        const bytes = await readBoundedBuffer(req, MAX_ARCHIVE_INSTALL_BYTES);
        const install = decodeArchiveInstall(bytes);
        await storage.installArchive(install, clientId);
        res.json({ ok: true });
    });
    app.get("/api/storage-inspection", async (_req, res) => {
        res.json(await storage.inspectUsage());
    });
    app.get("/api/storage-inspection/references", async (req, res) => {
        const parsed = archiveResourceSchema.safeParse(req.query);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        const controller = new AbortController();
        const close = () => controller.abort();
        res.once("close", close);
        try {
            const references = await storage.inspectReferences(parsed.data, controller.signal);
            if (!controller.signal.aborted) res.json(references);
        } catch (error) {
            if (!controller.signal.aborted) throw error;
        } finally { res.off("close", close); }
    });
    app.get("/api/storage-inspection/images/:key/preview", async (req, res) => {
        const preview = await storage.inspectImagePreview(req.params.key);
        res.setHeader("Cache-Control", "private, no-store");
        if (!preview) return void res.status(204).end();
        await sendAsset(req, res, preview);
    });
    app.post("/api/storage-inspection/cleanup", async (_req, res) => {
        res.json(await storage.cleanup());
    });
    app.post("/api/storage-inspection/open-folder", (_req, res) => {
        const command = process.platform === "darwin"
            ? "open"
            : process.platform === "win32"
                ? path.win32.join(process.env.SystemRoot || process.env.WINDIR || "C:\\Windows", "explorer.exe")
                : "xdg-open";
        const child = spawn(command, [storage.directory], { detached: true, stdio: "ignore", windowsHide: true });
        child.on("error", () => undefined);
        child.unref();
        res.status(204).end();
    });
    app.get("/api/storage-inspection/:collection", async (req, res) => {
        res.json(await storage.inspectEntries(req.params.collection));
    });
    app.use("/api/storage/:collection", (req, _res, next) => {
        if (!publicStorageCollections.some((name) => name === req.params.collection) && !req.params.collection.startsWith("plugin:") && !req.params.collection.startsWith("plugin-files:")) throw new StorageError("STORAGE_INVALID");
        next();
    });
    app.get("/api/storage/:collection", async (req, res) => {
        res.json(await storage.list(req.params.collection));
    });
    app.get("/api/storage/:collection/:key", async (req, res) => {
        res.json(await storage.read(req.params.collection, req.params.key));
    });
    app.patch("/api/storage/library/state", express.json({ limit: "30mb" }), async (req, res) => {
        const clientId = req.get("x-canvas-client-id");
        if (typeof clientId !== "string") throw new StorageError("STORAGE_INVALID");
        await storage.editAssetLibrary(req.body, clientId);
        res.status(204).end();
    });
    app.post("/api/storage/works/:key", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = storageWriteSchema.safeParse(req.body);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        res.json(await storage.createWork(req.params.key, parsed.data.value, parsed.data.clientId));
    });
    app.post("/api/storage/works/:key/sync", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = workSyncWriteSchema.safeParse(req.body);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        const { expected, next, clientId } = parsed.data;
        res.json(await storage.compareWorkSync(req.params.key, expected, next, clientId));
    });
    app.post("/api/storage/chats/:key/sync", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = chatSyncWriteSchema.safeParse(req.body);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        const { expected, next, clientId } = parsed.data;
        res.json(Boolean(await storage.writeChat(req.params.key, next, clientId, expected)));
    });
    app.post("/api/storage/chats/:key/delete", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = chatDeletionSchema.safeParse(req.body);
        if (!parsed.success || parsed.data.next.thread !== null) throw new StorageError("STORAGE_INVALID");
        res.json(await storage.writeChat(req.params.key, parsed.data.next, parsed.data.clientId));
    });
    app.post("/api/storage/:collection/:domainId/sync", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = syncWriteSchema.safeParse(req.body);
        if (!req.params.collection.startsWith("plugin:") || !parsed.success) throw new StorageError("STORAGE_INVALID");
        const { expected, next, clientId } = parsed.data;
        res.json(await storage.comparePluginSyncData(req.params.collection.slice("plugin:".length), req.params.domainId, expected, next, clientId));
    });
    app.put("/api/storage/:collection/:key", express.json({ limit: "30mb" }), async (req, res) => {
        const parsed = storageWriteSchema.extend({ deletion: projectDeletionSchema.optional() }).safeParse(req.body);
        if (!parsed.success) throw new StorageError("STORAGE_INVALID");
        const { value, clientId, deletion } = parsed.data;
        if (deletion && (req.params.collection !== "projects" || value !== null)) throw new StorageError("STORAGE_INVALID");
        const record = deletion ? await storage.deleteProject(req.params.key, deletion, clientId)
            : await storage.save(req.params.collection, req.params.key, value, clientId);
        if (req.params.collection === "chats" && value !== null && req.get("prefer") === "return=minimal") {
            res.set("x-canvas-updated-at", (record.value as ArchiveThread).updatedAt).status(204).end();
        } else res.json(record);
    });
    app.delete("/api/storage/:collection/:key", async (req, res) => {
        const clientId = req.get("x-canvas-client-id");
        if (typeof clientId !== "string") throw new StorageError("STORAGE_INVALID");
        res.json(await storage.save(req.params.collection, req.params.key, null, clientId));
    });
    app.get("/api/assets/:collection/:key", async (req, res) => {
        const asset = await storage.openAsset(assetCollection(req.params.collection), req.params.key);
        if (!asset) return void res.sendStatus(404);
        await sendAsset(req, res, asset);
    });
    app.put("/api/assets/:collection/:key", async (req, res) => {
        const clientId = req.headers["x-canvas-client-id"];
        if (typeof clientId !== "string") throw new StorageError("STORAGE_INVALID");
        const declaredLength = Number(req.headers["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_ASSET_UPLOAD_BYTES) throw new PayloadTooLargeError();
        const mime = req.headers["content-type"] ?? "application/octet-stream";
        const bounded = req.pipe(createBoundedPassThrough(MAX_ASSET_UPLOAD_BYTES));
        req.on("error", (err) => bounded.destroy(err));
        await storage.saveAsset(assetCollection(req.params.collection), req.params.key, bounded, mime, clientId);
        res.json({ key: req.params.key, value: { mime: mime.split(";")[0]?.trim().toLowerCase() || "application/octet-stream" } });
    });
    app.delete("/api/assets/:collection/:key", async (req, res) => {
        const clientId = req.headers["x-canvas-client-id"];
        if (typeof clientId !== "string") throw new StorageError("STORAGE_INVALID");
        await storage.removeAsset(assetCollection(req.params.collection), req.params.key, clientId);
        res.status(204).end();
    });
}

export function watchStorage(socket: WebSocket, storage: FsStorage) {
    socket.send(JSON.stringify({ type: "ready", data: {} }));
    const unsubscribe = storage.subscribe((event) => {
        if (publicStorageCollections.some((name) => name === event.collection) || event.collection.startsWith("plugin:") || event.collection.startsWith("plugin-files:")) socket.send(JSON.stringify({ type: "change", data: event }));
    });
    socket.on("close", unsubscribe);
}
