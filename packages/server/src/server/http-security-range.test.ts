import assert from "node:assert/strict";
import type dns from "node:dns";
import { once } from "node:events";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { Readable } from "node:stream";
import test from "node:test";
import { CanvasSession } from "../canvas/session.js";
import { startLocalServer } from "../index.js";
import { FsStorage } from "../storage/fs-storage.js";
import { createCanvasHttpApp, mountEventSockets } from "./http.js";
import { isBlockedIpAddress, isBlockedTargetUrl } from "./network.js";
import { parseByteRange } from "./storage.js";

test("parseByteRange 严格遵循 RFC 9110 解析字节分片与越界 416", () => {
    assert.deepEqual(parseByteRange(undefined, 1000), { kind: "full" });
    assert.deepEqual(parseByteRange("items=0-10", 1000), { kind: "full" });
    assert.deepEqual(parseByteRange("bytes=0-99", 1000), { kind: "partial", start: 0, end: 99 });
    assert.deepEqual(parseByteRange("bytes=500-", 1000), { kind: "partial", start: 500, end: 999 });
    assert.deepEqual(parseByteRange("bytes=900-5000", 1000), { kind: "partial", start: 900, end: 999 });
    assert.deepEqual(parseByteRange("bytes=-200", 1000), { kind: "partial", start: 800, end: 999 });
    assert.deepEqual(parseByteRange("bytes=-5000", 1000), { kind: "partial", start: 0, end: 999 });
    assert.deepEqual(parseByteRange("bytes=1000-1005", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=500-100", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=-0", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=-", 1000), { kind: "unsatisfiable" });
    assert.deepEqual(parseByteRange("bytes=0-10", 0), { kind: "unsatisfiable" });
});

test("本地媒体接口 /api/assets 支持 206 Partial Content 流式拖动、HEAD 探测、416 越界保护及 SVG/HTML 防 XSS 下载隔离", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-range-assets-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    const app = createCanvasHttpApp({ url: "" }, new CanvasSession(), { storage });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const videoPayload = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 251));
    await storage.saveAsset("media", "video:demo", Readable.from(videoPayload), "video/mp4", "client-1");
    await storage.saveAsset("images", "svg:xss", Readable.from(Buffer.from("<svg onload=alert(1)/>")), "image/svg+xml", "client-1");

    // 1. 完整 GET 返回 200 + Accept-Ranges: bytes + Content-Length + inline
    const full = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`);
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-length"), "1024");
    assert.equal(full.headers.get("content-type"), "video/mp4");
    assert.equal(full.headers.get("content-disposition"), "inline");
    assert.deepEqual(Buffer.from(await full.arrayBuffer()), videoPayload);

    // 2. 中段 Range 拖动返回 206 Partial Content
    const middle = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`, {
        headers: { Range: "bytes=200-399" },
    });
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get("content-range"), "bytes 200-399/1024");
    assert.equal(middle.headers.get("content-length"), "200");
    assert.deepEqual(Buffer.from(await middle.arrayBuffer()), videoPayload.subarray(200, 400));

    // 3. 尾段开放 Range bytes=900- 与后缀 Range bytes=-64
    const tail = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`, {
        headers: { Range: "bytes=900-" },
    });
    assert.equal(tail.status, 206);
    assert.equal(tail.headers.get("content-range"), "bytes 900-1023/1024");
    assert.deepEqual(Buffer.from(await tail.arrayBuffer()), videoPayload.subarray(900));

    const suffix = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`, {
        headers: { Range: "bytes=-64" },
    });
    assert.equal(suffix.status, 206);
    assert.equal(suffix.headers.get("content-range"), "bytes 960-1023/1024");
    assert.deepEqual(Buffer.from(await suffix.arrayBuffer()), videoPayload.subarray(960));

    // 4. HEAD + Range 返回 206 元数据头且空响应体
    const headResp = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`, {
        method: "HEAD",
        headers: { Range: "bytes=0-15" },
    });
    assert.equal(headResp.status, 206);
    assert.equal(headResp.headers.get("content-length"), "16");
    assert.equal((await headResp.arrayBuffer()).byteLength, 0);

    // 5. 越界 Range 返回 416 Range Not Satisfiable
    const invalidRange = await fetch(`${base}/api/assets/media/${encodeURIComponent("video:demo")}`, {
        headers: { Range: "bytes=2048-4096" },
    });
    assert.equal(invalidRange.status, 416);
    assert.equal(invalidRange.headers.get("content-range"), "bytes */1024");

    // 6. SVG 等可执行资源强制 attachment + sandbox CSP + nosniff 防存储型 XSS
    const svgResp = await fetch(`${base}/api/assets/images/${encodeURIComponent("svg:xss")}`);
    assert.equal(svgResp.status, 200);
    assert.equal(svgResp.headers.get("content-disposition"), "attachment");
    assert.equal(svgResp.headers.get("x-content-type-options"), "nosniff");
    assert.match(svgResp.headers.get("content-security-policy") ?? "", /sandbox/);
});

test("SSRF 防护全面拦截环回、私网、链路本地、云元数据（AWS/阿里云）与 DNS 重绑定攻击", async (t) => {
    for (const blockedIp of [
        "127.0.0.1", "127.255.255.254", "0.0.0.0", "10.0.0.1", "172.16.0.1", "172.31.255.1",
        "192.168.1.1", "169.254.169.254", "100.100.100.200", "100.64.0.1", "224.0.0.1", "255.255.255.255",
        "::1", "::", "::ffff:127.0.0.1", "::ffff:169.254.169.254", "64:ff9b::169.254.169.254",
        "2002:7f00:0001::", "fc00::1", "fd12:3456::1", "fe80::1", "fe80::1%lo0", "ff02::1",
    ]) {
        assert.equal(isBlockedIpAddress(blockedIp), true, `应拦截 IP: ${blockedIp}`);
    }
    for (const publicIp of ["1.1.1.1", "8.8.8.8", "47.95.10.20", "2606:4700:4700::1111"]) {
        assert.equal(isBlockedIpAddress(publicIp), false, `不应误拦公网 IP: ${publicIp}`);
    }
    assert.equal(isBlockedTargetUrl(new URL("http://0x7f000001/secret")), true);
    assert.equal(isBlockedTargetUrl(new URL("http://metadata.google.internal/computeMetadata/v1/")), true);
    assert.equal(isBlockedTargetUrl(new URL("https://user:pass@bucket.s3.amazonaws.com/a")), true);

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-ssrf-http-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    // 注入模拟 DNS 解析器：当解析 rebind.public-cloud.org 时返回 169.254.169.254
    const fakeLookup = ((hostname: string, _opts: unknown, cb: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void) => {
        if (hostname === "rebind.public-cloud.org") {
            cb(null, [{ address: "169.254.169.254", family: 4 }]);
            return;
        }
        cb(null, [{ address: "127.0.0.1", family: 4 }]);
    }) as unknown as typeof dns.lookup;

    const app = createCanvasHttpApp({ url: "" }, new CanvasSession(), { storage, network: { lookup: fakeLookup } });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    for (const target of [
        "http://127.0.0.1:22/",
        "http://169.254.169.254/latest/meta-data/",
        "http://100.100.100.200/latest/meta-data/",
        "http://192.168.1.1/admin",
        "http://[::1]:8080/",
        "https://rebind.public-cloud.org/bucket/key",
    ]) {
        const resp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(target)}`);
        assert.equal(resp.status, 403, `目标 ${target} 必须返回 403`);
        assert.equal(resp.headers.get("x-canvas-sync-proxy"), "1");
        const body = await resp.json() as { error: { code: string } };
        assert.equal(body.error.code, "NETWORK_ADDRESS_BLOCKED");
    }
});

