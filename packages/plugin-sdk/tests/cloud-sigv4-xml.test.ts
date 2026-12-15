import assert from "node:assert/strict";
import { test } from "node:test";
import {
    EMPTY_PAYLOAD_SHA256,
    buildS3PublicReadUrl,
    buildS3Url,
    canonicalizeQuery,
    canonicalizeS3Pathname,
    deriveAwsSigningKey,
    diagnoseCloudStorageError,
    encodeRfc3986,
    normalizeObjectKeySegments,
    normalizePosixCloudPath,
    parseS3ErrorXml,
    parseS3ListObjectsV2,
    parseWebdavMultistatus,
    parseXmlSafe,
    presignAwsV4Url,
    redactLocalPaths,
    redactSecrets,
    signAwsV4,
    toHex,
} from "../src/index";

test("AWS Signature V4 标准测试向量签名与密钥派生完全一致", async () => {
    const iamSecret = "wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY";
    const s3Secret = "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY";
    const now = new Date("2013-05-24T00:00:00.000Z");

    const derived = await deriveAwsSigningKey(iamSecret, "20150830", "us-east-1", "iam");
    assert.equal(toHex(derived), "c4afb1cc5771d871763a393e44b703571b55cc28424d1a5e86da6ed3c154a4b9");

    const signed = await signAwsV4({
        url: "https://examplebucket.s3.amazonaws.com/test.txt",
        method: "GET",
        headers: { Range: "bytes=0-9" },
        now,
        credentials: {
            accessKeyId: "AKIAIOSFODNN7EXAMPLE",
            secretAccessKey: s3Secret,
            region: "us-east-1",
            service: "s3",
        },
    });

    assert.equal(signed.amzDate, "20130524T000000Z");
    assert.equal(signed.payloadHash, EMPTY_PAYLOAD_SHA256);
    assert.equal(signed.signedHeaders, "host;range;x-amz-content-sha256;x-amz-date");
    assert.equal(signed.signature, "f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41");
    assert.equal(
        signed.headers.authorization,
        "AWS4-HMAC-SHA256 Credential=AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request, SignedHeaders=host;range;x-amz-content-sha256;x-amz-date, Signature=f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41",
    );
});

test("AWS SigV4 严格编码中文与 RFC 3986 特殊字符，wire URL 与 CanonicalRequest 字节级一致", async () => {
    assert.equal(encodeRfc3986("分镜 (1)!*'test+v2"), "%E5%88%86%E9%95%9C%20%281%29%21%2A%27test%2Bv2");
    assert.equal(canonicalizeS3Pathname("/我的画布/第1集 (终版)!.json"), "/%E6%88%91%E7%9A%84%E7%94%BB%E5%B8%83/%E7%AC%AC1%E9%9B%86%20%28%E7%BB%88%E7%89%88%29%21.json");
    assert.equal(canonicalizeQuery({ prefix: "画布 A/B", "list-type": "2", marker: "" }), "list-type=2&marker=&prefix=%E7%94%BB%E5%B8%83%20A%2FB");

    const now = new Date("2026-12-14T10:00:00.000Z");
    const signed = await signAwsV4({
        url: "https://demo-1250000000.cos.ap-guangzhou.myqcloud.com/cger/落日 (v1)!.json",
        method: "PUT",
        query: { "x-id": "PutObject" },
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: '{"ok":true}',
        now,
        credentials: {
            accessKeyId: "AKIDEXAMPLE123456",
            secretAccessKey: "SecretKeyExample987654",
            securityToken: "sts-token-xyz",
            region: "ap-guangzhou",
        },
    });
    assert.ok(signed.url.includes("%E8%90%BD%E6%97%A5%20%28v1%29%21.json?x-id=PutObject"));
    assert.equal(signed.headers["x-amz-security-token"], "sts-token-xyz");
    assert.ok(signed.signedHeaders.includes("x-amz-security-token"));

    const presigned = await presignAwsV4Url({
        url: "https://bucket.r2.cloudflarestorage.com/shares/落日 (分享).html",
        expiresSeconds: 7200,
        now,
        credentials: {
            accessKeyId: "R2AK",
            secretAccessKey: "R2SK",
            region: "auto",
        },
    });
    assert.match(presigned, /X-Amz-Algorithm=AWS4-HMAC-SHA256/);
    assert.match(presigned, /X-Amz-Expires=7200/);
    assert.match(presigned, /X-Amz-Signature=[a-f0-9]{64}$/);
});

