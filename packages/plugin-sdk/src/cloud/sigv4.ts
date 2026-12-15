// 零第三方依赖的原生 WebCrypto AWS Signature V4 签名、S3 双寻址与中文排障诊断内核。

export const EMPTY_PAYLOAD_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
export const UNSIGNED_PAYLOAD = "UNSIGNED-PAYLOAD";

const encoder = new TextEncoder();

export function encodeRfc3986(value: string): string {
    return encodeURIComponent(value).replace(/[!'()*]/g, (ch) => "%" + ch.charCodeAt(0).toString(16).toUpperCase());
}

export function decodeUriPartSafe(value: string): string {
    try {
        return decodeURIComponent(value);
    } catch {
        return value;
    }
}

export function normalizePosixCloudPath(input: string): string {
    return input
        .trim()
        .replace(/\\+/g, "/")
        .replace(/\/{2,}/g, "/")
        .replace(/^\/+|\/+$/g, "");
}

export function normalizeObjectKeySegments(key: string | readonly string[]): string[] {
    if (typeof key === "string") {
        const trimmedKey = key.trim();
        // 拦截误将 Windows 本机盘符路径（如 C:\Users\...）或 UNC 路径（\\NAS\...）填为云端相对目录的错误配置
        if (/^[A-Za-z]:[\\/]/.test(trimmedKey) || /^\\\\/.test(trimmedKey)) {
            throw new Error("CLOUD_STORAGE_PATH_INVALID");
        }
    }
    const raw = typeof key === "string"
        ? key.replace(/\\+/g, "/").split("/")
        : key.flatMap((part) => {
            if (/^[A-Za-z]:(?:[\\/]|$)/.test(part.trim()) || /^\\\\/.test(part)) {
                throw new Error("CLOUD_STORAGE_PATH_INVALID");
            }
            return part.replace(/\\+/g, "/").split("/");
        });
    const segments: string[] = [];
    for (const part of raw) {
        const trimmed = part.trim();
        if (!trimmed && segments.length === 0) continue;
        if (!part) continue;
        if (part === "." || part === ".." || /[\u0000-\u001f\u007f]/.test(part)) {
            throw new Error("CLOUD_STORAGE_PATH_INVALID");
        }
        segments.push(part);
    }
    return segments;
}

export function encodeS3KeyPath(key: string | readonly string[], trailingSlash = false): string {
    const segments = normalizeObjectKeySegments(key);
    const encoded = segments.map(encodeRfc3986).join("/");
    return trailingSlash && encoded ? `${encoded}/` : encoded;
}

export function toHex(bytes: ArrayBuffer | Uint8Array): string {
    const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    let hex = "";
    for (let i = 0; i < view.length; i++) {
        hex += view[i].toString(16).padStart(2, "0");
    }
    return hex;
}

export async function toPayloadBytes(body?: BodyInit | Uint8Array | ArrayBuffer | string | Blob | null): Promise<Uint8Array> {
    if (body === undefined || body === null || body === "") return new Uint8Array(0);
    if (typeof body === "string") return encoder.encode(body);
    if (body instanceof Uint8Array) return body;
    if (body instanceof ArrayBuffer) return new Uint8Array(body);
    if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
    if (typeof Blob !== "undefined" && body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
    throw new Error("CLOUD_STORAGE_UNSUPPORTED_BODY");
}

export async function sha256Hex(input?: Uint8Array | ArrayBuffer | string | Blob | null): Promise<string> {
    const bytes = await toPayloadBytes(input);
    if (bytes.byteLength === 0) return EMPTY_PAYLOAD_SHA256;
    const copy = new Uint8Array(bytes.byteLength);
    copy.set(bytes);
    const digest = await crypto.subtle.digest("SHA-256", copy);
    return toHex(digest);
}

export async function hmacSha256(key: Uint8Array | string, message: string): Promise<Uint8Array> {
    const rawKey = typeof key === "string" ? encoder.encode(key) : key;
    const keyBuffer = new Uint8Array(rawKey.byteLength);
    keyBuffer.set(rawKey);
    const cryptoKey = await crypto.subtle.importKey(
        "raw",
        keyBuffer,
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"],
    );
    const signature = await crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(message));
    return new Uint8Array(signature);
}

export async function deriveAwsSigningKey(secretAccessKey: string, dateStamp: string, region: string, service = "s3"): Promise<Uint8Array> {
    const kDate = await hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = await hmacSha256(kDate, region);
    const kService = await hmacSha256(kRegion, service);
    return hmacSha256(kService, "aws4_request");
}

export function formatAmzDate(now: Date = new Date()): { amzDate: string; dateStamp: string } {
    const iso = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
    return {
        amzDate: iso,
        dateStamp: iso.slice(0, 8),
    };
}

export function canonicalizeS3Pathname(pathname: string): string {
    const posixPath = pathname.replace(/\\+/g, "/");
    if (!posixPath || posixPath === "/") return "/";
    const parts = posixPath.split("/");
    return parts.map((part, index) => (index === 0 && part === "" ? "" : encodeRfc3986(decodeUriPartSafe(part)))).join("/") || "/";
}

export function canonicalizeQuery(query?: Record<string, string | undefined> | URLSearchParams | Iterable<[string, string]>): string {
    if (!query) return "";
    const pairs: [string, string][] = [];
    if (query instanceof URLSearchParams || Symbol.iterator in Object(query)) {
        for (const [k, v] of query as Iterable<[string, string]>) {
            pairs.push([encodeRfc3986(k), encodeRfc3986(v ?? "")]);
        }
    } else {
        for (const [k, v] of Object.entries(query)) {
            if (v === undefined) continue;
            pairs.push([encodeRfc3986(k), encodeRfc3986(v)]);
        }
    }
    pairs.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0));
    return pairs.map(([k, v]) => `${k}=${v}`).join("&");
}

