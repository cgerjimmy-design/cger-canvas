/// <reference path="./ali-oss.d.ts" />
import OSS from "ali-oss";
import { AwsClient } from "aws4fetch";
import ipaddr from "ipaddr.js";
import mime from "mime/lite";
import { nanoid } from "nanoid";
import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";

/**
 * 公网域名的可达性由存储服务保证；本地地址和非公网 IP 需要转存。
 */
export function isPublicMediaUrl(source: string) {
    if (!URL.canParse(source)) return false;
    const url = new URL(source);
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password) return false;
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (ipaddr.isValid(host)) return ipaddr.process(host).range() === "unicast";
    return host.includes(".") && !/(^|\.)(localhost|local|localdomain|internal|lan|test|invalid)\.?$/.test(host);
}

function rootUrl(value: string) {
    if (!URL.canParse(value)) throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
    const url = new URL(value);
    if (!["https:", "http:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED");
    }
    return url;
}

export function ossEndpoint(region: string) {
    const location = region.trim().replace(/^oss-/, "");
    return /^[a-z0-9]+(-[a-z0-9]+)+$/.test(location) && !location.endsWith("-internal")
        ? "https://oss-" + location + ".aliyuncs.com" : "";
}

export function storagePaths(storage: ObjectStorageConfig, filename: string) {
    const bucket = storage.bucket.trim();
    const region = storage.region.trim();
    if (!bucket || !region || !storage.endpoint || (!storage.signedRead && !storage.publicBaseUrl)) throw new Error("SCRIPT_STORAGE_REQUIRED");
    const prefix = (storage.prefix ?? "references").trim().split("/").filter(Boolean);
    if (prefix.some(part => part === "." || part === ".." || part.includes("\\")) || !/^[a-zA-Z0-9._-]+$/.test(bucket) || bucket === "." || bucket === "..") {
        throw new Error("SCRIPT_STORAGE_PATH_INVALID");
    }
    const key = [...prefix, filename].map(encodeURIComponent).join("/");
    const target = rootUrl(storage.endpoint);
    if (storage.provider === "oss" && (
        !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(bucket) ||
        storage.forcePathStyle || target.href !== ossEndpoint(region) + "/"
    )) throw new Error("SCRIPT_STORAGE_PATH_INVALID");
    if (!storage.forcePathStyle) target.hostname = bucket + "." + target.hostname;
    target.pathname = target.pathname.replace(/\/+$/, "") + "/" + (storage.forcePathStyle ? bucket + "/" : "") + key;
    if (storage.signedRead) {
        if (!isPublicMediaUrl(target.href)) throw new Error("SCRIPT_STORAGE_PUBLIC_URL_REQUIRED");
        if (!/^[1-9]\d*$/.test(storage.expiresSeconds || "") || Number(storage.expiresSeconds) > 604800) throw new Error("SCRIPT_STORAGE_EXPIRY_INVALID");
        return { target, read: new URL(target.href) };
    }
    const read = rootUrl(storage.publicBaseUrl);
    if (!isPublicMediaUrl(read.href)) throw new Error("SCRIPT_STORAGE_PUBLIC_URL_REQUIRED");
    read.pathname = read.pathname.replace(/\/+$/, "") + "/" + key;
    return { target, read };
}

export async function uploadPublicMedia(source: string | Blob, storage: ObjectStorageConfig, toBlob: (source: string | Blob) => Promise<Blob>, mapUrl: (url: string) => string, signal?: AbortSignal, send: (url: string, init: RequestInit) => Promise<Response> = fetch) {
    signal?.throwIfAborted();
    if (typeof source === "string" && isPublicMediaUrl(source)) return source;
    if (!storage.accessKeyId || !storage.secretAccessKey) throw new Error("SCRIPT_STORAGE_REQUIRED");
    const blob = await toBlob(source);
    const extension = blob.type === "audio/mpeg" ? "mp3" : mime.getExtension(blob.type);
    const { target, read } = storagePaths(storage, nanoid() + (extension ? "." + extension : ""));
    try {
        if (storage.provider === "oss") {
            const client = new OSS({
                bucket: storage.bucket.trim(),
                region: "oss-" + storage.region.trim().replace(/^oss-/, ""),
                endpoint: storage.endpoint.trim(),
                accessKeyId: storage.accessKeyId.trim(),
                accessKeySecret: storage.secretAccessKey.trim(),
                ...(storage.securityToken?.trim() ? { stsToken: storage.securityToken.trim() } : {}),
                authorizationV4: true,
                secure: true,
            });
            const key = decodeURIComponent(target.pathname.slice(1));
            const headers = { "Content-Type": blob.type || "application/octet-stream" };
            const url = await client.signatureUrlV4("PUT", Number(storage.expiresSeconds) || 3600, { headers }, key);
            if (new URL(url).origin !== target.origin) throw Error("OSS endpoint mismatch");
            const response = await send(mapUrl(url), {
                method: "PUT", headers, body: blob, signal, credentials: "omit", redirect: "error",
            });
            if (!response.ok) throw Error("OSS upload failed");
            if (!storage.signedRead) return read.href;
            return await client.signatureUrlV4("GET", Number(storage.expiresSeconds), {}, key);
        }
        const client = new AwsClient({
            accessKeyId: storage.accessKeyId,
            secretAccessKey: storage.secretAccessKey,
            service: "s3",
            region: storage.region.trim(),
        });
        const body = await blob.arrayBuffer();
        const signed = await client.sign(target.href, {
            method: "PUT",
            headers: { "Content-Type": blob.type },
            body,
            signal,
        });
        const response = await send(mapUrl(signed.url), {
            method: "PUT",
            headers: signed.headers,
            body,
            signal,
        });
        if (!response.ok) throw new Error("Object upload failed");
        if (!storage.signedRead) return read.href;
        read.searchParams.set("X-Amz-Expires", storage.expiresSeconds!);
        return (await client.sign(read.href, { method: "GET", aws: { signQuery: true } })).url;
    } catch (error) {
        signal?.throwIfAborted();
        throw new Error("SCRIPT_STORAGE_UPLOAD_FAILED", { cause: error });
    }
}