test("S3 Virtual-hosted 与 Path-style 双寻址兼容 OSS / COS / R2 / MinIO 且自动防桶名重复拼接", () => {
    // Virtual-hosted style（且用户误将桶名填进 Endpoint 时不重复拼接）
    const ossDup = buildS3Url(
        {
            provider: "oss",
            endpoint: "https://film-assets.oss-cn-hangzhou.aliyuncs.com",
            region: "cn-hangzhou",
            bucket: "film-assets",
            prefix: "/sync/projects/",
            forcePathStyle: false,
        },
        "落日/latest.json",
    );
    assert.equal(ossDup.url.href, "https://film-assets.oss-cn-hangzhou.aliyuncs.com/sync/projects/%E8%90%BD%E6%97%A5/latest.json");
    assert.equal(ossDup.region, "oss-cn-hangzhou");

    // Path-style（Cloudflare R2 & IP 直连 MinIO）
    const r2 = buildS3Url(
        {
            endpoint: "https://acc123.r2.cloudflarestorage.com",
            region: "",
            bucket: "cger-vault",
            prefix: "v1",
            forcePathStyle: true,
        },
        "a+b.json",
    );
    assert.equal(r2.url.href, "https://acc123.r2.cloudflarestorage.com/cger-vault/v1/a%2Bb.json");
    assert.equal(r2.region, "auto");

    const minioIp = buildS3Url(
        {
            endpoint: "http://192.168.1.50:9000",
            region: "",
            bucket: "studio",
            forcePathStyle: false, // IP 字面量自动切换为 Path-style
        },
        "shot.png",
    );
    assert.equal(minioIp.url.href, "http://192.168.1.50:9000/studio/shot.png");

    const publicUrl = buildS3PublicReadUrl(
        {
            endpoint: "https://acc123.r2.cloudflarestorage.com",
            region: "auto",
            bucket: "cger-vault",
            prefix: "shares",
            publicBaseUrl: "https://cdn.cger.example.com/public/",
            forcePathStyle: true,
        },
        "2026-12-14/落日.html",
    );
    assert.equal(publicUrl, "https://cdn.cger.example.com/public/shares/2026-12-14/%E8%90%BD%E6%97%A5.html");
});