function collapseHeaderValue(value: string): string {
    return value.trim().replace(/\s+/g, " ");
}

const SIGNABLE_EXACT_HEADERS = new Set([
    "content-type",
    "content-md5",
    "content-disposition",
    "cache-control",
    "if-match",
    "if-none-match",
    "if-modified-since",
    "if-unmodified-since",
    "range",
]);

function shouldSignHeader(lowerName: string): boolean {
    return lowerName === "host" || lowerName.startsWith("x-amz-") || SIGNABLE_EXACT_HEADERS.has(lowerName);
}

export type AwsSigV4Credentials = {
    accessKeyId: string;
    secretAccessKey: string;
    securityToken?: string;
    region: string;
    service?: string;
};

export type AwsSigV4SignInput = {
    url: string | URL;
    method?: string;
    headers?: Record<string, string | undefined> | Headers;
    query?: Record<string, string | undefined>;
    body?: Uint8Array | ArrayBuffer | string | Blob | null;
    payloadHash?: string;
    unsignedPayload?: boolean;
    now?: Date;
    credentials: AwsSigV4Credentials;
};

export type AwsSigV4SignedRequest = {
    url: string;
    method: string;
    headers: Record<string, string>;
    amzDate: string;
    dateStamp: string;
    payloadHash: string;
    signedHeaders: string;
    canonicalRequest: string;
    stringToSign: string;
    signature: string;
};

