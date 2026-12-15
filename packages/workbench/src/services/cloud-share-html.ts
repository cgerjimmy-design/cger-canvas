import { detectS3Vendor, normalizePosixCloudPath, redactLocalPaths, redactSecrets } from "@infinite-canvas/plugin-sdk";
import type { CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { offlinePage, planShare, type Options as ShareOptions } from "@workbench/lib/canvas/share";
import { cloneNodeForCopy } from "@workbench/lib/canvas/node-copy";
import { getPluginContext, pluginProjectBinding } from "@workbench/lib/plugins/runtime";
import { useCanvasStore } from "@workbench/stores/canvas/use-canvas-store";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import {
    CloudDriverError,
    createCloudStorageDriver,
    type CloudDriverEnvironment,
    type CloudS3Settings,
    type CloudStorageDriver,
} from "./cloud-storage-driver";
import { collectRuntimeSecrets, loadCloudSyncPreferences, type CloudSyncPreferences } from "./cloud-canvas-sync";

export type CloudHtmlShareOptions = ShareOptions & {
    customSlug?: string;
    expiresSeconds?: number;
};

export type CloudHtmlShareResult = {
    url: string;
    objectKey: string;
    byteSize: number;
    stepCount: number;
    signedRead: boolean;
    vendorHint?: string;
};

const SENSITIVE_NODE_KEYS = new Set([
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
    "channelid",
    "groupid",
    "proxyurl",
    "baseurl",
    "endpoint",
]);

function scrubShareText(text: string | undefined, knownSecrets: readonly string[]): string {
    if (!text) return "";
    if (/^data:(?:image|video|audio)\//i.test(text)) return text;
    return redactLocalPaths(redactSecrets(text, knownSecrets));
}

function scrubMetadataForShare<T>(value: T, knownSecrets: readonly string[]): T {
    if (typeof value === "string") return scrubShareText(value, knownSecrets) as T;
    if (Array.isArray(value)) return value.map((item) => scrubMetadataForShare(item, knownSecrets)) as T;
    if (!value || typeof value !== "object") return value;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        if (SENSITIVE_NODE_KEYS.has(k.toLowerCase())) continue;
        out[k] = scrubMetadataForShare(v, knownSecrets);
    }
    return out as T;
}

export function sanitizeGraphForPublicShare(
    graph: CanvasSessionSnapshot,
    title: string,
    knownSecrets: readonly string[],
): { graph: CanvasSessionSnapshot; title: string } {
    const cleanTitle = scrubShareText(title, knownSecrets) || "画布分享";
    const cleanNodes = graph.nodes.map((node) => {
        const cloned = cloneNodeForCopy(node);
        return {
            ...cloned,
            title: scrubShareText(cloned.title, knownSecrets),
            metadata: cloned.metadata ? scrubMetadataForShare(cloned.metadata, knownSecrets) : undefined,
        };
    });
    return {
        title: cleanTitle,
        graph: {
            ...graph,
            nodes: cleanNodes,
            connections: graph.connections.map((c) => ({ ...c })),
        },
    };
}

function secretEncodedVariants(secret: string): string[] {
    const trimmed = secret.trim();
    if (trimmed.length < 6) return [];
    const lf = trimmed.replace(/\r\n/g, "\n");
    const crlf = lf.replace(/\n/g, "\r\n");
    const out = new Set<string>();
    for (const raw of [trimmed, lf, crlf]) {
        out.add(raw);
        const jsonEscaped = JSON.stringify(raw).slice(1, -1);
        out.add(jsonEscaped);
        out.add(
            jsonEscaped
                .replace(/</g, "\\u003c")
                .replace(/>/g, "\\u003e")
                .replace(/&/g, "\\u0026"),
        );
    }
    return [...out].filter((v) => v.length >= 6);
}

export function hardenEmbeddedHtmlScripts(html: string, knownSecrets: readonly string[]): string {
    let hardened = html
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
    for (const secret of knownSecrets) {
        for (const variant of secretEncodedVariants(secret)) {
            if (hardened.includes(variant)) {
                hardened = hardened.split(variant).join("***");
            }
        }
    }
    // 二次兜底扫除可能经序列化产生的 JSON 双转义或原始 Windows 盘符 / UNC / file:// 本地路径（不触碰 data: 与 https://）
    hardened = redactLocalPaths(hardened);
    // 最终零泄漏断言：任何已知密钥（含含反斜杠/特殊字符的 JSON 转义态与 CRLF 态）绝不可残留在即将上传的公开 HTML 中
    for (const secret of knownSecrets) {
        if (secretEncodedVariants(secret).some((v) => hardened.includes(v))) {
            throw new CloudDriverError("安全拦截：检测到疑似密钥残留，已中止公开分享生成。", "CONFIG");
        }
    }
    return hardened;
}

function escapeJsonForInlineScript(data: unknown): string {
    return JSON.stringify(data)
        .replace(/</g, "\\u003c")
        .replace(/>/g, "\\u003e")
        .replace(/&/g, "\\u0026")
        .replace(/\u2028/g, "\\u2028")
        .replace(/\u2029/g, "\\u2029");
}

function buildStandaloneReadonlyCanvasHtml(graph: CanvasSessionSnapshot, title: string, opt: ShareOptions): string {
    const chosenIds = new Set(opt.scope === "all" || !graph.selection.nodeIds.length ? graph.nodes.map((n) => n.id) : graph.selection.nodeIds);
    const chosen = graph.nodes.filter((n) => chosenIds.has(n.id));
    const idxMap = new Map(chosen.map((n, i) => [n.id, i]));
    const items = chosen.map((n) => {
        const m = n.metadata ?? {};
        const rawText =
            n.type === "text" && opt.text
                ? (m.texts?.find((t) => t.id === m.primaryTextId)?.content ?? m.content ?? m.texts?.[0]?.content ?? "")
                : opt.text && typeof m.content === "string" && !/^(?:https?:|blob:|data:)/i.test(m.content)
                    ? m.content
                    : "";
        const mediaUrl =
            (n.type === "image" || n.type === "video" || n.type === "audio") &&
            typeof m.content === "string" &&
            /^(?:https:\/\/|data:(?:image|video|audio)\/)/i.test(m.content)
                ? m.content
                : "";
        return {
            kind: n.type,
            title: n.title || n.type,
            x: Number.isFinite(n.position.x) ? n.position.x : 0,
            y: Number.isFinite(n.position.y) ? n.position.y : 0,
            w: Number.isFinite(n.width) && n.width > 0 ? n.width : 280,
            h: Number.isFinite(n.height) && n.height > 0 ? n.height : 180,
            text: rawText,
            mediaUrl,
            prompt: opt.prompt ? String(m.prompt || m.composerContent || "") : "",
            model: opt.params && m.model ? String(m.model).split("::").pop() || "" : "",
        };
    });
    const edges = graph.connections.flatMap((c) => {
        const a = idxMap.get(c.fromNodeId);
        const b = idxMap.get(c.toNodeId);
        return a !== undefined && b !== undefined ? [[a, b]] : [];
    });
    const payload = escapeJsonForInlineScript({ version: 1, title, items, edges });

    return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="referrer" content="no-referrer">
<meta name="robots" content="noindex,nofollow,noarchive">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src https: data: blob:; media-src https: data: blob:; base-uri 'none'; form-action 'none'">
<title>${title.replace(/[<>&"]/g, "")} · CGER 画布云分享</title>
<style>
:root{color-scheme:dark;--bg:#111215;--panel:#1a1c20;--muted:#a1a6b2;--line:#33363e;--accent:#95c8ff;--fg:#f7f8fa;--soft:#252930}
*{box-sizing:border-box}body{margin:0;font:14px/1.55 -apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",sans-serif;background:var(--bg);color:var(--fg);height:100dvh;display:grid;grid-template-rows:56px minmax(0,1fr)}
header{display:flex;align-items:center;gap:10px;background:var(--panel);padding:0 20px;border-bottom:1px solid var(--line)}
h1{font-size:16px;margin:0;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.pill{background:var(--soft);padding:2px 10px;border-radius:6px;font-size:12px;color:var(--muted)}
#meta{margin-left:auto;font-size:12px;color:var(--muted)}
main{display:grid;min-height:0;grid-template-columns:minmax(0,1fr) 340px}
#stage{position:relative;overflow:hidden;touch-action:none;cursor:grab;background-image:radial-gradient(#ffffff1a 1px,transparent 1px);background-size:20px 20px;user-select:none}
#stage:active{cursor:grabbing}#world{position:absolute;transform-origin:0 0}#wires{position:absolute;overflow:visible;pointer-events:none}
path.link{stroke:#666f80;fill:none;stroke-width:2;vector-effect:non-scaling-stroke}
.card{position:absolute;display:flex;flex-direction:column;background:var(--panel);border:2px solid #474c57;border-radius:14px;overflow:hidden;cursor:pointer}
.card.selected{border-color:var(--accent);box-shadow:0 0 0 4px #7db9ff22}
.group{position:absolute;border:2px dashed #ffffff40;background:#ffffff05;border-radius:16px;padding:8px 12px;color:var(--muted);pointer-events:none}
.title{font-weight:600;padding:9px 12px;border-bottom:1px solid var(--line);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:13px}
.surface{flex:1;min-height:0;padding:10px;overflow:hidden;background:#111318;font-size:13px;white-space:pre-wrap;overflow-wrap:anywhere}
.surface img,.surface video{width:100%;height:100%;object-fit:contain}
#tools{position:absolute;bottom:16px;left:16px;display:flex;align-items:center;gap:4px;background:var(--panel);border:1px solid var(--line);border-radius:10px;padding:4px}
button{font:inherit;background:transparent;border:0;color:inherit;padding:6px 10px;border-radius:7px;cursor:pointer}button:hover{background:var(--soft)}
aside{border-left:1px solid var(--line);background:var(--panel);padding:18px;overflow:auto}
.block{background:var(--soft);padding:10px 12px;border-radius:9px;white-space:pre-wrap;overflow-wrap:anywhere;margin-top:6px}
@media(max-width:740px){main{grid-template-columns:100%;grid-template-rows:58fr 42fr}aside{border-left:0;border-top:1px solid var(--line)}}
</style>
</head>
<body>
<header><h1></h1><span class="pill">只读云分享</span><span id="meta"></span></header>
<main>
<div id="stage"><div id="world"><svg id="wires" width="1" height="1"></svg></div>
<div id="tools"><button id="minus" aria-label="缩小">−</button><span id="zoom" style="min-width:52px;text-align:center;font-size:12px">100%</span><button id="plus" aria-label="放大">＋</button><button id="fit">适应画布</button></div></div>
<aside id="detail"></aside>
</main>
<script id="snapshot" type="application/json">${payload}</script>
<script>
"use strict";
const data=JSON.parse(document.getElementById("snapshot").textContent);
document.querySelector("h1").textContent=data.title||"画布分享";
document.getElementById("meta").textContent=data.items.length+" 个节点 · "+data.edges.length+" 条连线";
const stage=document.getElementById("stage"),world=document.getElementById("world"),wires=document.getElementById("wires"),detail=document.getElementById("detail");
let x=0,y=0,k=1,cards=[];
const sync=()=>{world.style.transform="translate("+x+"px,"+y+"px) scale("+k+")";document.getElementById("zoom").textContent=Math.round(k*100)+"%"};
function select(idx){
  cards.forEach((c,i)=>c&&c.classList.toggle("selected",i===idx));
  detail.replaceChildren();
  const item=data.items[idx];
  if(!item){
    const h=document.createElement("h2");h.style.margin="0 0 8px";h.style.fontSize="16px";h.textContent="节点导览";
    const p=document.createElement("p");p.style.color="var(--muted)";p.textContent="点击画布中的任意节点查看详细文本与生成信息。";
    detail.append(h,p);return;
  }
  const h=document.createElement("h2");h.style.margin="0 0 10px";h.style.fontSize="17px";h.textContent=item.title;detail.append(h);
  if(item.mediaUrl&&/^https:|^data:(image|video|audio)\\//i.test(item.mediaUrl)){
    const el=document.createElement(item.kind==="video"?"video":item.kind==="audio"?"audio":"img");
    el.src=item.mediaUrl;if(item.kind!=="image")el.controls=true;el.style.maxWidth="100%";el.style.borderRadius="8px";detail.append(el);
  }
  if(item.text){const b=document.createElement("div");b.className="block";b.textContent=item.text;detail.append(b)}
  if(item.prompt){const l=document.createElement("p");l.style.color="var(--muted)";l.textContent="提示词";const b=document.createElement("div");b.className="block";b.textContent=item.prompt;detail.append(l,b)}
  if(item.model){const m=document.createElement("p");m.style.color="var(--muted)";m.textContent="模型 · "+item.model;detail.append(m)}
}
data.items.forEach((n,i)=>{
  const el=document.createElement("div");el.className=n.kind==="group"?"group":"card";
  el.style.left=n.x+"px";el.style.top=n.y+"px";el.style.width=n.w+"px";el.style.height=n.h+"px";
  if(n.kind==="group"){el.textContent=n.title;world.prepend(el);return}
  const t=document.createElement("div");t.className="title";t.textContent=n.title;
  const s=document.createElement("div");s.className="surface";
  if(n.mediaUrl&&/^https:|^data:image\\//i.test(n.mediaUrl)){const img=document.createElement("img");img.src=n.mediaUrl;s.append(img)}
  else s.textContent=n.text||("["+n.kind+"]");
  el.append(t,s);el.onclick=()=>select(i);cards[i]=el;world.append(el);
});
for(const [a,b] of data.edges){
  const f=data.items[a],t=data.items[b],x1=f.x+f.w,y1=f.y+f.h/2,x2=t.x,y2=t.y+t.h/2,d=Math.max(40,Math.abs(x2-x1)*.45);
  const p=document.createElementNS("http://www.w3.org/2000/svg","path");
  p.setAttribute("class","link");p.setAttribute("d","M"+x1+" "+y1+"C"+(x1+d)+" "+y1+" "+(x2-d)+" "+y2+" "+x2+" "+y2);wires.append(p);
}
function fit(){
  if(!data.items.length)return;
  let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity;
  for(const n of data.items){l=Math.min(l,n.x);t=Math.min(t,n.y);r=Math.max(r,n.x+n.w);b=Math.max(b,n.y+n.h)}
  k=Math.max(.02,Math.min(1.3,Math.max(1,stage.clientWidth-60)/Math.max(1,r-l),Math.max(1,stage.clientHeight-60)/Math.max(1,b-t)));
  x=(stage.clientWidth-(r+l)*k)/2;y=(stage.clientHeight-(b+t)*k)/2;sync();
}
const zoom=(f,cx=stage.clientWidth/2,cy=stage.clientHeight/2)=>{const nk=Math.max(.02,Math.min(5,k*f));x=cx-(cx-x)*nk/k;y=cy-(cy-y)*nk/k;k=nk;sync()};
document.getElementById("fit").onclick=fit;document.getElementById("plus").onclick=()=>zoom(1.25);document.getElementById("minus").onclick=()=>zoom(.8);
let drag=null;
stage.onpointerdown=e=>{if(e.target.closest("#tools")||e.button!==0)return;drag={ax:e.clientX,ay:e.clientY,x,y,id:e.pointerId}};
stage.onpointermove=e=>{if(!drag||drag.id!==e.pointerId)return;x=drag.x+(e.clientX-drag.ax);y=drag.y+(e.clientY-drag.ay);sync()};
stage.onpointerup=stage.onpointercancel=()=>{drag=null};
stage.onwheel=e=>{e.preventDefault();const r=stage.getBoundingClientRect();zoom(Math.exp(-e.deltaY*.0015),e.clientX-r.left,e.clientY-r.top)};
requestAnimationFrame(fit);select(-1);
</script>
</body></html>`;
}

export async function generateSanitizedShareHtml(options: {
    graph: CanvasSessionSnapshot;
    title: string;
    shareOptions: ShareOptions;
    knownSecrets?: readonly string[];
    signal?: AbortSignal;
    onProgress?: (stage: string) => void;
}): Promise<{ html: string; blob: Blob; stepCount: number }> {
    const secrets = options.knownSecrets ?? (await collectRuntimeSecrets(await loadCloudSyncPreferences()));
    const sanitized = sanitizeGraphForPublicShare(options.graph, options.title, secrets);
    const signal = options.signal ?? new AbortController().signal;
    const progress = options.onProgress ?? (() => {});

    const plan = planShare(sanitized.graph, sanitized.title, options.shareOptions);
    if (!sanitized.graph.nodes.length) {
        throw new CloudDriverError("当前画布为空，请先添加节点后再生成云分享链接。", "CONFIG");
    }

    let rawHtml: string;
    let stepCount = plan.page.steps.length;
    if (plan.page.steps.length > 0) {
        try {
            const pageBlob = await offlinePage(plan, signal, progress);
            rawHtml = await pageBlob.text();
        } catch (error) {
            signal.throwIfAborted();
            if (plan.sources.length === 0) {
                rawHtml = buildStandaloneReadonlyCanvasHtml(sanitized.graph, sanitized.title, options.shareOptions);
                stepCount = sanitized.graph.nodes.filter((n) => n.type !== "group").length;
            } else {
                throw error;
            }
        }
    } else {
        rawHtml = buildStandaloneReadonlyCanvasHtml(sanitized.graph, sanitized.title, options.shareOptions);
        stepCount = sanitized.graph.nodes.filter((n) => n.type !== "group").length;
    }

    const cleanHtml = hardenEmbeddedHtmlScripts(rawHtml, secrets);
    return {
        html: cleanHtml,
        blob: new Blob([cleanHtml], { type: "text/html;charset=utf-8" }),
        stepCount,
    };
}

export function resolveShareS3Config(prefs: CloudSyncPreferences): CloudS3Settings {
    const ws = useWorkspaceConfigStore.getState().objectStorage;
    if (prefs.useWorkspaceObjectStorage || (!prefs.s3.bucket.trim() && ws.bucket.trim())) {
        return {
            provider: ws.provider ?? "s3",
            endpoint: ws.endpoint,
            region: ws.region,
            bucket: ws.bucket,
            prefix: normalizePosixCloudPath(ws.prefix ?? ""),
            accessKeyId: ws.accessKeyId,
            secretAccessKey: ws.secretAccessKey,
            securityToken: ws.securityToken,
            publicBaseUrl: ws.publicBaseUrl,
            forcePathStyle: ws.forcePathStyle,
            signedRead: ws.signedRead,
            expiresSeconds: ws.expiresSeconds || "86400",
        };
    }
    return prefs.s3;
}

function slugifyShareTitle(title: string): string {
    const safe = title
        .trim()
        .replace(/[\\/:*?"<>|#%&\s]+/g, "-")
        .replace(/-+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 36);
    return safe || "canvas";
}

export function readProjectAsShareSnapshot(projectId: string): { graph: CanvasSessionSnapshot; title: string } | null {
    const project = useCanvasStore.getState().openProject(projectId);
    if (!project) return null;
    if (pluginProjectBinding?.projectId === projectId) {
        try {
            const live = getPluginContext("builtin")?.canvas().getSnapshot();
            if (live && live.projectId === projectId) {
                return { graph: live as unknown as CanvasSessionSnapshot, title: project.title };
            }
        } catch {
            // Fall back to stored project below.
        }
    }
    return {
        title: project.title,
        graph: {
            projectId: project.id,
            revision: 0,
            nodes: project.nodes,
            connections: project.connections,
            selection: { nodeIds: [], connectionId: null },
            viewport: project.viewport,
            canUndo: false,
            canRedo: false,
        } as unknown as CanvasSessionSnapshot,
    };
}

export async function uploadCloudShareHtml(options: {
    projectId?: string;
    graph?: CanvasSessionSnapshot;
    title?: string;
    shareOptions?: ShareOptions;
    s3Config?: CloudS3Settings;
    prefs?: CloudSyncPreferences;
    driver?: CloudStorageDriver;
    driverEnv?: CloudDriverEnvironment;
    expiresSeconds?: number;
    signal?: AbortSignal;
    onProgress?: (stage: string) => void;
}): Promise<CloudHtmlShareResult> {
    await workspaceConfigWrites.flush().catch(() => {});
    const prefs = options.prefs ?? (await loadCloudSyncPreferences());
    const s3 = options.s3Config ?? resolveShareS3Config(prefs);

    if (!s3.bucket.trim() || !s3.accessKeyId.trim() || !s3.secretAccessKey.trim()) {
        throw new CloudDriverError("请先在「对象存储」或「云同步连接」中填写 S3/OSS/COS/R2 存储桶与访问密钥。", "CONFIG");
    }

    let graph = options.graph;
    let title = options.title ?? "";
    if (!graph && options.projectId) {
        const resolved = readProjectAsShareSnapshot(options.projectId);
        if (resolved) {
            graph = resolved.graph;
            title = options.title ?? resolved.title;
        }
    }
    if (!graph) throw new CloudDriverError("未找到要分享的画布内容。", "NOT_FOUND");

    const knownSecrets = await collectRuntimeSecrets(prefs);
    if (s3.secretAccessKey.trim().length >= 6) knownSecrets.push(s3.secretAccessKey.trim());
    if (s3.securityToken && s3.securityToken.trim().length >= 6) knownSecrets.push(s3.securityToken.trim());

    const shareOpts: ShareOptions = options.shareOptions ?? {
        scope: "all",
        text: true,
        prompt: false,
        params: false,
    };

    const { blob, stepCount } = await generateSanitizedShareHtml({
        graph,
        title,
        shareOptions: shareOpts,
        knownSecrets,
        signal: options.signal,
        onProgress: options.onProgress,
    });

    const dateFolder = new Date().toISOString().slice(0, 10);
    const shortId = crypto.randomUUID().slice(0, 8);
    const slug = slugifyShareTitle(title);
    const objectKey = `canvas-html-shares/${dateFolder}/${slug}-${shortId}.html`;

    const driver =
        options.driver ??
        createCloudStorageDriver(
            {
                engine: "s3",
                ...s3,
            },
            options.driverEnv,
        );

    options.onProgress?.("正在上传脱敏只读 HTML 快照至云存储…");
    await driver.putObject(
        objectKey,
        blob,
        {
            contentType: "text/html; charset=utf-8",
            contentDisposition: "inline",
            cacheControl: "public, max-age=31536000, immutable",
        },
        options.signal,
    );

    const url = driver.resolveShareUrl
        ? await driver.resolveShareUrl(objectKey, { expiresSeconds: options.expiresSeconds })
        : "";

    const vendor = detectS3Vendor(s3.endpoint, s3.provider);
    let vendorHint: string | undefined;
    if (vendor === "oss" && !s3.publicBaseUrl?.trim()) {
        vendorHint = "提示：阿里云 OSS 默认 *.aliyuncs.com 域名出于官方安全策略打开 HTML 会触发附件下载（浏览器打开本地文件即可交互浏览）；绑定自定义公开域名（Public Base URL）后可直接在浏览器在线打开。";
    } else if (!s3.signedRead && !s3.publicBaseUrl?.trim()) {
        vendorHint = "请确认存储桶或 canvas-html-shares/ 目录已开放公开读取，或在对象存储设置中开启「私有桶使用临时签名链接」/ 填写公开访问域名（如 R2.dev / CDN 域名）。";
    }

    return {
        url,
        objectKey,
        byteSize: blob.size,
        stepCount,
        signedRead: Boolean(s3.signedRead),
        vendorHint,
    };
}