test("WebDAV Multi-Status 与 S3 XML 解析器大小写/命名空间无关，并拦截 XXE 实体注入", () => {
    assert.throws(() => parseXmlSafe('<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><root>&xxe;</root>'), /XML_DOCTYPE_FORBIDDEN/);

    const mixedNamespaceDavXml = `<?xml version="1.0" encoding="utf-8"?>
    <ns0:MultiStatus xmlns:ns0="DAV:" xmlns:lp1="http://apache.org/dav/props/">
      <ns0:Response>
        <ns0:Href>/dav/%E6%88%91%E7%9A%84%E5%9D%9A%E6%9E%9C%E4%BA%91/cger-sync/</ns0:Href>
        <ns0:PropStat>
          <ns0:Prop><ns0:ResourceType><ns0:Collection/></ns0:ResourceType></ns0:Prop>
          <ns0:Status>HTTP/1.1 200 OK</ns0:Status>
        </ns0:PropStat>
      </ns0:Response>
      <ns0:Response>
        <ns0:Href>https://dav.example.com/dav/%E6%88%91%E7%9A%84%E5%9D%9A%E6%9E%9C%E4%BA%91/cger-sync/%E8%90%BD%E6%97%A5%20%281%29.json</ns0:Href>
        <ns0:PropStat>
          <ns0:Prop><lp1:executable>F</lp1:executable></ns0:Prop>
          <ns0:Status>HTTP/1.1 404 Not Found</ns0:Status>
        </ns0:PropStat>
        <ns0:PropStat>
          <ns0:Prop>
            <ns0:GetContentLength>4096</ns0:GetContentLength>
            <ns0:GetLastModified>Mon, 14 Dec 2026 10:00:00 GMT</ns0:GetLastModified>
            <ns0:GetETag>W/"etag-weak-123"</ns0:GetETag>
            <ns0:ResourceType/>
          </ns0:Prop>
          <ns0:Status>HTTP/1.1 200 OK</ns0:Status>
        </ns0:PropStat>
      </ns0:Response>
      <ns0:Response>
        <ns0:Href>/dav/%E6%88%91%E7%9A%84%E5%9D%9A%E6%9E%9C%E4%BA%91/cger-sync/projects/</ns0:Href>
        <ns0:PropStat>
          <ns0:Prop><ns0:ResourceType><ns0:collection/></ns0:ResourceType></ns0:Prop>
          <ns0:Status>HTTP/1.1 200 OK</ns0:Status>
        </ns0:PropStat>
      </ns0:Response>
    </ns0:MultiStatus>`;

    const entries = parseWebdavMultistatus(mixedNamespaceDavXml, "/dav/我的坚果云/cger-sync");
    assert.equal(entries.length, 2);
    assert.equal(entries[0].name, "落日 (1).json");
    assert.equal(entries[0].isDirectory, false);
    assert.equal(entries[0].size, 4096);
    assert.equal(entries[0].etag, '"etag-weak-123"');
    assert.equal(entries[0].weakEtag, true);
    assert.equal(entries[1].name, "projects");
    assert.equal(entries[1].isDirectory, true);

    const s3ListXml = `<?xml version="1.0" encoding="UTF-8"?>
    <ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
      <IsTruncated>true</IsTruncated>
      <NextContinuationToken>tok-2&amp;more</NextContinuationToken>
      <Contents>
        <Key>sync/projects/p1/latest.json</Key>
        <LastModified>2026-12-14T10:05:00.000Z</LastModified>
        <ETag>&quot;abc123def&quot;</ETag>
        <Size>2048</Size>
      </Contents>
    </ListBucketResult>`;
    const s3Parsed = parseS3ListObjectsV2(s3ListXml);
    assert.equal(s3Parsed.isTruncated, true);
    assert.equal(s3Parsed.nextContinuationToken, "tok-2&more");
    assert.equal(s3Parsed.contents.length, 1);
    assert.equal(s3Parsed.contents[0].etag, '"abc123def"');
    assert.equal(s3Parsed.contents[0].size, 2048);

    const errParsed = parseS3ErrorXml(`<Error><Code>SignatureDoesNotMatch</Code><Message>The request signature we calculated does not match.</Message></Error>`);
    assert.equal(errParsed?.code, "SignatureDoesNotMatch");
});

test("密钥脱敏与中文错误诊断绝不泄露明文密钥", () => {
    const raw = "请求 https://user:MyDavPass123@dav.example.com/a?X-Amz-Signature=deadbeef999&api_key=sk-live-1234567890abcdefghijklmnop 失败，密钥 CustomSecretKey888";
    const safe = redactSecrets(raw, ["CustomSecretKey888"]);
    assert.equal(safe.includes("MyDavPass123"), false);
    assert.equal(safe.includes("deadbeef999"), false);
    assert.equal(safe.includes("sk-live-1234567890"), false);
    assert.equal(safe.includes("CustomSecretKey888"), false);

    const msg = diagnoseCloudStorageError({
        engine: "s3",
        status: 403,
        errorCode: "SignatureDoesNotMatch",
        vendor: "r2",
        knownSecrets: ["CustomSecretKey888"],
    });
    assert.match(msg, /Cloudflare R2/);
    assert.match(msg, /auto/);
});