test("/api/network/sync 完整支持 S3 SigV4 / OSS / COS / R2 / WebDAV 头透传、流式 PUT 定长、XML 错误诊断透传且不自动跟随 302", async (t) => {
    const observed: {
        method: string;
        url: string;
        headers: Record<string, string | string[] | undefined>;
        body: string;
    }[] = [];

    const mockCloud = createServer(async (req, res) => {
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        observed.push({
            method: req.method ?? "",
            url: req.url ?? "",
            headers: req.headers,
            body: Buffer.concat(chunks).toString("utf8"),
        });

        if (req.url === "/redirect") {
            res.writeHead(302, { Location: "http://169.254.169.254/latest/meta-data/" }).end();
            return;
        }
        if (req.url === "/s3-auth-error") {
            const xml = `<?xml version="1.0" encoding="UTF-8"?><Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.</Message></Error>`;
            res.writeHead(403, {
                "Content-Type": "application/xml",
                "x-amz-request-id": "req-s3-123",
                "Set-Cookie": "evil=1",
                "WWW-Authenticate": 'Basic realm="nas"',
            }).end(xml);
            return;
        }
        if (req.url === "/html-error") {
            res.writeHead(502, { "Content-Type": "text/html; charset=utf-8" }).end("<html><body>502 Bad Gateway</body></html>");
            return;
        }
        if (req.method === "MKCOL") {
            res.writeHead(201, { DAV: "1, 2" }).end();
            return;
        }
        if (req.method === "PROPFIND") {
            res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end("<d:multistatus/>");
            return;
        }
        res.writeHead(200, {
            ETag: '"etag-v1"',
            "x-amz-version-id": "ver-001",
            "x-oss-request-id": "oss-req-1",
            "x-cos-request-id": "cos-req-1",
            "Content-Type": "application/json",
            "Set-Cookie": "ignored=true",
        }).end(JSON.stringify({ saved: true }));
    });
    mockCloud.listen(0, "127.0.0.1");
    await once(mockCloud, "listening");

    const dir = await mkdtemp(path.join(tmpdir(), "canvas-cloud-proxy-"));
    const storage = await FsStorage.open(path.join(dir, "workspace"));
    const app = createCanvasHttpApp({ url: "" }, new CanvasSession(), { storage, network: { allowLoopbackForTest: true } });
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");

    t.after(async () => {
        for (const s of [server, mockCloud]) {
            s.closeAllConnections();
            await new Promise<void>((resolve) => s.close(() => resolve()));
        }
        await storage.close();
        await rm(dir, { recursive: true, force: true });
    });

    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const cloudOrigin = `http://127.0.0.1:${(mockCloud.address() as { port: number }).port}`;

    // 1. S3/OSS/COS PUT 上传：验证 Content-Length 原样透传（非 chunked），x-amz-*/x-oss-*/x-cos-*/content-md5 保留，Cookie 剥离
    const putPayload = JSON.stringify({ title: "云同步画布", nodes: [1, 2, 3] });
    const putResp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/bucket/projects/p1.json?versionId=1`)}`, {
        method: "PUT",
        headers: {
            Authorization: "AWS4-HMAC-SHA256 Credential=AKIA.../s3/aws4_request",
            "Content-Type": "application/json",
            "Content-MD5": "1B2M2Y8AsgTpgAmY7PhCfg==",
            "x-amz-date": "20261214T100000Z",
            "x-amz-content-sha256": "abcdef",
            "x-amz-acl": "public-read",
            "x-oss-object-acl": "public-read",
            "x-cos-security-token": "cos-sts-token",
            Cookie: "local_session=secret",
        },
        body: putPayload,
    });
    assert.equal(putResp.status, 200);
    assert.equal(putResp.headers.get("x-canvas-sync-proxy"), "1");
    assert.equal(putResp.headers.get("etag"), '"etag-v1"');
    assert.equal(putResp.headers.get("x-amz-version-id"), "ver-001");
    assert.equal(putResp.headers.get("x-oss-request-id"), "oss-req-1");
    assert.equal(putResp.headers.get("x-cos-request-id"), "cos-req-1");
    assert.equal(putResp.headers.get("set-cookie"), null);

    const lastReq = observed.at(-1)!;
    assert.equal(lastReq.method, "PUT");
    assert.equal(lastReq.url, "/bucket/projects/p1.json?versionId=1");
    assert.equal(lastReq.headers["content-length"], String(Buffer.byteLength(putPayload)));
    assert.equal(lastReq.headers["transfer-encoding"], undefined);
    assert.equal(lastReq.headers["content-md5"], "1B2M2Y8AsgTpgAmY7PhCfg==");
    assert.equal(lastReq.headers["x-amz-acl"], "public-read");
    assert.equal(lastReq.headers["x-oss-object-acl"], "public-read");
    assert.equal(lastReq.headers["x-cos-security-token"], "cos-sts-token");
    assert.equal(lastReq.headers.cookie, undefined);
    assert.equal(lastReq.body, putPayload);

    // 2. WebDAV MKCOL + PROPFIND 方法与 Depth 头透传
    const mkcolResp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/dav/infinite-canvas`)}`, { method: "MKCOL" });
    assert.equal(mkcolResp.status, 201);
    assert.equal(mkcolResp.headers.get("dav"), "1, 2");

    const propResp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/dav/infinite-canvas`)}`, {
        method: "PROPFIND",
        headers: { Depth: "1" },
    });
    assert.equal(propResp.status, 207);
    assert.equal(observed.at(-1)!.headers.depth, "1");

    // 3. S3 403 XML 错误原样透传（供 @cloud-plugins 解析 SignatureDoesNotMatch），且剥离 WWW-Authenticate 避免原生弹窗
    const errResp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/s3-auth-error`)}`);
    assert.equal(errResp.status, 403);
    assert.equal(errResp.headers.get("www-authenticate"), null);
    assert.equal(errResp.headers.get("x-amz-request-id"), "req-s3-123");
    assert.match(await errResp.text(), /<Code>SignatureDoesNotMatch<\/Code>/);

    // 4. 上游 HTML 502 错误页自动降级为 text/plain 防渲染执行
    const htmlErr = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/html-error`)}`);
    assert.equal(htmlErr.status, 502);
    assert.equal(htmlErr.headers.get("content-type"), "text/plain; charset=utf-8");

    // 5. 302 跳转在 /api/network/sync 下绝不自动跟随
    const redirResp = await fetch(`${base}/api/network/sync?url=${encodeURIComponent(`${cloudOrigin}/redirect`)}`, { redirect: "manual" });
    assert.equal(redirResp.status, 302);
});

