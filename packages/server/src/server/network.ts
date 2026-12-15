import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { Express, Request, Response } from "express";

const ALLOWED_METHODS = new Set(["GET", "HEAD", "OPTIONS", "POST", "PUT", "PATCH", "DELETE", "PROPFIND", "MKCOL", "MOVE", "COPY"]);
const ALLOWED_REQUEST_HEADERS = new Set([
    "accept", "accept-language", "authorization", "cache-control",
    "content-type", "content-length", "content-md5", "content-disposition", "content-encoding",
    "depth", "destination", "overwrite", "range",
    "if-none-match", "if-modified-since", "if-match", "if-unmodified-since",
    "x-amz-date", "x-amz-content-sha256", "x-amz-security-token",
]);
const ALLOWED_VENDOR_HEADER_PREFIX = /^x-(?:amz|oss|cos)-[a-z0-9_-]+$/i;
const FORBIDDEN_REQUEST_HEADERS = new Set([
    "host", "connection", "keep-alive", "proxy-authorization", "proxy-authenticate",
    "te", "trailer", "transfer-encoding", "upgrade", "cookie", "cookie2",
    "origin", "referer", "x-forwarded-for", "x-real-ip",
    "x-canvas-token", "x-canvas-client-id", "x-canvas-project-id", "x-canvas-sync-proxy",
]);
const ALLOWED_RESPONSE_HEADERS = [
    "content-type", "content-length", "content-range", "accept-ranges",
    "etag", "last-modified", "dav", "allow",
    "x-amz-version-id", "x-amz-request-id", "x-amz-id-2",
    "x-oss-request-id", "x-oss-version-id",
    "x-cos-request-id", "x-cos-version-id",
];

const MAX_PROXY_REQUEST_BYTES = 512 * 1024 * 1024; // 512 MiB 流式上限，防止无限流打爆连接
const MAX_SCOPED_ERROR_BODY_BYTES = 64 * 1024; // 64 KiB 上游 XML/JSON 诊断上限
const MAX_UNSCOPED_REDIRECTS = 5;
const CONNECT_TIMEOUT_MS = 30_000;

const failurePayload = {
    error: { code: "NETWORK_REQUEST_FAILED", message: "请求未完成，请检查目标地址、登录信息或网络连接后重试。" },
};
const blockedPayload = {
    error: { code: "NETWORK_ADDRESS_BLOCKED", message: "出于安全保护，本地服务禁止转发指向本机、局域网或云元数据内网地址的请求。" },
};

class SsrfBlockedError extends Error {
    constructor(message = "Blocked target address") {
        super(message);
        this.name = "SsrfBlockedError";
    }
}

class ProxyBodyTooLargeError extends Error {
    constructor() {
        super("Request body too large");
        this.name = "ProxyBodyTooLargeError";
    }
}

function parseIpv4Uint32(ip: string): number | null {
    const parts = ip.split(".");
    if (parts.length !== 4) return null;
    let value = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) return null;
        const octet = Number(part);
        if (octet < 0 || octet > 255) return null;
        value = ((value << 8) | octet) >>> 0;
    }
    return value;
}

function isBlockedIpv4Uint32(n: number, allowLoopback = false): boolean {
    const first = n >>> 24;
    if (first === 127) return !allowLoopback;
    if (first === 0) return true; // 0.0.0.0/8
    if (first === 10) return true; // 10.0.0.0/8 RFC1918
    if (((n & 0xffc00000) >>> 0) === 0x64400000) return true; // 100.64.0.0/10 CGNAT & 阿里云 ECS 元数据 100.100.100.200
    if ((n >>> 16) === 0xa9fe) return true; // 169.254.0.0/16 链路本地 & AWS/GCP/Azure/腾讯云元数据 169.254.169.254
    if (((n & 0xfff00000) >>> 0) === 0xac100000) return true; // 172.16.0.0/12 RFC1918
    if ((n >>> 8) === 0xc00000) return true; // 192.0.0.0/24
    if ((n >>> 8) === 0xc00002 || (n >>> 8) === 0xc63364 || (n >>> 8) === 0xcb0071) return true; // TEST-NET-1/2/3
    if ((n >>> 16) === 0xc0a8) return true; // 192.168.0.0/16 RFC1918
    if (((n & 0xfffe0000) >>> 0) === 0xc6120000) return true; // 198.18.0.0/15
    if (first >= 224) return true; // 224.0.0.0/4 组播 & 240.0.0.0/4 保留/广播
    return false;
}

