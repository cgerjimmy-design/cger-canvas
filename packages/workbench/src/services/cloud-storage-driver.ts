import {
    buildS3PublicReadUrl,
    buildS3Url,
    canonicalizeQuery,
    detectS3Vendor,
    diagnoseCloudStorageError,
    encodeRfc3986,
    normalizeEtagInfo,
    normalizeObjectKeySegments,
    parseS3ErrorXml,
    parseS3ListObjectsV2,
    parseWebdavMultistatus,
    presignAwsV4Url,
    redactSecrets,
    signAwsV4,
    toPayloadBytes,
    type S3VendorKind,
} from "@infinite-canvas/plugin-sdk";
import { bucketFetch, directBucket } from "./bucket-transport";
import { network } from "./network/runtime";

export type CloudS3Settings = {
    provider?: "s3" | "oss";
    endpoint: string;
    region: string;
    bucket: string;
    prefix: string;
    accessKeyId: string;
    secretAccessKey: string;
    securityToken?: string;
    publicBaseUrl?: string;
    forcePathStyle: boolean;
    signedRead?: boolean;
    expiresSeconds?: string;
};

export type CloudWebdavSettings = {
    url: string;
    directory: string;
    username: string;
    password: string;
};

export type CloudEndpointConfig =
    | ({ engine: "s3" } & CloudS3Settings)
    | ({ engine: "webdav" } & CloudWebdavSettings);

export type CloudObjectMeta = {
    key: string;
    size: number;
    lastModified: string;
    etag: string;
    isDirectory?: boolean;
};

export type CloudReadResult = {
    bytes: Uint8Array;
    text: () => string;
    etag: string;
    weakEtag: boolean;
    lastModified: string;
    contentType: string;
};

export type CloudPutOptions = {
    contentType?: string;
    ifMatch?: string;
    ifNoneMatch?: string;
    cacheControl?: string;
    contentDisposition?: string;
    includePrefix?: boolean;
};

export type CloudConnectionTestResult = {
    ok: true;
    engine: "s3" | "webdav";
    transportMode: "local-proxy" | "native-bridge" | "direct-fetch";
    latencyMs: number;
    objectCount: number;
    message: string;
};

export class CloudDriverError extends Error {
    constructor(
        message: string,
        readonly code:
            | "CONFLICT"
            | "AUTH"
            | "NOT_FOUND"
            | "CORS_OR_NETWORK"
            | "REDIRECT"
            | "CONFIG"
            | "BLOCKED_HOST"
            | "REQUEST_FAILED",
        readonly status?: number,
    ) {
        super(message);
        this.name = "CloudDriverError";
    }
}

export type CloudStorageDriver = {
    readonly engine: "s3" | "webdav";
    readonly transportMode: "local-proxy" | "native-bridge" | "direct-fetch";
    testConnection(signal?: AbortSignal): Promise<CloudConnectionTestResult>;
    getObject(key: string, signal?: AbortSignal): Promise<CloudReadResult | null>;
    putObject(
        key: string,
        body: Uint8Array | ArrayBuffer | string | Blob,
        options?: CloudPutOptions,
        signal?: AbortSignal,
    ): Promise<{ etag: string; url: string }>;
    deleteObject(key: string, signal?: AbortSignal): Promise<void>;
    listObjects(subPrefix?: string, signal?: AbortSignal): Promise<CloudObjectMeta[]>;
    resolveShareUrl?(key: string, options?: { includePrefix?: boolean; expiresSeconds?: number; now?: Date }): Promise<string>;
};

export type CloudFetchFn = (url: string, init: RequestInit) => Promise<Response>;

export type CloudDriverEnvironment = {
    fetchFn?: CloudFetchFn;
    mapSyncUrl?: (targetUrl: string) => { url: string; mode: "local-proxy" | "native-bridge" | "direct-fetch"; sameOriginCredentials: boolean };
    timeoutBaseMs?: number;
};

const decoder = new TextDecoder();

function defaultMapSyncUrl(targetUrl: string): {
    url: string;
    mode: "local-proxy" | "native-bridge" | "direct-fetch";
    sameOriginCredentials: boolean;
} {
    if (directBucket(targetUrl)) {
        return { url: targetUrl, mode: "native-bridge", sameOriginCredentials: false };
    }
    const mapped = network.url(targetUrl, "sync");
    if (mapped !== targetUrl) {
        return { url: mapped, mode: "local-proxy", sameOriginCredentials: network.kind === "server" };
    }
    return { url: targetUrl, mode: "direct-fetch", sameOriginCredentials: false };
}