test("startLocalServer 端口占用自动顺延，畸形 WebSocket Upgrade Host 头不崩溃，关闭时安全排空存储", async (t) => {
    const dir = await mkdtemp(path.join(tmpdir(), "canvas-port-fallback-"));
    const webDir = path.join(dir, "web");
    await mkdir(webDir, { recursive: true });
    await writeFile(path.join(webDir, "index.html"), "<!doctype html><title>Canvas</title>", "utf8");

    // 先占用一个端口
    const blocker = createServer((_req, res) => res.end("occupied"));
    blocker.listen(0, "127.0.0.1");
    await once(blocker, "listening");
    const occupiedPort = (blocker.address() as { port: number }).port;

    const service = await startLocalServer({
        dataDirectory: path.join(dir, "workspace"),
        web: { directory: webDir },
        port: occupiedPort,
        portFallbackCount: 10,
    });
    t.after(async () => {
        await service.close();
        blocker.closeAllConnections();
        await new Promise<void>((resolve) => blocker.close(() => resolve()));
        await rm(dir, { recursive: true, force: true });
    });

    const boundPort = Number(new URL(service.url).port);
    assert.notEqual(boundPort, occupiedPort);
    assert.ok(boundPort > occupiedPort && boundPort <= occupiedPort + 10);

    const health = await fetch(`${service.url}/health`);
    assert.equal(health.status, 200);

    // 发送畸形 Host 的原始 HTTP Upgrade 报文，验证 mountEventSockets 不会抛未捕获异常
    await new Promise<void>((resolve) => {
        const client = net.connect(boundPort, "127.0.0.1", () => {
            client.write("GET /events HTTP/1.1\r\nHost: [::bad-host\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
        });
        client.on("close", () => resolve());
        client.on("error", () => resolve());
    });

    // 服务依然完全健康
    assert.equal((await fetch(`${service.url}/health`)).status, 200);
});
