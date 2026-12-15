/// <reference path="./ali-oss.d.ts" />
import COS from "cos-js-sdk-v5";
import OSS from "ali-oss";
import { md5 } from "js-md5";
import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";
import { ossEndpoint } from "./object-storage.js";

// Management requests never use a user-provided host, public CDN, or third-party proxy.
export function bucketOrigin(config: ObjectStorageConfig) {
    const name = config.bucket.trim(), region = config.region.trim();
    const oss = config.provider === "oss";
    if (oss ? !/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/.test(name)
            : !/^[a-z0-9][a-z0-9-]*-\d+$/.test(name) || !/^[a-z]+(?:-[a-z0-9]+)+$/.test(region)) return "";
    const endpoint = oss ? ossEndpoint(region) : "https://cos." + region + ".myqcloud.com";
    if (!endpoint || config.endpoint.trim().replace(/\/$/, "") !== endpoint || config.forcePathStyle) return "";
    return "https://" + name + "." + new URL(endpoint).hostname;
}

export async function signCors(config: ObjectStorageConfig, xml?: string) {
    const origin = bucketOrigin(config);
    if (!origin || !config.accessKeyId.trim() || !config.secretAccessKey.trim()) throw Error("STORAGE_CONFIG");
    const method = xml === undefined ? "GET" : "PUT";
    const headers: Record<string, string> = {};
    if (xml !== undefined) {
        headers["Content-Type"] = "application/xml";
        headers["Content-MD5"] = md5.base64(xml);
    }
    const bucket = config.bucket.trim(), region = config.region.trim();
    const id = config.accessKeyId.trim(), secret = config.secretAccessKey.trim();
    const token = config.securityToken?.trim();
    let url = origin + "/?cors";
    if (config.provider === "oss") {
        const client = new OSS({
            bucket, region: "oss-" + region.replace(/^oss-/, ""), endpoint: ossEndpoint(region),
            accessKeyId: id, accessKeySecret: secret, authorizationV4: true, secure: true,
            ...(token ? { stsToken: token } : {}),
        });
        // OSS V4 signs a valueless subresource as "cors", without "=".
        url = (await client.signatureUrlV4(method, 300, { headers, queries: { cors: null } }, "")).replace("?cors=&", "?cors&");
        const signed = new URL(url);
        if (signed.origin !== origin || signed.pathname !== "/" || !signed.searchParams.has("cors")) throw Error("OSS_ENDPOINT");
    } else {
        if (token) headers["x-cos-security-token"] = token;
        headers.Authorization = COS.getAuthorization({
            SecretId: id, SecretKey: secret, Bucket: bucket, Region: region, Method: method,
            Pathname: "/", Headers: headers, Query: { cors: "" }, Expires: 300,
        });
    }
    return { url, method, headers, body: xml };
}