export async function signAwsV4(input: AwsSigV4SignInput): Promise<AwsSigV4SignedRequest> {
    const method = (input.method ?? "GET").toUpperCase();
    const service = input.credentials.service ?? "s3";
    const region = input.credentials.region.trim() || "auto";
    const accessKeyId = input.credentials.accessKeyId.trim();
    const secretAccessKey = input.credentials.secretAccessKey.trim();
    const securityToken = input.credentials.securityToken?.trim();
    if (!accessKeyId || !secretAccessKey) throw new Error("CLOUD_STORAGE_CREDENTIALS_REQUIRED");

    const parsed = new URL(typeof input.url === "string" ? input.url : input.url.href);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error("CLOUD_STORAGE_ENDPOINT_INVALID");
    }

    const { amzDate, dateStamp } = formatAmzDate(input.now);
    const payloadHash = input.payloadHash ?? (input.unsignedPayload ? UNSIGNED_PAYLOAD : await sha256Hex(input.body));

    const canonicalPath = canonicalizeS3Pathname(parsed.pathname);
    const mergedQuery: [string, string][] = [];
    for (const [k, v] of parsed.searchParams.entries()) mergedQuery.push([k, v]);
    if (input.query) {
        for (const [k, v] of Object.entries(input.query)) {
            if (v !== undefined) mergedQuery.push([k, v]);
        }
    }
    const canonicalQuery = canonicalizeQuery(mergedQuery);
    const wireUrl = `${parsed.origin}${canonicalPath}${canonicalQuery ? `?${canonicalQuery}` : ""}`;

    const outHeaders: Record<string, string> = {};
    if (input.headers instanceof Headers) {
        input.headers.forEach((value, key) => {
            if (value) outHeaders[key.toLowerCase()] = collapseHeaderValue(value);
        });
    } else if (input.headers) {
        for (const [key, value] of Object.entries(input.headers)) {
            if (value !== undefined && value !== "") outHeaders[key.toLowerCase()] = collapseHeaderValue(value);
        }
    }
    delete outHeaders.host;
    delete outHeaders.authorization;

    outHeaders["x-amz-date"] = amzDate;
    outHeaders["x-amz-content-sha256"] = payloadHash;
    if (securityToken) outHeaders["x-amz-security-token"] = securityToken;

    const canonicalHeaderMap = new Map<string, string>([["host", parsed.host.toLowerCase()]]);
    for (const [name, value] of Object.entries(outHeaders)) {
        if (/[\r\n]/.test(value)) throw new Error("CLOUD_STORAGE_HEADER_INVALID");
        if (shouldSignHeader(name)) canonicalHeaderMap.set(name, value);
    }

    const sortedHeaderNames = [...canonicalHeaderMap.keys()].sort();
    const canonicalHeaders = sortedHeaderNames.map((name) => `${name}:${canonicalHeaderMap.get(name)!}\n`).join("");
    const signedHeaders = sortedHeaderNames.join(";");

    const canonicalRequest = [
        method,
        canonicalPath,
        canonicalQuery,
        canonicalHeaders,
        signedHeaders,
        payloadHash,
    ].join("\n");

    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const hashedCanonicalRequest = await sha256Hex(canonicalRequest);
    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        hashedCanonicalRequest,
    ].join("\n");

    const signingKey = await deriveAwsSigningKey(secretAccessKey, dateStamp, region, service);
    const signature = toHex(await hmacSha256(signingKey, stringToSign));
    outHeaders.authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;

    return {
        url: wireUrl,
        method,
        headers: outHeaders,
        amzDate,
        dateStamp,
        payloadHash,
        signedHeaders,
        canonicalRequest,
        stringToSign,
        signature,
    };
}

export async function presignAwsV4Url(input: {
    url: string | URL;
    method?: string;
    expiresSeconds?: number;
    query?: Record<string, string | undefined>;
    now?: Date;
    credentials: AwsSigV4Credentials;
}): Promise<string> {
    const method = (input.method ?? "GET").toUpperCase();
    const service = input.credentials.service ?? "s3";
    const region = input.credentials.region.trim() || "auto";
    const accessKeyId = input.credentials.accessKeyId.trim();
    const secretAccessKey = input.credentials.secretAccessKey.trim();
    const securityToken = input.credentials.securityToken?.trim();
    if (!accessKeyId || !secretAccessKey) throw new Error("CLOUD_STORAGE_CREDENTIALS_REQUIRED");

    const expires = Math.max(1, Math.min(604800, Math.floor(input.expiresSeconds ?? 3600)));
    const parsed = new URL(typeof input.url === "string" ? input.url : input.url.href);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error("CLOUD_STORAGE_ENDPOINT_INVALID");
    }

    const { amzDate, dateStamp } = formatAmzDate(input.now);
    const credentialScope = `${dateStamp}/${region}/${service}/aws4_request`;
    const canonicalPath = canonicalizeS3Pathname(parsed.pathname);

    const queryPairs: [string, string][] = [];
    for (const [k, v] of parsed.searchParams.entries()) queryPairs.push([k, v]);
    if (input.query) {
        for (const [k, v] of Object.entries(input.query)) {
            if (v !== undefined) queryPairs.push([k, v]);
        }
    }
    queryPairs.push(["X-Amz-Algorithm", "AWS4-HMAC-SHA256"]);
    queryPairs.push(["X-Amz-Credential", `${accessKeyId}/${credentialScope}`]);
    queryPairs.push(["X-Amz-Date", amzDate]);
    queryPairs.push(["X-Amz-Expires", String(expires)]);
    if (securityToken) queryPairs.push(["X-Amz-Security-Token", securityToken]);
    queryPairs.push(["X-Amz-SignedHeaders", "host"]);

    const canonicalQuery = canonicalizeQuery(queryPairs);
    const host = parsed.host.toLowerCase();
    const canonicalRequest = [
        method,
        canonicalPath,
        canonicalQuery,
        `host:${host}\n`,
        "host",
        UNSIGNED_PAYLOAD,
    ].join("\n");

    const stringToSign = [
        "AWS4-HMAC-SHA256",
        amzDate,
        credentialScope,
        await sha256Hex(canonicalRequest),
    ].join("\n");

    const signingKey = await deriveAwsSigningKey(secretAccessKey, dateStamp, region, service);
    const signature = toHex(await hmacSha256(signingKey, stringToSign));
    return `${parsed.origin}${canonicalPath}?${canonicalQuery}&X-Amz-Signature=${signature}`;
}