test("Windows (win32) 反斜杠云端路径强制 POSIX / 归一化，且全面脱敏 Windows 盘符、Program Files、UNC、JSON 双转义与 CRLF 密钥", () => {
    // 1. Windows 风格相对目录/前缀自动归一化为 POSIX '/'，绝不将 '\\' 写入 S3 Key 或 WebDAV URL
    assert.equal(normalizePosixCloudPath("\\我的云盘\\无限画布\\项目备份\\"), "我的云盘/无限画布/项目备份");
    assert.deepEqual(normalizeObjectKeySegments("cger-sync\\projects\\p1\\latest.json"), ["cger-sync", "projects", "p1", "latest.json"]);
    assert.deepEqual(normalizeObjectKeySegments(["cger-sync\\studio", "shots\\01.png"]), ["cger-sync", "studio", "shots", "01.png"]);

    // 误将 Windows 本机盘符路径或 UNC 绝对路径填为云端相对目录时安全拦截
    assert.throws(() => normalizeObjectKeySegments("C:\\Users\\Administrator\\Desktop"), /CLOUD_STORAGE_PATH_INVALID/);
    assert.throws(() => normalizeObjectKeySegments("\\\\NAS\\share\\canvas"), /CLOUD_STORAGE_PATH_INVALID/);

    const winS3 = buildS3Url(
        {
            endpoint: "https://acc123.r2.cloudflarestorage.com",
            region: "auto",
            bucket: "cger-vault",
            prefix: "\\studio-win\\分镜备份\\",
            forcePathStyle: true,
        },
        "projects\\demo-1\\latest.json",
    );
    assert.equal(winS3.fullKey, "studio-win/分镜备份/projects/demo-1/latest.json");
    assert.equal(winS3.url.href.includes("\\"), false);
    assert.equal(winS3.url.href.includes("%5C"), false);

    // IIS WebDAV / Windows S3 网关 XML 返回反斜杠时自动转为 POSIX '/'
    const iisDav = parseWebdavMultistatus(
        `<?xml version="1.0"?><D:multistatus xmlns:D="DAV:"><D:response><D:href>/dav/win\\projects\\shot1.json</D:href><D:propstat><D:prop><D:getcontentlength>12</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response></D:multistatus>`,
        "/dav/win",
    );
    assert.equal(iisDav[0]?.relativePath, "projects/shot1.json");

    // 2. Windows 全形态本机路径与 CRLF 密钥脱敏（且不误伤正常 https:// 公开链接）
    const winSample = [
        "公开封面 https://cdn.cger.studio/Users/cover.png",
        "盘符反斜杠 C:\\Users\\Administrator\\AppData\\Local\\CGER\\secret.json",
        "带空格安装目录 C:\\Program Files (x86)\\CGER Canvas\\config.ini 与正斜杠 D:/Program Files/Studio/key.txt",
        "JSON 双转义 \"path\":\"D:\\\\Projects\\\\分镜A\\\\shot01.mp4\" 及 \"C:\\\\Program Files (x86)\\\\App\\\\token.dat\"",
        "UNC 共享路径 \\\\StudioNAS\\影视素材\\第01集\\原片.mov 与 JSON 转义 \\\\\\\\192.168.1.88\\\\share\\\\secret.mp4",
        "文件协议 file:///C:/Users/director/Desktop/script.md",
        "含反斜杠与 CRLF 的 Windows 凭据 CORP\\director_win_secret_999\r\n第二行多行密钥LINE1\nLINE2_SECRET",
    ].join("\r\n");

    const redacted = redactSecrets(winSample, [
        "CORP\\director_win_secret_999",
        "第二行多行密钥LINE1\r\nLINE2_SECRET",
    ]);

    assert.ok(redacted.includes("https://cdn.cger.studio/Users/cover.png"), "合法 HTTPS URL 不应被误伤");
    for (const leaked of [
        "C:\\Users\\Administrator",
        "Program Files (x86)",
        "D:/Program Files",
        "D:\\\\Projects",
        "\\\\StudioNAS\\影视素材",
        "192.168.1.88",
        "file:///C:/Users",
        "CORP\\director_win_secret_999",
        "LINE2_SECRET",
    ]) {
        assert.equal(redacted.includes(leaked), false, `Windows 敏感内容未脱敏: ${leaked}`);
    }
    assert.equal(redactLocalPaths("C:\\Program Files (x86)\\CGER Canvas\\app.exe 说明文字"), "〔已隐藏本地路径〕 说明文字");
});