function parseIpv6BigInt(rawIp: string): bigint | null {
    if (rawIp.includes("%")) return null;
    let ip = rawIp.toLowerCase();
    // 处理末尾内嵌 IPv4（如 ::ffff:127.0.0.1）
    const lastColon = ip.lastIndexOf(":");
    if (lastColon >= 0 && ip.slice(lastColon + 1).includes(".")) {
        const v4 = parseIpv4Uint32(ip.slice(lastColon + 1));
        if (v4 === null) return null;
        const hi = ((v4 >>> 16) & 0xffff).toString(16);
        const lo = (v4 & 0xffff).toString(16);
        ip = `${ip.slice(0, lastColon)}:${hi}:${lo}`;
    }
    const halves = ip.split("::");
    if (halves.length > 2) return null;
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
    if (halves.length === 1 && left.length !== 8) return null;
    if (halves.length === 2 && left.length + right.length >= 8) return null;
    const groups = halves.length === 2
        ? [...left, ...Array<string>(8 - left.length - right.length).fill("0"), ...right]
        : left;
    if (groups.length !== 8) return null;
    let result = 0n;
    for (const group of groups) {
        if (!/^[0-9a-f]{1,4}$/.test(group)) return null;
        result = (result << 16n) | BigInt(parseInt(group, 16));
    }
    return result;
}

/** 校验 IP 是否属于环回、私网、链路本地、CGNAT、云元数据或保留地址段。 */
export function isBlockedIpAddress(rawIp: string, allowLoopback = false): boolean {
    const cleaned = rawIp.trim().replace(/^\[|\]$/g, "");
    if (cleaned.includes("%")) return true; // IPv6 zone index 一律拒绝
    const family = net.isIP(cleaned);
    if (family === 4) {
        const v4 = parseIpv4Uint32(cleaned);
        return v4 === null || isBlockedIpv4Uint32(v4, allowLoopback);
    }
    if (family === 6) {
        const v6 = parseIpv6BigInt(cleaned);
        if (v6 === null) return true;
        if (v6 === 0n) return true; // ::/128
        if (v6 === 1n) return !allowLoopback; // ::1/128
        // ::ffff:0:0/96 IPv4-mapped & ::/96 IPv4-compatible & ::ffff:0:0:0/96 SIIT & 64:ff9b::/96 NAT64
        const upper96 = v6 >> 32n;
        if (upper96 === 0xffffn || upper96 === 0n || upper96 === 0xffff0000n || upper96 === (0x0064ff9bn << 64n)) {
            return isBlockedIpv4Uint32(Number(v6 & 0xffffffffn) >>> 0, allowLoopback);
        }
        // 2002::/16 (6to4 嵌入 IPv4 于 bits 111..80)
        if ((v6 >> 112n) === 0x2002n) {
            return isBlockedIpv4Uint32(Number((v6 >> 80n) & 0xffffffffn) >>> 0, allowLoopback);
        }
        if ((v6 >> 121n) === 0b1111110n) return true; // fc00::/7 Unique Local
        if ((v6 >> 118n) === 0b1111111010n) return true; // fe80::/10 Link-Local
        if ((v6 >> 118n) === 0b1111111011n) return true; // fec0::/10 Site-Local
        if ((v6 >> 120n) === 0xffn) return true; // ff00::/8 Multicast
        if ((v6 >> 64n) === 0x0100000000000000n) return true; // 100::/64 Discard
        if ((v6 >> 96n) === 0x20010db8n) return true; // 2001:db8::/32 Documentation
        return false;
    }
    return true;
}

/** 静态校验目标 URL 是否安全合法（协议、凭据、内网主机名与字面量 IP）。 */
export function isBlockedTargetUrl(target: URL, hostHeader?: string, allowLoopback = false): boolean {
    if (!["http:", "https:"].includes(target.protocol)) return true;
    if (target.username || target.password) return true;
    if (hostHeader && target.origin === `http://${hostHeader}`) return true;
    const hostname = target.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!hostname) return true;
    if (net.isIP(hostname)) return isBlockedIpAddress(hostname, allowLoopback);
    if (allowLoopback && hostname === "localhost") return false;
    if (hostname === "localhost" || !hostname.includes(".")) return true;
    if (/(?:^|\.)(?:localhost|local|localdomain|internal|lan|home\.arpa|intranet|corp|test|invalid|example)\.?$/i.test(hostname) && !allowLoopback) {
        return true;
    }
    if (hostname === "metadata.google.internal" || hostname === "instance-data") return true;
    return false;
}

