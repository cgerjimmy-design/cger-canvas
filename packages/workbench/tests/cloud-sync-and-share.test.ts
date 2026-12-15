import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test, type TestContext } from "node:test";
import { encodeRfc3986 } from "@infinite-canvas/plugin-sdk";
import { createMemoryStorage, createMemoryWorkspaceConfig } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeWorkspaceConfig } from "../src/services/workspace-config/runtime";
import { initializeNetwork } from "../src/services/network/runtime";

initializeStorage(createMemoryStorage());
initializeWorkspaceConfig(createMemoryWorkspaceConfig());
initializeNetwork({ kind: "browser", url: (url) => url });

const { useCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
const { useConfigStore, defaultConfig } = await import("../src/stores/use-config-store");
const { useWorkspaceConfigStore } = await import("../src/stores/use-workspace-config-store");
const { createCloudStorageDriver } = await import("../src/services/cloud-storage-driver");
const {
    defaultCloudSyncPreferences,
    evaluateCanvasConflict,
    listCloudProjects,
    listProjectSnapshots,
    pullCloudProject,
    rollbackToCloudSnapshot,
    syncProjectWithCloud,
} = await import("../src/services/cloud-canvas-sync");
const { generateSanitizedShareHtml, hardenEmbeddedHtmlScripts, uploadCloudShareHtml } = await import("../src/services/cloud-share-html");

async function startMockS3AndWebdavServer(t: TestContext) {
    const s3Objects = new Map<string, { body: Buffer; etag: string; contentType: string; lastModified: string }>();
    const davDirs = new Set<string>(["/dav", "/dav/我的云盘"]);
    const davFiles = new Map<string, { body: Buffer; etag: string; lastModified: string }>();
    let rev = 0;

    const server = createServer(async (req, res) => {
        const parsed = new URL(req.url!, "http://127.0.0.1");
        const decodedPath =
            parsed.pathname
                .replace(/\/+$/, "")
                .split("/")
                .map((seg) => (seg ? decodeURIComponent(seg) : ""))
                .join("/") || "/";

        // WebDAV 分支：/dav/...
        if (decodedPath === "/dav" || decodedPath.startsWith("/dav/")) {
            const auth = req.headers.authorization ?? "";
            if (!auth.startsWith("Basic ")) {
                res.writeHead(401).end();
                return;
            }
            if (req.method === "MKCOL") {
                if (decodedPath === "/dav") {
                    res.writeHead(403).end();
                    return;
                }
                if (davDirs.has(decodedPath)) {
                    res.writeHead(405).end();
                    return;
                }
                const parent = decodedPath.slice(0, decodedPath.lastIndexOf("/")) || "/";
                if (!davDirs.has(parent)) {
                    res.writeHead(409).end();
                    return;
                }
                davDirs.add(decodedPath);
                res.writeHead(201).end();
                return;
            }
            if (req.method === "PROPFIND") {
                if (!davDirs.has(decodedPath)) {
                    res.writeHead(404).end();
                    return;
                }
                const depth = req.headers.depth ?? "0";
                const selfHref = decodedPath.split("/").map((s, i) => (i === 0 ? "" : encodeRfc3986(s))).join("/") + "/";
                const responses = [
                    `<d:response><d:href>${selfHref}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
                ];
                if (depth !== "0") {
                    for (const dir of davDirs) {
                        if (dir.startsWith(`${decodedPath}/`) && !dir.slice(decodedPath.length + 1).includes("/")) {
                            const href = dir.split("/").map((s, i) => (i === 0 ? "" : encodeRfc3986(s))).join("/") + "/";
                            responses.push(
                                `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`,
                            );
                        }
                    }
                    for (const [filePath, item] of davFiles.entries()) {
                        if (filePath.startsWith(`${decodedPath}/`) && !filePath.slice(decodedPath.length + 1).includes("/")) {
                            const href = filePath.split("/").map((s, i) => (i === 0 ? "" : encodeRfc3986(s))).join("/");
                            responses.push(
                                `<d:response><d:href>${href}</d:href><d:propstat><d:prop><d:getcontentlength>${item.body.byteLength}</d:getcontentlength><d:getlastmodified>${item.lastModified}</d:getlastmodified><d:getetag>${item.etag}</d:getetag><d:resourcetype/></d:prop><d:status>HTTP/1.1 200 OK</d:status></D:propstat></d:response>`.replace("</D:propstat>", "</d:propstat>"),
                            );
                        }
                    }
                }
                res.writeHead(207, { "Content-Type": "application/xml; charset=utf-8" }).end(
                    `<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:">${responses.join("")}</d:multistatus>`,
                );
                return;
            }
            if (req.method === "PUT") {
                const parent = decodedPath.slice(0, decodedPath.lastIndexOf("/")) || "/";
                if (!davDirs.has(parent)) {
                    res.writeHead(409).end();
                    return;
                }
                const chunks: Buffer[] = [];
                for await (const c of req) chunks.push(c as Buffer);
                const etag = `"dav-${++rev}"`;
                davFiles.set(decodedPath, { body: Buffer.concat(chunks), etag, lastModified: new Date().toUTCString() });
                res.writeHead(201, { ETag: etag }).end();
                return;
            }
            if (req.method === "GET") {
                const found = davFiles.get(decodedPath);
                if (!found) {
                    res.writeHead(404).end();
                    return;
                }
                res.writeHead(200, { ETag: found.etag, "Last-Modified": found.lastModified }).end(found.body);
                return;
            }
            if (req.method === "DELETE") {
                davFiles.delete(decodedPath);
                res.writeHead(204).end();
                return;
            }
        }

        // S3 分支（Path-style：/test-bucket/...）
        const auth = req.headers.authorization ?? "";
        if (!auth.startsWith("AWS4-HMAC-SHA256 ") || !req.headers["x-amz-date"] || !req.headers["x-amz-content-sha256"]) {
            res.writeHead(403, { "Content-Type": "application/xml" }).end(
                "<Error><Code>SignatureDoesNotMatch</Code><Message>Invalid SigV4</Message></Error>",
            );
            return;
        }
        const bucketPrefix = "/test-bucket";
        if (decodedPath !== bucketPrefix && !decodedPath.startsWith(`${bucketPrefix}/`)) {
            res.writeHead(404, { "Content-Type": "application/xml" }).end(
                "<Error><Code>NoSuchBucket</Code><Message>Bucket missing</Message></Error>",
            );
            return;
        }
        if (req.method === "GET" && parsed.searchParams.get("list-type") === "2") {
            const prefix = parsed.searchParams.get("prefix") ?? "";
            const entries: string[] = [];
            for (const [key, obj] of s3Objects.entries()) {
                if (!prefix || key.startsWith(prefix)) {
                    const xmlSafeKey = key.replace(/&/g, "&amp;").replace(/</g, "&lt;");
                    entries.push(
                        `<Contents><Key>${xmlSafeKey}</Key><LastModified>${obj.lastModified}</LastModified><ETag>${obj.etag.replace(/"/g, "&quot;")}</ETag><Size>${obj.body.byteLength}</Size></Contents>`,
                    );
                }
            }
            res.writeHead(200, { "Content-Type": "application/xml" }).end(
                `<?xml version="1.0" encoding="UTF-8"?><ListBucketResult><IsTruncated>false</IsTruncated>${entries.join("")}</ListBucketResult>`,
            );
            return;
        }
        const objectKey = decodedPath.slice(bucketPrefix.length + 1);
        if (req.method === "PUT") {
            const existing = s3Objects.get(objectKey);
            if (req.headers["if-none-match"] === "*" && existing) {
                res.writeHead(412, { "Content-Type": "application/xml" }).end("<Error><Code>PreconditionFailed</Code></Error>");
                return;
            }
            if (req.headers["if-match"] && existing && existing.etag !== req.headers["if-match"]) {
                res.writeHead(412, { "Content-Type": "application/xml" }).end("<Error><Code>PreconditionFailed</Code></Error>");
                return;
            }
            const chunks: Buffer[] = [];
            for await (const c of req) chunks.push(c as Buffer);
            const etag = `"s3-${++rev}"`;
            s3Objects.set(objectKey, {
                body: Buffer.concat(chunks),
                etag,
                contentType: String(req.headers["content-type"] ?? "application/octet-stream"),
                lastModified: new Date().toISOString(),
            });
            res.writeHead(200, { ETag: etag }).end();
            return;
        }
        if (req.method === "GET") {
            const found = s3Objects.get(objectKey);
            if (!found) {
                res.writeHead(404, { "Content-Type": "application/xml" }).end("<Error><Code>NoSuchKey</Code></Error>");
                return;
            }
            res.writeHead(200, {
                ETag: found.etag,
                "Content-Type": found.contentType,
                "Last-Modified": found.lastModified,
            }).end(found.body);
            return;
        }
        if (req.method === "DELETE") {
            s3Objects.delete(objectKey);
            res.writeHead(204).end();
            return;
        }
        res.writeHead(405).end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(async () => {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    const origin = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    return { origin, s3Objects, davFiles };
}

test("三向冲突判定算法准确区分新建、无变化、快进推送、快进拉取与双端分叉冲突", () => {
    assert.deepEqual(
        evaluateCanvasConflict({ localHash: "h1", localUpdatedAt: "2026-12-14T10:00:00Z", remoteHash: null }),
        { action: "push-create" },
    );
    assert.deepEqual(
        evaluateCanvasConflict({ localHash: "h1", localUpdatedAt: "2026-12-14T10:00:00Z", remoteHash: "h1" }),
        { action: "up-to-date" },
    );
    assert.deepEqual(
        evaluateCanvasConflict({
            localHash: "h2",
            localUpdatedAt: "2026-12-14T10:05:00Z",
            remoteHash: "h1",
            baseSyncedHash: "h1",
        }),
        { action: "fast-forward-push" },
    );
    assert.deepEqual(
        evaluateCanvasConflict({
            localHash: "h1",
            localUpdatedAt: "2026-12-14T10:00:00Z",
            remoteHash: "h2",
            baseSyncedHash: "h1",
        }),
        { action: "fast-forward-pull" },
    );
    assert.deepEqual(
        evaluateCanvasConflict({
            localHash: "h-local",
            localUpdatedAt: "2026-12-14T10:01:00Z",
            remoteHash: "h-remote",
            remoteUpdatedAt: "2026-12-14T10:09:00Z",
            baseSyncedHash: "h-base",
        }),
        { action: "conflict", newerSide: "remote" },
    );
    // 首次绑定已有远端同 ID 画布且内容不一致时绝不静默覆盖
    assert.deepEqual(
        evaluateCanvasConflict({
            localHash: "h-local",
            localUpdatedAt: "2026-12-14T10:12:00Z",
            remoteHash: "h-remote",
            remoteUpdatedAt: "2026-12-14T10:09:00Z",
            baseSyncedHash: null,
        }),
        { action: "conflict", newerSide: "local" },
    );
});

test("S3 与 WebDAV 双引擎连通探测、画布同步、冲突保护、历史版本保留 N 裁剪与安全回滚保护副本全闭环", async (t: TestContext) => {
    await useCanvasStore.getState().load();
    const { origin, s3Objects } = await startMockS3AndWebdavServer(t);

    const s3Prefs = {
        ...structuredClone(defaultCloudSyncPreferences),
        engine: "s3" as const,
        useWorkspaceObjectStorage: false,
        syncPrefix: "studio-sync",
        keepHistory: true,
        maxSnapshots: 3,
        s3: {
            provider: "s3" as const,
            endpoint: origin,
            region: "ap-guangzhou",
            bucket: "test-bucket",
            prefix: "studio-sync",
            accessKeyId: "AKID_DEMO_123",
            secretAccessKey: "SK_SUPER_SECRET_CLOUD_999999",
            publicBaseUrl: "https://share.cger.example.com",
            forcePathStyle: true,
        },
    };

    const davPrefs = {
        ...structuredClone(defaultCloudSyncPreferences),
        engine: "webdav" as const,
        useWorkspaceObjectStorage: false,
        webdav: {
            url: `${origin}/dav`,
            directory: "我的云盘/无限画布/多级目录 (测试)",
            username: "director@example.com",
            password: "DAV_SECRET_PASSWORD_777777",
        },
    };

    // 1. 测试 S3 与 WebDAV 双引擎一键连接探测
    const s3Driver = createCloudStorageDriver({ engine: "s3", ...s3Prefs.s3 });
    const s3Test = await s3Driver.testConnection();
    assert.equal(s3Test.ok, true);

    const davDriver = createCloudStorageDriver({ engine: "webdav", ...davPrefs.webdav });
    const davTest = await davDriver.testConnection();
    assert.equal(davTest.ok, true);

    // 2. 创建本地画布并执行 4 次增量编辑同步，验证最多保留最近 N=3 个历史快照
    const projectId = useCanvasStore.getState().createProject("落日短片分镜");
    t.after(async () => {
        useCanvasStore.getState().replaceProjects([], []);
        await useCanvasStore.getState().flush();
    });

    const hashes: string[] = [];
    for (let step = 1; step <= 4; step++) {
        useCanvasStore.getState().updateProject(projectId, {
            nodes: Array.from({ length: step }, (_, idx) => ({
                id: `node-${idx + 1}`,
                type: "text",
                title: `第 ${idx + 1} 镜`,
                position: { x: idx * 300, y: 0 },
                width: 260,
                height: 160,
                metadata: { content: `镜头内容 v${step}` },
            })),
        });
        const res = await syncProjectWithCloud({ projectId, prefs: s3Prefs });
        assert.equal(res.status, "pushed");
        hashes.push(res.contentHash);
    }

    // 再次同步未变化画布应返回 up-to-date
    const noOp = await syncProjectWithCloud({ projectId, prefs: s3Prefs });
    assert.equal(noOp.status, "up-to-date");

    // 验证历史快照已被自动裁剪为最近 3 版
    const history = await listProjectSnapshots({ projectId, prefs: s3Prefs });
    assert.equal(history.length, 3);
    assert.equal(history[0].nodeCount, 4);
    assert.equal(history[2].nodeCount, 2);

    // 验证云端画布列表与密钥零泄露（云端 JSON 绝不含 SK）
    const cloudList = await listCloudProjects({ prefs: s3Prefs });
    assert.equal(cloudList.length, 1);
    assert.equal(cloudList[0].projectId, projectId);
    for (const obj of s3Objects.values()) {
        assert.equal(obj.body.toString("utf8").includes("SK_SUPER_SECRET_CLOUD_999999"), false);
    }

    // 3. 模拟另一台设备修改了云端 latest.json，同时本机也做了新修改 -> 触发冲突保护（绝不静默覆盖！）
    const latestKey = `studio-sync/projects/${projectId}/latest.json`;
    const remoteLatest = JSON.parse(s3Objects.get(latestKey)!.body.toString("utf8"));
    remoteLatest.contentHash = "remote-other-device-hash-abcdef123456";
    remoteLatest.updatedAt = new Date(Date.now() + 60_000).toISOString();
    remoteLatest.nodeCount = 9;
    remoteLatest.document.nodes.push({
        id: "remote-node",
        type: "text",
        title: "另一台设备新增镜头",
        position: { x: 900, y: 0 },
        width: 240,
        height: 140,
        metadata: { content: "远端新增" },
    });
    s3Objects.set(latestKey, {
        ...s3Objects.get(latestKey)!,
        body: Buffer.from(JSON.stringify(remoteLatest), "utf8"),
        etag: '"s3-other-device"',
    });

    useCanvasStore.getState().updateProject(projectId, {
        title: "落日短片分镜（本机未同步修改）",
    });

    const conflictRes = await syncProjectWithCloud({ projectId, prefs: s3Prefs, strategy: "check" });
    assert.equal(conflictRes.status, "conflict");
    if (conflictRes.status === "conflict") {
        assert.equal(conflictRes.conflict.remoteNodeCount, 9);
        assert.equal(conflictRes.conflict.newerSide, "remote");
    }

    // 选择「保留两者」解决冲突：本地修改另存为新副本，主项目更新为云端版
    const beforeCount = useCanvasStore.getState().projects.length;
    const resolved = await syncProjectWithCloud({ projectId, prefs: s3Prefs, strategy: "keep-both" });
    assert.equal(resolved.status, "kept-both");
    assert.equal(useCanvasStore.getState().projects.length, beforeCount + 1);
    assert.ok(useCanvasStore.getState().openProject(projectId)?.nodes.some((n) => n.id === "remote-node"));

    // 4. 安全回滚到历史第 2 镜版本：验证回滚前自动生成本地保护备份 + 云端 pre-rollback-guard 快照
    const targetSnap = history.find((item) => item.nodeCount === 2)!;
    const projectsBeforeRollback = useCanvasStore.getState().projects.length;
    const rolledBack = await rollbackToCloudSnapshot({
        projectId,
        snapshotKey: targetSnap.key,
        prefs: s3Prefs,
    });
    assert.ok(rolledBack.localBackupProjectId);
    assert.ok(rolledBack.cloudGuardSnapshotKey);
    assert.equal(useCanvasStore.getState().projects.length, projectsBeforeRollback + 1);
    assert.equal(useCanvasStore.getState().openProject(projectId)?.nodes.length, 2);

    // 5. WebDAV 引擎同样支持完整同步与另存拉取
    const davSync = await syncProjectWithCloud({ projectId, prefs: davPrefs });
    assert.equal(davSync.status, "pushed");
    const davPulled = await pullCloudProject({ projectId, asNewCopy: true, prefs: davPrefs });
    assert.notEqual(davPulled.projectId, projectId);
    assert.equal(useCanvasStore.getState().openProject(davPulled.projectId)?.nodes.length, 2);
});

test("一键上传云分享 HTML 彻底脱敏所有模型密钥、云存储密钥、本机路径与 </script> 注入并产出公开链接", async (t: TestContext) => {
    await useCanvasStore.getState().load();
    const { origin, s3Objects } = await startMockS3AndWebdavServer(t);

    const prevConfig = useConfigStore.getState().config;
    const prevWsStorage = useWorkspaceConfigStore.getState().objectStorage;
    useConfigStore.setState({
        config: {
            ...defaultConfig,
            apiKey: "sk-root-SECRET_OPENAI_KEY_11111111",
            channels: [
                {
                    id: "c1",
                    name: "私有渠道",
                    baseUrl: "https://private-gateway.internal",
                    groups: [{ id: "g1", name: "主力组", apiKey: "cger-subkey-ULTRA_SECRET_22222222", models: [] }],
                },
            ],
        },
    });
    useWorkspaceConfigStore.setState({
        objectStorage: {
            provider: "s3",
            endpoint: origin,
            region: "auto",
            bucket: "test-bucket",
            prefix: "public-shares",
            accessKeyId: "AKIA_SHARE_KEY_123456",
            secretAccessKey: "R2_ULTRA_SECRET_ACCESS_KEY_33333333",
            securityToken: "STS_TEMP_SECRET_TOKEN_44444444",
            publicBaseUrl: "https://share.cger.studio",
            forcePathStyle: true,
            signedRead: false,
        },
    });
    t.after(() => {
        useConfigStore.setState({ config: prevConfig });
        useWorkspaceConfigStore.setState({ objectStorage: prevWsStorage });
    });

    const projectId = useCanvasStore.getState().createProject("落日 · 导演阐述 </script><script>alert(1)</script>");
    t.after(async () => {
        useCanvasStore.getState().replaceProjects([], []);
        await useCanvasStore.getState().flush();
    });

    useCanvasStore.getState().updateProject(projectId, {
        nodes: [
            {
                id: "n1",
                type: "text",
                title: "镜头笔记 sk-proj-9876543210abcdefghijklm",
                position: { x: 100, y: 120 },
                width: 320,
                height: 200,
                metadata: {
                    content: "傍晚落日海滩\u2028参考路径 /Volumes/StudioDisk/secret-project/shot1.mp4 与 C:\\Users\\admin\\secret.txt\n密钥 cger-subkey-ULTRA_SECRET_22222222 </script>",
                    prompt: "cinematic sunset, Bearer my-secret-bearer-token-999999",
                    apiKey: "MUST_BE_STRIPPED_KEY_55555555",
                    secretAccessKey: "R2_ULTRA_SECRET_ACCESS_KEY_33333333",
                } as Record<string, unknown>,
            },
        ],
    });

    const shareResult = await uploadCloudShareHtml({
        projectId,
        shareOptions: { scope: "all", text: true, prompt: true, params: true },
    });

    assert.match(shareResult.url, /^https:\/\/share\.cger\.studio\/public-shares\/canvas-html-shares\/\d{4}-\d{2}-\d{2}\//);
    assert.ok(shareResult.url.endsWith(".html"));
    assert.equal(shareResult.stepCount, 1);

    const uploadedEntry = [...s3Objects.entries()].find(([k]) => k.includes("canvas-html-shares/"));
    assert.ok(uploadedEntry);
    const uploadedHtml = uploadedEntry[1].body.toString("utf8");

    // 核心安全红线断言：任何密钥、本机路径与未转义 </script> 均不得出现在分享 HTML 中
    for (const forbidden of [
        "sk-root-SECRET_OPENAI_KEY_11111111",
        "cger-subkey-ULTRA_SECRET_22222222",
        "R2_ULTRA_SECRET_ACCESS_KEY_33333333",
        "STS_TEMP_SECRET_TOKEN_44444444",
        "MUST_BE_STRIPPED_KEY_55555555",
        "sk-proj-9876543210abcdefghijklm",
        "my-secret-bearer-token-999999",
        "/Volumes/StudioDisk/secret-project",
        "C:\\Users\\admin\\secret.txt",
        "<script>alert(1)</script>",
    ]) {
        assert.equal(uploadedHtml.includes(forbidden), false, `分享 HTML 不应包含敏感内容: ${forbidden}`);
    }
    assert.ok(uploadedHtml.includes("傍晚落日海滩"));

    // 同时验证私有桶临时预签名分享链接模式
    useWorkspaceConfigStore.setState({
        objectStorage: {
            ...useWorkspaceConfigStore.getState().objectStorage,
            publicBaseUrl: "",
            signedRead: true,
            expiresSeconds: "3600",
        },
    });
    const signedShare = await uploadCloudShareHtml({
        projectId,
        shareOptions: { scope: "all", text: true, prompt: false, params: false },
    });
    assert.equal(signedShare.signedRead, true);
    assert.match(signedShare.url, /X-Amz-Signature=[a-f0-9]{64}/);
    assert.equal(signedShare.url.includes("R2_ULTRA_SECRET_ACCESS_KEY_33333333"), false);
});

test("Windows (win32) 跨平台兼容：云同步反斜杠目录自动转 POSIX /（Mac/Win 互通无断链），且云分享彻底脱敏 C:/、Program Files (x86)、UNC、JSON 双转义路径与含 \\\\ 的 CRLF 凭据", async (t: TestContext) => {
    await useCanvasStore.getState().load();
    const { origin, s3Objects, davFiles } = await startMockS3AndWebdavServer(t);

    const prevConfig = useConfigStore.getState().config;
    const prevWsStorage = useWorkspaceConfigStore.getState().objectStorage;

    // 模拟 Windows 用户填写带反斜杠的云前缀、含反斜杠的域密码/密钥及 CRLF 文本
    const winSecretWithBackslash = "WINCORP\\sk_backslash_secret_888888";
    useConfigStore.setState({
        config: {
            ...defaultConfig,
            apiKey: winSecretWithBackslash,
        },
    });
    useWorkspaceConfigStore.setState({
        objectStorage: {
            provider: "s3",
            endpoint: origin,
            region: "auto",
            bucket: "test-bucket",
            prefix: "\\win-team\\无限画布\\",
            accessKeyId: "AKIA_WIN_TEST_1234",
            secretAccessKey: "WIN_R2_SECRET_KEY\\WITH_SLASH_777777",
            publicBaseUrl: "https://share.cger.studio",
            forcePathStyle: true,
            signedRead: false,
        },
    });
    t.after(async () => {
        useConfigStore.setState({ config: prevConfig });
        useWorkspaceConfigStore.setState({ objectStorage: prevWsStorage });
        useCanvasStore.getState().replaceProjects([], []);
        await useCanvasStore.getState().flush();
    });

    const projectId = useCanvasStore.getState().createProject("Windows 跨平台分镜测试");
    useCanvasStore.getState().updateProject(projectId, {
        nodes: [
            {
                id: "win-node-1",
                type: "text",
                title: "Windows 素材笔记 C:\\Program Files (x86)\\CGER\\tool.exe",
                position: { x: 80, y: 100 },
                width: 360,
                height: 220,
                metadata: {
                    content: [
                        "镜头一：傍晚雨街（保留公开参考图 https://cdn.cger.studio/public/rain.png）",
                        "本机盘符1：D:\\影视工程\\第02集\\shot_01.mp4",
                        "正斜杠盘符：C:/Program Files (x86)/CGER Canvas/cache/frame.png",
                        "JSON 双转义：{\"local\":\"C:\\\\Users\\\\Administrator\\\\Desktop\\\\secret.txt\"}",
                        "UNC 局域网盘：\\\\StudioNAS\\共享素材\\角色A.png 与 \\\\\\\\10.0.0.8\\\\render\\\\out.mov",
                        "文件协议：file:///C:/Users/Director/Documents/outline.md",
                        `内嵌反斜杠密钥：${winSecretWithBackslash}`,
                    ].join("\r\n"),
                    prompt: "rainy neon street\r\nBearer win-crlf-bearer-secret-666666\r\n",
                },
            },
        ],
    });

    // 1. S3 同步：即使配置了 Windows 反斜杠前缀，落入 S3 的所有 Object Key 必须 100% 为 POSIX '/'（绝不含 '\'）
    const s3Prefs = {
        ...structuredClone(defaultCloudSyncPreferences),
        engine: "s3" as const,
        useWorkspaceObjectStorage: true,
        syncPrefix: "projects-sync\\win-client",
    };
    const s3Res = await syncProjectWithCloud({ projectId, prefs: s3Prefs });
    assert.equal(s3Res.status, "pushed");
    assert.ok(s3Objects.size > 0);
    for (const key of s3Objects.keys()) {
        assert.equal(key.includes("\\"), false, `S3 Object Key 严禁出现 Windows 反斜杠: ${key}`);
    }
    assert.ok(s3Objects.has(`win-team/无限画布/projects-sync/win-client/projects/${projectId}/latest.json`));

    // 2. WebDAV 同步：Windows 反斜杠远程目录自动转为 POSIX '/' 多级目录，Mac 客户端可直接拉取
    const davPrefs = {
        ...structuredClone(defaultCloudSyncPreferences),
        engine: "webdav" as const,
        useWorkspaceObjectStorage: false,
        webdav: {
            url: `${origin}/dav`,
            directory: "我的云盘\\Windows同步\\分镜组",
            username: "win-user",
            password: "WIN\\DAV_PASS_999999",
        },
    };
    const davRes = await syncProjectWithCloud({ projectId, prefs: davPrefs });
    assert.equal(davRes.status, "pushed");
    for (const davPath of davFiles.keys()) {
        assert.equal(davPath.includes("\\"), false, `WebDAV 路径严禁出现 Windows 反斜杠: ${davPath}`);
    }
    const macPulled = await pullCloudProject({
        projectId,
        asNewCopy: true,
        prefs: {
            ...davPrefs,
            webdav: { ...davPrefs.webdav, directory: "我的云盘/Windows同步/分镜组" },
        },
    });
    assert.equal(useCanvasStore.getState().openProject(macPulled.projectId)?.nodes.length, 1);

    // 3. 云端分享 HTML：验证所有 Windows 路径形态、JSON 转义反斜杠密钥与 CRLF 均被彻底脱敏，且分享 URL 无反斜杠
    const shareRes = await uploadCloudShareHtml({
        projectId,
        prefs: s3Prefs,
        shareOptions: { scope: "all", text: true, prompt: true, params: true },
    });
    assert.equal(shareRes.url.includes("\\"), false);
    assert.equal(shareRes.url.includes("%5C"), false);
    assert.match(shareRes.url, /^https:\/\/share\.cger\.studio\/win-team\/%E6%97%A0%E9%99%90%E7%94%BB%E5%B8%83\/canvas-html-shares\//);

    const htmlEntry = [...s3Objects.entries()].find(([k]) => k.includes("canvas-html-shares/") && k.includes("Windows"));
    assert.ok(htmlEntry);
    const html = htmlEntry[1].body.toString("utf8");

    assert.ok(html.includes("镜头一：傍晚雨街"));
    for (const forbidden of [
        "Program Files (x86)",
        "D:\\影视工程",
        "D:\\\\影视工程",
        "C:/Program Files",
        "C:\\\\Users\\\\Administrator",
        "StudioNAS",
        "10.0.0.8",
        "file:///C:/Users",
        "WINCORP\\sk_backslash_secret_888888",
        "WINCORP\\\\sk_backslash_secret_888888",
        "WIN_R2_SECRET_KEY\\WITH_SLASH_777777",
        "WIN_R2_SECRET_KEY\\\\WITH_SLASH_777777",
        "win-crlf-bearer-secret-666666",
    ]) {
        assert.equal(html.includes(forbidden), false, `Windows 云分享 HTML 泄露敏感路径或凭据: ${forbidden}`);
    }

    // 4. 直接验证 hardenEmbeddedHtmlScripts 对 JSON 双转义反斜杠密钥与带空格 Windows 路径的二次防漏网能力
    const rawEmbedded = `<script id="snapshot" type="application/json">{"cover":"https://cdn.cger.studio/public/rain.png","bin":"C:\\\\Program Files (x86)\\\\CGER Canvas\\\\node.exe","unc":"\\\\\\\\StudioNAS\\\\share\\\\shot.mp4","cred":${JSON.stringify(winSecretWithBackslash)}}</script>`;
    const hardened = hardenEmbeddedHtmlScripts(rawEmbedded, [winSecretWithBackslash]);
    assert.ok(hardened.includes("https://cdn.cger.studio/public/rain.png"));
    assert.equal(hardened.includes("Program Files (x86)"), false);
    assert.equal(hardened.includes("StudioNAS"), false);
    assert.equal(hardened.includes("sk_backslash_secret_888888"), false);
});