export type S3VendorKind = "oss" | "cos" | "r2" | "aws" | "minio" | "s3";

export type S3BucketEndpointConfig = {
    endpoint: string;
    region: string;
    bucket: string;
    prefix?: string;
    forcePathStyle?: boolean;
    publicBaseUrl?: string;
    provider?: "s3" | "oss";
};

function isIpLiteralHost(hostname: string): boolean {
    const clean = hostname.replace(/^\[|\]$/g, "");
    return /^\d{1,3}(?:\.\d{1,3}){3}$/.test(clean) || clean.includes(":");
}

export function detectS3Vendor(endpoint: string, provider?: string): S3VendorKind {
    if (provider === "oss") return "oss";
    const lower = endpoint.trim().toLowerCase();
    if (lower.includes(".aliyuncs.com")) return "oss";
    if (lower.includes(".myqcloud.com")) return "cos";
    if (lower.includes(".r2.cloudflarestorage.com")) return "r2";
    if (lower.includes(".amazonaws.com")) return "aws";
    if (/:\d{2,5}(?:\/|$)/.test(lower) || lower.includes("minio")) return "minio";
    return "s3";
}

export function inferS3Region(endpoint: string, region: string, provider?: string): string {
    const trimmed = region.trim();
    const vendor = detectS3Vendor(endpoint, provider);
    if (vendor === "oss") {
        if (trimmed) return trimmed.startsWith("oss-") ? trimmed : `oss-${trimmed}`;
        const match = endpoint.toLowerCase().match(/oss-([a-z0-9-]+)\.aliyuncs\.com/);
        return match ? `oss-${match[1]}` : "oss-cn-hangzhou";
    }
    if (trimmed) return trimmed;
    if (vendor === "r2") return "auto";
    const cosMatch = endpoint.toLowerCase().match(/cos\.([a-z0-9-]+)\.myqcloud\.com/);
    if (cosMatch) return cosMatch[1];
    const awsMatch = endpoint.toLowerCase().match(/s3[.-]([a-z0-9-]+)\.amazonaws\.com/);
    if (awsMatch && awsMatch[1] !== "accelerate" && awsMatch[1] !== "dualstack") return awsMatch[1];
    return "us-east-1";
}

export function buildS3Url(
    config: S3BucketEndpointConfig,
    objectKey = "",
    options?: { includePrefix?: boolean; trailingSlash?: boolean; ignorePathStyle?: boolean },
): { url: URL; region: string; fullKey: string; vendor: S3VendorKind } {
    const bucket = config.bucket.trim();
    if (!bucket || !/^[a-zA-Z0-9._-]+$/.test(bucket) || bucket === "." || bucket === "..") {
        throw new Error("CLOUD_STORAGE_BUCKET_INVALID");
    }
    let rawEndpoint = config.endpoint.trim();
    const vendor = detectS3Vendor(rawEndpoint, config.provider);
    if (!rawEndpoint && vendor === "oss" && config.region.trim()) {
        const loc = config.region.trim().replace(/^oss-/, "");
        rawEndpoint = `https://oss-${loc}.aliyuncs.com`;
    }
    if (!rawEndpoint || !URL.canParse(rawEndpoint)) {
        throw new Error("CLOUD_STORAGE_ENDPOINT_INVALID");
    }
    const base = new URL(rawEndpoint);
    if (!["http:", "https:"].includes(base.protocol) || base.username || base.password || base.search || base.hash) {
        throw new Error("CLOUD_STORAGE_ENDPOINT_INVALID");
    }

    const prefixParts = options?.includePrefix === false ? [] : normalizeObjectKeySegments(config.prefix ?? "");
    const keyParts = objectKey ? normalizeObjectKeySegments(objectKey) : [];
    const allParts = [...prefixParts, ...keyParts];
    const fullKey = allParts.join("/");
    const encodedKey = allParts.map(encodeRfc3986).join("/") + (options?.trailingSlash && allParts.length ? "/" : "");

    const usePathStyle = !options?.ignorePathStyle && (Boolean(config.forcePathStyle) || isIpLiteralHost(base.hostname));
    const target = new URL(base.origin);
    const basePath = base.pathname.replace(/\/+$/, "");

    if (!usePathStyle) {
        const lowerHost = base.hostname.toLowerCase();
        const bucketPrefix = `${bucket.toLowerCase()}.`;
        target.hostname = lowerHost.startsWith(bucketPrefix) ? base.hostname : `${bucket}.${base.hostname}`;
        target.pathname = `${basePath}/${encodedKey}`.replace(/\/{2,}/g, "/");
    } else {
        const encodedBucket = encodeRfc3986(bucket);
        const hasBucketSuffix = basePath === `/${encodedBucket}` || basePath.endsWith(`/${encodedBucket}`);
        const bucketBase = hasBucketSuffix ? basePath : `${basePath}/${encodedBucket}`;
        target.pathname = (encodedKey ? `${bucketBase}/${encodedKey}` : `${bucketBase}/`).replace(/\/{2,}/g, "/");
    }

    return {
        url: target,
        region: inferS3Region(base.href, config.region, config.provider),
        fullKey,
        vendor,
    };
}