async function withRequestTimeout<T>(
    caller: AbortSignal | undefined,
    timeoutMs: number,
    run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
    caller?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(new Error("请求超时")), timeoutMs);
    const combined = caller ? AbortSignal.any([caller, controller.signal]) : controller.signal;
    try {
        const value = await run(combined);
        caller?.throwIfAborted();
        return value;
    } catch (error) {
        caller?.throwIfAborted();
        if (controller.signal.aborted) {
            throw new Error("请求超时");
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

function classifyErrorCode(status: number | undefined, upstreamCode: string): CloudDriverError["code"] {
    if (upstreamCode === "NETWORK_ADDRESS_BLOCKED") return "BLOCKED_HOST";
    if (status === 412 || upstreamCode === "PreconditionFailed") return "CONFLICT";
    if (status && status >= 300 && status < 400) return "REDIRECT";
    if (
        status === 401 ||
        status === 403 ||
        ["InvalidAccessKeyId", "InvalidSecretId", "SignatureDoesNotMatch", "AccessDenied", "InvalidToken", "ExpiredToken"].includes(upstreamCode)
    ) {
        return "AUTH";
    }
    if (status === 404 || upstreamCode === "NoSuchBucket" || upstreamCode === "NoSuchKey") return "NOT_FOUND";
    if (!status) return "CORS_OR_NETWORK";
    return "REQUEST_FAILED";
}

function transportLabel(mode: "local-proxy" | "native-bridge" | "direct-fetch"): string {
    if (mode === "local-proxy") return "本地免 CORS 安全代理";
    if (mode === "native-bridge") return "桌面原生存储桥接";
    return "浏览器直连";
}

export function createCloudStorageDriver(config: CloudEndpointConfig, env?: CloudDriverEnvironment): CloudStorageDriver {
    const sendFetch: CloudFetchFn = env?.fetchFn ?? ((url, init) => bucketFetch(url, init));
    const mapUrl = env?.mapSyncUrl ?? defaultMapSyncUrl;
    const baseTimeout = env?.timeoutBaseMs ?? 45_000;

    if (config.engine === "s3") {
        return createS3Driver(config, sendFetch, mapUrl, baseTimeout);
    }
    return createWebdavDriver(config, sendFetch, mapUrl, baseTimeout);
}

function createS3Driver(
    config: { engine: "s3" } & CloudS3Settings,
    sendFetch: CloudFetchFn,
    mapUrl: NonNullable<CloudDriverEnvironment["mapSyncUrl"]>,
    baseTimeout: number,
): CloudStorageDriver {
    const knownSecrets = [config.secretAccessKey, config.securityToken];
    const vendor: S3VendorKind = detectS3Vendor(config.endpoint, config.provider);

    let sampleMode: "local-proxy" | "native-bridge" | "direct-fetch" = "direct-fetch";
    try {
        const probeTarget = buildS3Url(config, "").url.href;
        sampleMode = mapUrl(probeTarget).mode;
    } catch {
        sampleMode = network.kind === "server" ? "local-proxy" : "direct-fetch";
    }

    function credentialsFor(region: string) {
        const accessKeyId = config.accessKeyId.trim();
        const secretAccessKey = config.secretAccessKey.trim();
        if (!accessKeyId || !secretAccessKey) {
            throw new CloudDriverError(
                diagnoseCloudStorageError({ engine: "s3", errorCode: "CLOUD_STORAGE_CREDENTIALS_REQUIRED", knownSecrets }),
                "CONFIG",
            );
        }
        return {
            accessKeyId,
            secretAccessKey,
            securityToken: config.securityToken?.trim() || undefined,
            region,
            service: "s3",
        };
    }

    function wrapConfigError(error: unknown): never {
        if (error instanceof CloudDriverError) throw error;
        const code = error instanceof Error ? error.message : "CLOUD_STORAGE_ENDPOINT_INVALID";
        throw new CloudDriverError(
            diagnoseCloudStorageError({
                engine: "s3",
                errorCode: code.startsWith("CLOUD_STORAGE_") ? code : undefined,
                errorMessage: code.startsWith("CLOUD_STORAGE_") ? undefined : code,
                vendor,
                knownSecrets,
            }),
            "CONFIG",
        );
    }

    async function s3Request(input: {
        objectKey?: string;
        includePrefix?: boolean;
        method: string;
        query?: Record<string, string | undefined>;
        headers?: Record<string, string | undefined>;
        body?: Uint8Array | ArrayBuffer | string | Blob;
        signal?: AbortSignal;
    }): Promise<Response> {
        let resolved: ReturnType<typeof buildS3Url>;
        try {
            resolved = buildS3Url(config, input.objectKey ?? "", { includePrefix: input.includePrefix !== false });
        } catch (error) {
            wrapConfigError(error);
        }
        const bytes = input.body !== undefined ? await toPayloadBytes(input.body) : undefined;
        let signed;
        try {
            signed = await signAwsV4({
                url: resolved.url,
                method: input.method,
                query: input.query,
                headers: input.headers,
                body: bytes,
                credentials: credentialsFor(resolved.region),
            });
        } catch (error) {
            wrapConfigError(error);
        }

        const mapped = mapUrl(signed.url);
        const timeoutMs = baseTimeout + Math.ceil((bytes?.byteLength ?? 0) / 1048576) * 10_000;
        let response: Response;
        try {
            response = await withRequestTimeout(input.signal, timeoutMs, (signal) =>
                sendFetch(mapped.url, {
                    method: signed.method,
                    headers: signed.headers,
                    body: bytes ? new Blob([new Uint8Array(bytes)], { type: signed.headers["content-type"] || "application/octet-stream" }) : undefined,
                    signal,
                    cache: "no-store",
                    redirect: "manual",
                    credentials: mapped.sameOriginCredentials ? "same-origin" : "omit",
                }),
            );
        } catch (error) {
            input.signal?.throwIfAborted();
            const msg = diagnoseCloudStorageError({
                engine: "s3",
                viaProxy: mapped.mode !== "direct-fetch",
                vendor,
                networkError: error,
                knownSecrets,
            });
            throw new CloudDriverError(msg, "CORS_OR_NETWORK");
        }

        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
            await response.body?.cancel().catch(() => {});
            const msg = diagnoseCloudStorageError({
                engine: "s3",
                status: response.status || 301,
                errorCode: "PermanentRedirect",
                viaProxy: mapped.mode !== "direct-fetch",
                vendor,
                knownSecrets,
            });
            throw new CloudDriverError(msg, "REDIRECT", response.status || 301);
        }
        return response;
    }

    async function throwS3HttpError(response: Response): Promise<never> {
        const body = await response.text().catch(() => "");
        const parsed = parseS3ErrorXml(body);
        const upstreamCode = parsed?.code ?? "";
        const message = diagnoseCloudStorageError({
            engine: "s3",
            status: response.status,
            errorCode: upstreamCode,
            errorMessage: parsed?.message,
            viaProxy: sampleMode !== "direct-fetch",
            vendor,
            knownSecrets,
        });
        throw new CloudDriverError(message, classifyErrorCode(response.status, upstreamCode), response.status);
    }

    return {
        engine: "s3",
        get transportMode() {
            return sampleMode;
        },
        async testConnection(signal) {
            const started = Date.now();
            const probeName = `.cger-probe-${crypto.randomUUID()}.txt`;
            const probeText = `cger-cloud-check:${crypto.randomUUID()}`;
            const existing = await this.listObjects("", signal);
            await this.putObject(probeName, probeText, { contentType: "text/plain; charset=utf-8" }, signal);
            try {
                const readBack = await this.getObject(probeName, signal);
                if (!readBack || readBack.text() !== probeText) {
                    throw new CloudDriverError("写入探测文件成功，但回读内容不一致，请检查桶缓存或网关设置。", "REQUEST_FAILED");
                }
            } finally {
                await this.deleteObject(probeName, signal).catch(() => {});
            }
            const latencyMs = Math.max(1, Date.now() - started);
            return {
                ok: true,
                engine: "s3",
                transportMode: sampleMode,
                latencyMs,
                objectCount: existing.length,
                message: `连接成功（${transportLabel(sampleMode)} · 往返 ${latencyMs} ms · 读写与清理校验通过）`,
            };
        },
        async getObject(key, signal) {
            const response = await s3Request({ objectKey: key, method: "GET", signal });
            if (response.status === 404) {
                await response.body?.cancel().catch(() => {});
                return null;
            }
            if (!response.ok) await throwS3HttpError(response);
            const bytes = new Uint8Array(await response.arrayBuffer());
            const etagInfo = normalizeEtagInfo(response.headers.get("etag"));
            return {
                bytes,
                text: () => decoder.decode(bytes),
                etag: etagInfo.etag,
                weakEtag: etagInfo.weak,
                lastModified: response.headers.get("last-modified") ?? "",
                contentType: response.headers.get("content-type") ?? "application/octet-stream",
            };
        },
        async putObject(key, body, options, signal) {
            const includePrefix = options?.includePrefix !== false;
            const headers: Record<string, string | undefined> = {
                "content-type": options?.contentType || "application/octet-stream",
                "if-match": options?.ifMatch,
                "if-none-match": options?.ifNoneMatch,
                "cache-control": options?.cacheControl,
                "content-disposition": options?.contentDisposition,
            };
            let response = await s3Request({
                objectKey: key,
                includePrefix,
                method: "PUT",
                headers,
                body,
                signal,
            });
            if (!response.ok && response.status === 501 && (options?.ifMatch || options?.ifNoneMatch)) {
                await response.body?.cancel().catch(() => {});
                response = await s3Request({
                    objectKey: key,
                    includePrefix,
                    method: "PUT",
                    headers: {
                        "content-type": options?.contentType || "application/octet-stream",
                        "cache-control": options?.cacheControl,
                        "content-disposition": options?.contentDisposition,
                    },
                    body,
                    signal,
                });
            }
            if (!response.ok) await throwS3HttpError(response);
            const etag = normalizeEtagInfo(response.headers.get("etag")).etag;
            await response.body?.cancel().catch(() => {});
            const url = await this.resolveShareUrl!(key, { includePrefix });
            return { etag, url };
        },
        async deleteObject(key, signal) {
            const response = await s3Request({ objectKey: key, method: "DELETE", signal });
            if (response.status === 404 || response.status === 204 || response.ok) {
                await response.body?.cancel().catch(() => {});
                return;
            }
            await throwS3HttpError(response);
        },
        async listObjects(subPrefix = "", signal) {
            const basePrefixParts = normalizeObjectKeySegments(config.prefix ?? "");
            const subParts = subPrefix ? normalizeObjectKeySegments(subPrefix) : [];
            const fullPrefixParts = [...basePrefixParts, ...subParts];
            const fullPrefix = fullPrefixParts.length ? `${fullPrefixParts.join("/")}/` : "";
            const stripPrefix = basePrefixParts.length ? `${basePrefixParts.join("/")}/` : "";

            const items: CloudObjectMeta[] = [];
            let continuationToken: string | undefined;
            for (let page = 0; page < 20; page++) {
                const response = await s3Request({
                    objectKey: "",
                    includePrefix: false,
                    method: "GET",
                    query: {
                        "list-type": "2",
                        "max-keys": "1000",
                        ...(fullPrefix ? { prefix: fullPrefix } : {}),
                        ...(continuationToken ? { "continuation-token": continuationToken } : {}),
                    },
                    signal,
                });
                if (!response.ok) await throwS3HttpError(response);
                const xml = await response.text();
                const parsed = parseS3ListObjectsV2(xml);
                for (const entry of parsed.contents) {
                    const posixKey = entry.key.replace(/\\+/g, "/");
                    if (stripPrefix && !posixKey.startsWith(stripPrefix)) continue;
                    const relKey = stripPrefix ? posixKey.slice(stripPrefix.length) : posixKey;
                    if (!relKey || relKey.endsWith("/")) continue;
                    items.push({
                        key: relKey,
                        size: entry.size,
                        lastModified: entry.lastModified,
                        etag: entry.etag,
                    });
                }
                if (!parsed.isTruncated || !parsed.nextContinuationToken) break;
                continuationToken = parsed.nextContinuationToken;
            }
            return items;
        },
        async resolveShareUrl(key, options) {
            const includePrefix = options?.includePrefix !== false;
            try {
                if (config.signedRead) {
                    const resolved = buildS3Url(config, key, { includePrefix });
                    const rawExpires = options?.expiresSeconds ?? (Number.parseInt(config.expiresSeconds || "86400", 10) || 86400);
                    return await presignAwsV4Url({
                        url: resolved.url,
                        method: "GET",
                        expiresSeconds: rawExpires,
                        now: options?.now,
                        credentials: credentialsFor(resolved.region),
                    });
                }
                return buildS3PublicReadUrl(config, key, includePrefix);
            } catch (error) {
                wrapConfigError(error);
            }
        },
    };
}

function createWebdavDriver(
    config: { engine: "webdav" } & CloudWebdavSettings,
    sendFetch: CloudFetchFn,
    mapUrl: NonNullable<CloudDriverEnvironment["mapSyncUrl"]>,
    baseTimeout: number,
): CloudStorageDriver {
    const knownSecrets = [config.password];

    function parseRoot(): { baseOriginPath: string; basePathname: string; rootSegments: string[] } {
        const raw = config.url.trim();
        if (!raw || !URL.canParse(raw)) {
            throw new CloudDriverError(
                diagnoseCloudStorageError({ engine: "webdav", errorCode: "CLOUD_STORAGE_ENDPOINT_INVALID", knownSecrets }),
                "CONFIG",
            );
        }
        const parsed = new URL(raw);
        if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
            throw new CloudDriverError(
                diagnoseCloudStorageError({ engine: "webdav", errorCode: "CLOUD_STORAGE_ENDPOINT_INVALID", knownSecrets }),
                "CONFIG",
            );
        }
        let rootSegments: string[];
        try {
            rootSegments = normalizeObjectKeySegments(config.directory ?? "");
        } catch {
            throw new CloudDriverError(
                diagnoseCloudStorageError({ engine: "webdav", errorCode: "CLOUD_STORAGE_PATH_INVALID", knownSecrets }),
                "CONFIG",
            );
        }
        const basePathname = parsed.pathname.replace(/\/+$/, "");
        return {
            baseOriginPath: `${parsed.origin}${basePathname}`,
            basePathname,
            rootSegments,
        };
    }

    function authHeaders(extra?: Record<string, string | undefined>): Record<string, string> {
        const headers: Record<string, string> = {};
        if (config.username || config.password) {
            const bytes = new TextEncoder().encode(`${config.username}:${config.password}`);
            headers.authorization = `Basic ${btoa(Array.from(bytes, (b) => String.fromCharCode(b)).join(""))}`;
        }
        if (extra) {
            for (const [k, v] of Object.entries(extra)) {
                if (v !== undefined && v !== "") headers[k] = v;
            }
        }
        return headers;
    }

    let sampleMode: "local-proxy" | "native-bridge" | "direct-fetch" = network.kind === "server" ? "local-proxy" : "direct-fetch";
    try {
        const { baseOriginPath } = parseRoot();
        sampleMode = mapUrl(`${baseOriginPath}/`).mode;
    } catch {
        // Defer invalid config error until an actual operation is executed.
    }

    const ensuredDirs = new Set<string>();

    async function davFetch(
        segments: readonly string[],
        init: {
            method: string;
            headers?: Record<string, string | undefined>;
            body?: Uint8Array | ArrayBuffer | string | Blob;
            query?: Record<string, string>;
            trailingSlash?: boolean;
            signal?: AbortSignal;
        },
    ): Promise<Response> {
        const { baseOriginPath } = parseRoot();
        const encoded = segments.map(encodeRfc3986).join("/");
        const suffix = encoded ? `/${encoded}${init.trailingSlash ? "/" : ""}` : "/";
        const qs = init.query ? canonicalizeQuery(init.query) : "";
        const targetUrl = `${baseOriginPath}${suffix}${qs ? `?${qs}` : ""}`;
        const mapped = mapUrl(targetUrl);
        sampleMode = mapped.mode;

        const bytes = init.body !== undefined ? await toPayloadBytes(init.body) : undefined;
        const headers = authHeaders(init.headers);
        const timeoutMs = baseTimeout + Math.ceil((bytes?.byteLength ?? 0) / 1048576) * 10_000;

        let response: Response;
        try {
            response = await withRequestTimeout(init.signal, timeoutMs, (signal) =>
                sendFetch(mapped.url, {
                    method: init.method,
                    headers,
                    body: bytes ? new Blob([new Uint8Array(bytes)], { type: headers["content-type"] || "application/octet-stream" }) : undefined,
                    signal,
                    cache: "no-store",
                    redirect: "manual",
                    credentials: mapped.sameOriginCredentials ? "same-origin" : "omit",
                }),
            );
        } catch (error) {
            init.signal?.throwIfAborted();
            throw new CloudDriverError(
                diagnoseCloudStorageError({
                    engine: "webdav",
                    viaProxy: mapped.mode !== "direct-fetch",
                    networkError: error,
                    knownSecrets,
                }),
                "CORS_OR_NETWORK",
            );
        }

        if (response.type === "opaqueredirect" || (response.status >= 300 && response.status < 400 && response.status !== 304)) {
            await response.body?.cancel().catch(() => {});
            throw new CloudDriverError(
                "WebDAV 服务地址发生了重定向（HTTP " + (response.status || 301) + "），为防止认证凭据泄露已停止请求，请改填跳转后的最终完整地址。",
                "REDIRECT",
                response.status || 301,
            );
        }
        return response;
    }

    async function throwDavHttpError(response: Response): Promise<never> {
        const text = await response.text().catch(() => "");
        const parsed = parseS3ErrorXml(text);
        const code = parsed?.code ?? "";
        const message = diagnoseCloudStorageError({
            engine: "webdav",
            status: response.status,
            errorCode: code,
            errorMessage: redactSecrets(parsed?.message ?? "", knownSecrets),
            viaProxy: sampleMode !== "direct-fetch",
            knownSecrets,
        });
        throw new CloudDriverError(message, classifyErrorCode(response.status, code), response.status);
    }

    async function ensureDirRecursive(dirSegments: readonly string[], signal?: AbortSignal) {
        for (let i = 1; i <= dirSegments.length; i++) {
            const current = dirSegments.slice(0, i);
            const cacheKey = current.join("/");
            if (ensuredDirs.has(cacheKey)) continue;

            const mkcol = await davFetch(current, { method: "MKCOL", signal });
            await mkcol.body?.cancel().catch(() => {});
            if (mkcol.status === 401) {
                throw new CloudDriverError(
                    diagnoseCloudStorageError({ engine: "webdav", status: 401, viaProxy: sampleMode !== "direct-fetch", knownSecrets }),
                    "AUTH",
                    401,
                );
            }
            if (mkcol.status >= 200 && mkcol.status < 300) {
                ensuredDirs.add(cacheKey);
                continue;
            }
            if ([403, 405, 409, 423].includes(mkcol.status)) {
                const propfind = await davFetch(current, {
                    method: "PROPFIND",
                    headers: { depth: "0" },
                    signal,
                });
                await propfind.body?.cancel().catch(() => {});
                if (propfind.status >= 200 && propfind.status < 300) {
                    ensuredDirs.add(cacheKey);
                    continue;
                }
                if (propfind.status === 401 || propfind.status === 403) {
                    throw new CloudDriverError(
                        diagnoseCloudStorageError({ engine: "webdav", status: propfind.status, viaProxy: sampleMode !== "direct-fetch", knownSecrets }),
                        "AUTH",
                        propfind.status,
                    );
                }
            }
            throw new CloudDriverError(
                diagnoseCloudStorageError({ engine: "webdav", status: mkcol.status, viaProxy: sampleMode !== "direct-fetch", knownSecrets }),
                classifyErrorCode(mkcol.status, ""),
                mkcol.status,
            );
        }
    }

    return {
        engine: "webdav",
        get transportMode() {
            return sampleMode;
        },
        async testConnection(signal) {
            const started = Date.now();
            const { rootSegments } = parseRoot();
            await ensureDirRecursive(rootSegments, signal);
            const entries = await this.listObjects("", signal);
            const probeName = `.cger-probe-${crypto.randomUUID()}.txt`;
            const probeText = `cger-webdav-check:${crypto.randomUUID()}`;
            await this.putObject(probeName, probeText, { contentType: "text/plain; charset=utf-8" }, signal);
            try {
                const readBack = await this.getObject(probeName, signal);
                if (!readBack || readBack.text() !== probeText) {
                    throw new CloudDriverError("WebDAV 写入探测文件成功，但回读内容不一致。", "REQUEST_FAILED");
                }
            } finally {
                await this.deleteObject(probeName, signal).catch(() => {});
            }
            const latencyMs = Math.max(1, Date.now() - started);
            return {
                ok: true,
                engine: "webdav",
                transportMode: sampleMode,
                latencyMs,
                objectCount: entries.length,
                message: `WebDAV 连接成功（${transportLabel(sampleMode)} · 往返 ${latencyMs} ms · 多级目录与读写校验通过）`,
            };
        },
        async getObject(key, signal) {
            const { rootSegments } = parseRoot();
            const segments = [...rootSegments, ...normalizeObjectKeySegments(key)];
            const response = await davFetch(segments, { method: "GET", signal });
            if (response.status === 404) {
                await response.body?.cancel().catch(() => {});
                return null;
            }
            if (!response.ok) await throwDavHttpError(response);
            const bytes = new Uint8Array(await response.arrayBuffer());
            const etagInfo = normalizeEtagInfo(response.headers.get("etag"));
            return {
                bytes,
                text: () => decoder.decode(bytes),
                etag: etagInfo.etag,
                weakEtag: etagInfo.weak,
                lastModified: response.headers.get("last-modified") ?? "",
                contentType: response.headers.get("content-type") ?? "application/octet-stream",
            };
        },
        async putObject(key, body, options, signal) {
            const { baseOriginPath, rootSegments } = parseRoot();
            const keySegments = normalizeObjectKeySegments(key);
            const fullSegments = [...rootSegments, ...keySegments];
            await ensureDirRecursive(fullSegments.slice(0, -1), signal);

            const headers: Record<string, string | undefined> = {
                "content-type": options?.contentType || "application/octet-stream",
                "if-match": options?.ifMatch,
                "if-none-match": options?.ifNoneMatch,
            };
            const response = await davFetch(fullSegments, {
                method: "PUT",
                headers,
                body,
                signal,
            });
            if (!response.ok) await throwDavHttpError(response);
            const etag = normalizeEtagInfo(response.headers.get("etag")).etag;
            await response.body?.cancel().catch(() => {});
            return {
                etag,
                url: `${baseOriginPath}/${fullSegments.map(encodeRfc3986).join("/")}`,
            };
        },
        async deleteObject(key, signal) {
            const { rootSegments } = parseRoot();
            const segments = [...rootSegments, ...normalizeObjectKeySegments(key)];
            const response = await davFetch(segments, { method: "DELETE", signal });
            if (response.status === 404 || response.status === 204 || response.ok) {
                await response.body?.cancel().catch(() => {});
                return;
            }
            await throwDavHttpError(response);
        },
        async listObjects(subPrefix = "", signal) {
            const { basePathname, rootSegments } = parseRoot();
            const subSegments = subPrefix ? normalizeObjectKeySegments(subPrefix) : [];
            const startSegments = [...rootSegments, ...subSegments];

            const results: CloudObjectMeta[] = [];
            const queue: { segments: string[]; relPrefix: string; depth: number }[] = [
                { segments: startSegments, relPrefix: subSegments.join("/"), depth: 0 },
            ];

            while (queue.length > 0) {
                const current = queue.shift()!;
                const response = await davFetch(current.segments, {
                    method: "PROPFIND",
                    headers: {
                        depth: "1",
                        "content-type": "application/xml; charset=utf-8",
                    },
                    body: '<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:allprop/></D:propfind>',
                    trailingSlash: true,
                    signal,
                });
                if (response.status === 404) {
                    await response.body?.cancel().catch(() => {});
                    continue;
                }
                if (!response.ok) await throwDavHttpError(response);
                const xml = await response.text();
                const baseHref = "/" + [basePathname.replace(/^\/+/, ""), ...current.segments].filter(Boolean).join("/");
                const entries = parseWebdavMultistatus(xml, baseHref);
                for (const entry of entries) {
                    const relKey = current.relPrefix ? `${current.relPrefix}/${entry.name}` : entry.name;
                    if (entry.isDirectory) {
                        if (current.depth < 4) {
                            queue.push({
                                segments: [...current.segments, entry.name],
                                relPrefix: relKey,
                                depth: current.depth + 1,
                            });
                        }
                    } else {
                        results.push({
                            key: relKey,
                            size: entry.size,
                            lastModified: entry.lastModified,
                            etag: entry.etag,
                        });
                    }
                }
            }
            return results;
        },
    };
}