export type NetworkMountOptions = {
    /** 仅用于本地单元测试连接 127.0.0.1 模拟对象存储/WebDAV 服务，生产环境严禁开启。 */
    allowLoopbackForTest?: boolean;
    /** 仅用于单元测试注入自定义 DNS 解析器以验证 DNS 重绑定防护。 */
    lookup?: typeof dns.lookup;
};

function createSafeLookup(baseLookup: typeof dns.lookup, allowLoopback: boolean): net.LookupFunction {
    return (hostname, options, callback) => {
        const wantAll = typeof options === "object" && options !== null && options.all === true;
        const family = typeof options === "number" ? options : options?.family;
        baseLookup(hostname, { family, all: true, verbatim: true }, (err, addresses) => {
            if (err) {
                if (wantAll) (callback as (err: NodeJS.ErrnoException | null, addresses?: dns.LookupAddress[]) => void)(err);
                else callback(err, "", 4);
                return;
            }
            const list = Array.isArray(addresses) ? addresses : [];
            if (!list.length || list.some((entry) => isBlockedIpAddress(entry.address, allowLoopback))) {
                const blocked = new SsrfBlockedError(`Blocked resolved IP for ${hostname}`);
                if (wantAll) (callback as (err: NodeJS.ErrnoException | null, addresses?: dns.LookupAddress[]) => void)(blocked as NodeJS.ErrnoException);
                else callback(blocked as NodeJS.ErrnoException, "", 4);
                return;
            }
            if (wantAll) {
                (callback as (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void)(null, list);
            } else {
                callback(null, list[0].address, list[0].family);
            }
        });
    };
}

function buildUpstreamRequestHeaders(req: Request, scoped: boolean): Record<string, string> {
    const headers: Record<string, string> = { "accept-encoding": "identity" };
    for (const [rawName, rawValue] of Object.entries(req.headers)) {
        const name = rawName.toLowerCase();
        if (FORBIDDEN_REQUEST_HEADERS.has(name) || typeof rawValue !== "string") continue;
        if (/[\r\n\0]/.test(rawValue)) continue;
        if (name === "content-length") {
            if (/^\d+$/.test(rawValue) && Number(rawValue) <= MAX_PROXY_REQUEST_BYTES) headers[name] = rawValue;
            continue;
        }
        if (ALLOWED_REQUEST_HEADERS.has(name) || ALLOWED_VENDOR_HEADER_PREFIX.test(name) || (scoped && name === "cache-control")) {
            headers[name] = rawValue;
        }
    }
    return headers;
}

async function readUpTo(stream: Readable, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
    const chunks: Buffer[] = [];
    let total = 0;
    try {
        for await (const chunk of stream) {
            signal.throwIfAborted();
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            const remaining = maxBytes - total;
            if (remaining <= 0) break;
            const slice = buf.byteLength > remaining ? buf.subarray(0, remaining) : buf;
            chunks.push(slice);
            total += slice.byteLength;
            if (total >= maxBytes) break;
        }
    } finally {
        stream.destroy();
    }
    return Buffer.concat(chunks, total);
}

function requestUpstream(
    target: URL,
    method: string,
    headers: Record<string, string>,
    bodySource: Request | undefined,
    lookup: net.LookupFunction,
    signal: AbortSignal,
): Promise<http.IncomingMessage> {
    return new Promise((resolve, reject) => {
        if (signal.aborted) {
            reject(signal.reason ?? new Error("Aborted"));
            return;
        }
        const transport = target.protocol === "https:" ? https : http;
        const upstreamReq = transport.request(target, {
            method,
            headers,
            lookup,
            signal,
            timeout: CONNECT_TIMEOUT_MS,
            agent: false,
        }, (upstreamRes) => {
            resolve(upstreamRes);
        });
        upstreamReq.once("timeout", () => {
            upstreamReq.destroy(new Error("UPSTREAM_TIMEOUT"));
        });
        upstreamReq.once("error", reject);

        if (!bodySource) {
            upstreamReq.end();
            return;
        }
        let sent = 0;
        const limiter = new Transform({
            transform(chunk: Buffer, _enc, cb) {
                sent += chunk.byteLength;
                if (sent > MAX_PROXY_REQUEST_BYTES) cb(new ProxyBodyTooLargeError());
                else cb(null, chunk);
            },
        });
        pipeline(bodySource, limiter, upstreamReq).catch((err) => {
            upstreamReq.destroy();
            reject(err);
        });
    });
}

export function mountNetwork(app: Express, options?: NetworkMountOptions) {
    const allowLoopback = options?.allowLoopbackForTest === true;
    const safeLookup = createSafeLookup(options?.lookup ?? dns.lookup, allowLoopback);

    app.all(["/api/network", "/api/network/sync"], async (req: Request, res: Response) => {
        const scoped = /^\/api\/network\/sync\/?$/i.test(req.path);
        if (scoped) res.setHeader("x-canvas-sync-proxy", "1");
        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("Content-Security-Policy", "sandbox; default-src 'none'");

        const method = req.method.toUpperCase();
        if (!ALLOWED_METHODS.has(method)) return void res.status(405).json(failurePayload);
        if (typeof req.query.url !== "string" || !URL.canParse(req.query.url)) return void res.status(400).json(failurePayload);

        let currentTarget = new URL(req.query.url);
        if (isBlockedTargetUrl(currentTarget, req.headers.host, allowLoopback)) {
            return void res.status(403).json(blockedPayload);
        }

        const declaredLength = Number(req.headers["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > MAX_PROXY_REQUEST_BYTES) {
            return void res.status(413).json(failurePayload);
        }

        const controller = new AbortController();
        req.on("aborted", () => controller.abort());
        res.on("close", () => { if (!res.writableEnded) controller.abort(); });

        const headers = buildUpstreamRequestHeaders(req, scoped);
        const hasBody = method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && Boolean(req.headers["content-length"] || req.headers["transfer-encoding"]);

        try {
            let upstream: http.IncomingMessage;
            let redirects = 0;
            for (;;) {
                upstream = await requestUpstream(currentTarget, method, headers, hasBody ? req : undefined, safeLookup, controller.signal);
                const status = upstream.statusCode ?? 502;
                const location = upstream.headers.location;
                // /api/network/sync 严禁自动跟随跳转（防凭据泄露）；普通 /api/network 仅对 GET/HEAD 允许受控逐跳 SSRF 校验跳转。
                if (!scoped && (method === "GET" || method === "HEAD") && [301, 302, 303, 307, 308].includes(status) && typeof location === "string" && redirects < MAX_UNSCOPED_REDIRECTS) {
                    upstream.resume();
                    upstream.destroy();
                    let nextUrl: URL;
                    try { nextUrl = new URL(location, currentTarget); }
                    catch { return void res.status(502).json(failurePayload); }
                    if (isBlockedTargetUrl(nextUrl, req.headers.host, allowLoopback)) {
                        return void res.status(403).json(blockedPayload);
                    }
                    if (nextUrl.origin !== currentTarget.origin) {
                        delete headers.authorization;
                    }
                    currentTarget = nextUrl;
                    redirects += 1;
                    continue;
                }
                break;
            }

            const status = upstream.statusCode ?? 502;
            res.status(status);

            if (status >= 400) {
                if (scoped) {
                    for (const name of ALLOWED_RESPONSE_HEADERS) {
                        const value = upstream.headers[name];
                        if (typeof value === "string" && name !== "content-length") res.setHeader(name, value);
                    }
                    if (method === "HEAD") {
                        upstream.destroy();
                        res.end();
                        return;
                    }
                    const errorBytes = await readUpTo(upstream, MAX_SCOPED_ERROR_BODY_BYTES, controller.signal);
                    const upstreamType = String(upstream.headers["content-type"] ?? "").toLowerCase();
                    if (/text\/html|application\/xhtml/i.test(upstreamType)) {
                        res.setHeader("Content-Type", "text/plain; charset=utf-8");
                    } else if (!upstreamType && errorBytes.byteLength > 0) {
                        res.setHeader("Content-Type", "text/plain; charset=utf-8");
                    }
                    res.setHeader("Content-Length", String(errorBytes.byteLength));
                    res.end(errorBytes);
                    return;
                }
                upstream.destroy();
                if (method === "HEAD") return void res.end();
                return void res.json(failurePayload);
            }

            for (const name of ALLOWED_RESPONSE_HEADERS) {
                const value = upstream.headers[name];
                if (typeof value === "string") res.setHeader(name, value);
            }
            if (method === "HEAD") {
                upstream.destroy();
                res.end();
                return;
            }
            await pipeline(upstream, res, { signal: controller.signal });
        } catch (error) {
            if (controller.signal.aborted) return;
            if (res.headersSent) {
                res.destroy();
                return;
            }
            if (error instanceof SsrfBlockedError) {
                res.status(403).json(blockedPayload);
            } else if (error instanceof ProxyBodyTooLargeError) {
                res.status(413).json(failurePayload);
            } else {
                res.status(502).json(failurePayload);
            }
        }
    });
}