export function buildS3PublicReadUrl(config: S3BucketEndpointConfig, objectKey: string, includePrefix = true): string {
    const { url, fullKey } = buildS3Url(config, objectKey, { includePrefix });
    const publicBase = config.publicBaseUrl?.trim();
    if (!publicBase) return url.href;
    if (!URL.canParse(publicBase)) throw new Error("CLOUD_STORAGE_PUBLIC_URL_INVALID");
    const parsed = new URL(publicBase);
    if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
        throw new Error("CLOUD_STORAGE_PUBLIC_URL_INVALID");
    }
    const encodedKey = normalizeObjectKeySegments(fullKey).map(encodeRfc3986).join("/");
    parsed.pathname = `${parsed.pathname.replace(/\/+$/, "")}/${encodedKey}`.replace(/\/{2,}/g, "/");
    return parsed.href;
}

export function redactLocalPaths(text: string, replacement = "〔已隐藏本地路径〕"): string {
    if (!text) return "";
    return text
        // 1. file:// 本地文件协议（兼容 Windows file:///C:/...、file:///C:%5C...、UNC file://NAS/share/... 与 Unix file:///Users/...）
        .replace(/\bfile:\/\/[^\s"'<>，。；)`]+/gi, replacement)
        // 2. Windows 扩展设备路径（\\?\C:\...、\\.\... 及其 JSON 双转义 \\\\?\\C:\\...，支持 Program Files (x86) 等多词空格目录）
        .replace(
            /(?:\\\\\\\\[?.]\\\\|\\\\[?.]\\)[A-Za-z]:(?:\\{1,4}[^\s"'<>，。；)`\\/]+(?:(?:\s+[A-Za-z0-9._()-]+)+(?=\\{1,4})|(?:\s+[A-Za-z0-9._()-]+\.[A-Za-z0-9]{1,6}))?)+/g,
            replacement,
        )
        // 3. Windows 盘符路径（C:\Users\...、D:\...、JSON 双转义 C:\\Users\\...、正斜杠 C:/Program Files (x86)/...，不误伤 https://）
        .replace(
            /(?<![A-Za-z0-9_/-])[A-Za-z]:(?:(?:\\{1,4}[^\s"'<>，。；)`\\/]+(?:(?:\s+[A-Za-z0-9._()-]+)+(?=\\{1,4})|(?:\s+[A-Za-z0-9._()-]+\.[A-Za-z0-9]{1,6}))?)+|(?:\/(?![/])[^\s"'<>，。；)`\\/]+(?:(?:\s+[A-Za-z0-9._()-]+)+(?=\/)|(?:\s+[A-Za-z0-9._()-]+\.[A-Za-z0-9]{1,6}))?)+)/g,
            replacement,
        )
        // 4. Windows UNC 局域网共享路径（\\NAS\share\... 及 JSON 双转义 \\\\NAS\\share\\...）
        .replace(
            /(?<![\\A-Za-z0-9_:/])(?:\\\\\\\\[^\\/\s"'<>，。；)`]+(?:\\\\[^\s"'<>，。；)`\\/]+(?:(?:\s+[A-Za-z0-9._()-]+)+(?=\\\\)|(?:\s+[A-Za-z0-9._()-]+\.[A-Za-z0-9]{1,6}))?)+|\\\\[^\\/\s"'<>，。；)`]+(?:\\[^\s"'<>，。；)`\\/]+(?:(?:\s+[A-Za-z0-9._()-]+)+(?=\\)|(?:\s+[A-Za-z0-9._()-]+\.[A-Za-z0-9]{1,6}))?)+)/g,
            replacement,
        )
        // 5. macOS / Linux 本机用户与挂载卷路径（不误伤 https://domain/Users/...）
        .replace(/(?<![A-Za-z0-9_:/])\/(?:Users|Volumes|home|private\/var|var\/folders)\/[^\s"'<>，。；)`]+/g, replacement);
}

export function redactSecrets(text: string, knownSecrets: readonly (string | undefined)[] = []): string {
    if (!text) return "";
    let out = text
        .replace(/((?:https?:\/\/)[^/\s:@]+:)([^@\s/]+)(@)/gi, "$1***$3")
        .replace(/(\bBearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, "$1***")
        .replace(/(\bBasic\s+)[A-Za-z0-9+/=]{8,}/gi, "$1***")
        .replace(/(\b(?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|OSSAccessKeyId|Signature|api[_-]?key|access[_-]?token|secret[_-]?key|password)=)[^&\s"']+/gi, "$1***")
        .replace(/\b(sk-[A-Za-z0-9_-]{16,}|AKIA[0-9A-Z]{16}|LTAI[A-Za-z0-9]{12,}|AKID[A-Za-z0-9]{16,})\b/g, "***");
    for (const secret of knownSecrets) {
        const trimmed = secret?.trim();
        if (!trimmed || trimmed.length < 6) continue;
        const variants = new Set<string>([
            trimmed,
            trimmed.replace(/\r\n/g, "\n"),
            trimmed.replace(/\r?\n/g, "\r\n"),
            JSON.stringify(trimmed).slice(1, -1),
        ]);
        for (const variant of variants) {
            if (variant.length >= 6 && out.includes(variant)) {
                out = out.split(variant).join("***");
            }
        }
    }
    return redactLocalPaths(out);
}

export function diagnoseCloudStorageError(input: {
    engine: "s3" | "webdav";
    status?: number;
    errorCode?: string;
    errorMessage?: string;
    viaProxy?: boolean;
    vendor?: S3VendorKind;
    networkError?: unknown;
    knownSecrets?: readonly (string | undefined)[];
}): string {
    const { engine, status, errorCode = "", viaProxy = false, vendor = "s3", knownSecrets = [] } = input;
    const code = errorCode.trim();
    const rawMsg = redactSecrets(
        input.errorMessage || (input.networkError instanceof Error ? input.networkError.message : ""),
        knownSecrets,
    );

    if (code === "NETWORK_ADDRESS_BLOCKED") {
        return "目标地址属于本机环回或内网保留网段，已被本地安全策略拦截。请改用公网 HTTPS 对象存储/WebDAV 地址，或在纯浏览器直连模式下访问受信任的局域网服务。";
    }
    if (code === "CLOUD_STORAGE_BUCKET_INVALID") return "存储桶名称格式不正确，请检查是否包含空格或非法字符（腾讯云 COS 需包含末尾 -APPID）。";
    if (code === "CLOUD_STORAGE_ENDPOINT_INVALID") return "服务地址格式不正确，请填写以 https:// 或 http:// 开头的完整根节点地址（不要附带账号密码或查询参数）。";
    if (code === "CLOUD_STORAGE_CREDENTIALS_REQUIRED") return engine === "webdav" ? "请填写 WebDAV 用户名与应用密码。" : "请填写完整的 AccessKey ID 与 SecretAccessKey。";
    if (code === "CLOUD_STORAGE_PUBLIC_URL_INVALID") return "公开访问域名（Public Base URL）格式无效，请填写以 https:// 开头的域名根地址。";
    if (code === "CLOUD_STORAGE_PATH_INVALID") return "云端目录或对象路径包含非法字符（如 .. 或反斜杠），请检查前缀目录设置。";

    if (engine === "s3") {
        if (code === "RequestTimeTooSkewed") {
            return "本机系统时间与云端服务器偏差超过 15 分钟导致签名失效，请开启操作系统「自动设置日期和时间」后重试。";
        }
        if (code === "InvalidAccessKeyId" || code === "InvalidSecretId") {
            return "AccessKey ID / SecretId 不存在或未启用，请前往云控制台核对访问密钥。";
        }
        if (code === "SignatureDoesNotMatch") {
            const hint = vendor === "r2"
                ? "Cloudflare R2 区域请填 auto，并使用 S3 API 专用令牌（非 Cloudflare 全局 API Token）。"
                : vendor === "oss"
                    ? "请核对 Secret 密钥及地域（如 cn-hangzhou），并确认 Endpoint 未重复拼接桶名。"
                    : vendor === "cos"
                        ? "请核对 SecretKey、存储桶末尾 -APPID 及所属地域（如 ap-guangzhou），建议使用虚拟主机寻址。"
                        : "请核对 SecretAccessKey、区域（Region）以及「路径式/虚拟主机式寻址」开关是否与服务商要求一致。";
            return `AWS SigV4 签名不匹配（SignatureDoesNotMatch）。${hint}`;
        }
        if (code === "InvalidToken" || code === "ExpiredToken" || code === "SecurityTokenExpired") {
            return "STS 临时安全令牌无效或已过期，请刷新临时凭据或清空 SecurityToken 改用长期子账号密钥。";
        }
        if (code === "NoSuchBucket") {
            return "找不到指定的存储桶（NoSuchBucket），请核对存储桶名称、地域与 Endpoint 是否属于同一地域（自建 MinIO 请开启「路径中包含桶名」）。";
        }
        if (code === "PermanentRedirect" || code === "TemporaryRedirect" || status === 301 || status === 307) {
            return "存储桶地域与当前 Endpoint 不一致（发生 301/307 跳转），请将 Endpoint 和区域改为该桶实际所在的地域。";
        }
        if (code === "AccessDenied" || status === 403) {
            return "访问被拒绝（HTTP 403 AccessDenied）。请确认该子账号密钥对当前桶/目录拥有 ListBucket、GetObject、PutObject 和 DeleteObject 权限。";
        }
        if (status === 412 || code === "PreconditionFailed") {
            return "云端文件已被其他设备更新（HTTP 412 版本冲突），已阻止覆盖以保护远端数据。";
        }
    } else {
        if (status === 401) return "WebDAV 账号或应用密码错误（HTTP 401）。若使用坚果云/Nextcloud，请使用「第三方应用专用密码」而非登录主密码。";
        if (status === 403) return "WebDAV 目录无访问或写入权限（HTTP 403）。坚果云请确认远程目录填写在已授权的子文件夹内（不能直接写根目录 /dav/）。";
        if (status === 404) return "WebDAV 服务地址不存在（HTTP 404），请确认填写了完整的 WebDAV 入口路径（如 /dav/ 或 /remote.php/dav/files/用户名/）。";
        if (status === 405 || status === 501) return `WebDAV 服务不支持所需方法（HTTP ${status}），请确认该地址已开启完整 WebDAV 读写支持。`;
        if (status === 409) return "WebDAV 父级目录缺失或状态冲突（HTTP 409），请检查远程目录路径是否有效。";
        if (status === 412) return "远端文件已被其他设备更新（HTTP 412），已停止覆盖以保护最新内容。";
        if (status === 507) return "云端存储空间不足（HTTP 507），请清理网盘/存储桶空间后重试。";
    }

    if (!status) {
        if (/超时|timeout|aborted/i.test(rawMsg)) {
            return "连接云端超时，请检查网络连通性与服务地址是否正确。";
        }
        if (!viaProxy) {
            return engine === "s3"
                ? "浏览器直连被拦截（通常为存储桶未配置 CORS 跨域规则，或网络不可达）。建议在桌面端/CLI 本地服务模式运行（免配 CORS），或在云存储控制台允许当前站点跨域 GET/PUT/HEAD/DELETE 并暴露 ETag 响应头。"
                : "浏览器直连 WebDAV 被跨域（CORS）或网络拦截。建议使用桌面端/CLI 本地服务模式运行（自动走本地代理免配 CORS），或在本地代理设置中开启转发。";
        }
        return `无法连接云存储服务，请检查服务地址与网络（${rawMsg || "网络请求失败"}）。`;
    }

    return `云存储请求未完成（HTTP ${status}${code ? ` · ${code}` : ""}）${rawMsg ? `：${rawMsg}` : "，请核对连接配置。"}`;
}
