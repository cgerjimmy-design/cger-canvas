import { bucketOrigin, signCors } from "@infinite-canvas/model-runtime/bucket-cors";
import type { ObjectStorageConfig } from "@infinite-canvas/shared/object-storage";
import { probeViewer, bucketFetch, desktopBucket, directBucket, viewerOrigin } from "./bucket-transport";
import { network } from "@workbench/services/network/runtime";

type Config = ObjectStorageConfig;
const children = (node: Element, tag: string) => Array.from(node.children).filter(child => child.localName === tag);
const values = (node: Element, tag: string) => children(node, tag).map(n => n.textContent?.trim() ?? "");
class StorageIssue extends Error {}
const rejected = "无法完整识别原有规则，已停止修改。请在云控制台检查跨域设置。";
const cloud = (c: Config) => c.provider === "oss" ? "阿里云 OSS" : "腾讯云 COS";
export const permissions = (c: Config) => c.provider === "oss"
    ? ["oss:GetBucketCors", "oss:PutBucketCors"] : ["cos:GetBucketCORS", "cos:PutBucketCORS"];
const loc = typeof location !== "undefined" ? location : undefined;
const editor = !desktopBucket && loc?.protocol === "https:" && loc.origin !== viewerOrigin ? loc.origin : "";
export const editorOrigin = editor;
function parse(xml: string) {
    if (/<!(?:DOCTYPE|ENTITY)/i.test(xml)) throw new StorageIssue(rejected);
    const doc = new DOMParser().parseFromString(xml, "application/xml");
    if (doc.querySelector("parsererror")) throw new StorageIssue(rejected);
    return doc.documentElement;
}

function matches(pattern: string, value: string) {
    const i = pattern.indexOf("*");
    return pattern === value || (i >= 0 && value.length >= pattern.length - 1 &&
        value.startsWith(pattern.slice(0, i)) && value.endsWith(pattern.slice(i + 1)));
}
function covers(rule: Element, origin: string, methods: string[], headers: string[]) {
    return values(rule, "AllowedOrigin").some(item => matches(item, origin)) &&
        methods.every(m => values(rule, "AllowedMethod").includes(m)) &&
        headers.every(h => values(rule, "AllowedHeader").some(item => matches(item.toLowerCase(), h)));
}

function plan(config: Config, xml: string) {
    const root = parse(xml);
    const rules = children(root, "CORSRule");
    if (root.localName !== "CORSConfiguration" || rules.some(r => !values(r,"AllowedMethod").length || !values(r,"AllowedOrigin").length)
        || Array.from(root.children).some(n => !["CORSRule","ResponseVary"].includes(n.localName))) throw new StorageIssue(rejected);
    const add = (origin: string, methods: string[], headers: string[]) => {
        if (rules.some(rule => covers(rule, origin, methods, headers))) return;
        const make = (name: string) => root.ownerDocument.createElementNS(root.namespaceURI, name);
        const rule = make("CORSRule");
        const push = (name: string, value: string) => {
            const child = make(name);
            child.textContent = value;
            rule.appendChild(child);
        };
        push("AllowedOrigin",origin);
        for (const method of methods) push("AllowedMethod",method);
        for (const header of headers) push("AllowedHeader",header);
        root.insertBefore(rule, children(root,"ResponseVary")[0] ?? null);
    };
    add(viewerOrigin, ["GET"], []);
    if (editor) add(editor, ["GET","PUT"], config.provider === "oss" ? ["content-type"]
        : ["content-type","authorization","x-amz-date","x-amz-content-sha256"]);
    const changed = children(root,"CORSRule").length !== rules.length;
    const output = new XMLSerializer().serializeToString(root);
    if (changed && new TextEncoder().encode(output).length > (config.provider === "oss" ? 16384 : 65536))
        throw new StorageIssue("原有规则加上新规则超过云厂商文档大小上限，未写入。请先在控制台合并规则。");
    return { changed, output, rules, vary: values(root,"ResponseVary")[0] ?? "false" };
}

function ruleSignature(rule: Element) {
    return JSON.stringify(Array.from(rule.children).filter(n=>!(n.localName==="MaxAgeSeconds" && n.textContent==="0"))
        .map(n=>[n.localName, n.textContent?.trim()]).sort());
}

async function request(config: Config, signal: AbortSignal, xml?: string) {
    signal.throwIfAborted();
    const signed = await signCors(config, xml);
    const targetUrl = directBucket(signed.url) ? signed.url : network.url(signed.url, "sync");
    const viaProxy = targetUrl !== signed.url && network.kind === "server";
    const response = await bucketFetch(targetUrl, {
        ...signed,
        signal,
        credentials: viaProxy ? "same-origin" : "omit",
        cache: "no-store",
        redirect: "error",
        referrerPolicy: "no-referrer",
    });
    const body = await response.text();
    if (response.ok) return body;
    const code = body.trim().startsWith("<") ? values(parse(body), "Code")[0] : "";
    if (xml === undefined && response.status === 404 && code === "NoSuchCORSConfiguration")
        return "<CORSConfiguration><ResponseVary>true</ResponseVary></CORSConfiguration>";
    if (code === "RequestTimeTooSkewed") throw new StorageIssue("电脑时间与云端不一致，请开启系统自动校时后重试。");
    if (["InvalidAccessKeyId","InvalidSecurity","SignatureDoesNotMatch","InvalidToken","ExpiredToken","SecurityTokenExpired","InvalidSecretId"].includes(code))
        throw new StorageIssue("签名或凭据无效，请核对地域、密钥和临时凭据有效期。");
    if (response.status === 403) throw new StorageIssue("当前凭据没有" + (xml === undefined ? "读取" : "写入") + "跨域规则的权限。请让管理员仅对本桶授予 " + permissions(config).join(" 和 ") + "，或复制下方说明。");
    if (response.status === 404 || response.status === 301) throw new StorageIssue("找不到这个桶，请核对桶名和地域。");
    throw new StorageIssue(cloud(config) + " 未接受跨域请求（HTTP " + response.status + "），请核对地域、已有规则和云端配额。");
}

export async function configureCors(config: Config, signal: AbortSignal, stillCurrent: () => boolean, status: (text:string)=>void) {
    const origin = bucketOrigin(config);
    if (!origin) return "请填写准确的桶名和地域，使用云厂商的 HTTPS 官方地址。";
    const probe = () => probeViewer(origin, signal);
    const ready = "分享跨域已就绪，无需重复添加。";
    let wrote = false;
    try {
        status("正在检查查看页读取权限…");
        if (desktopBucket && await probe()) return ready;
        if (!config.accessKeyId.trim() || !config.secretAccessKey.trim()) return "请填写该桶的访问 ID 和密钥，再配置跨域。";
        status("正在读取原有规则…");
        const before = await request(config, signal);
        const next = plan(config, before);
        if (!next.changed) return desktopBucket && !(await probe()) ? "桶中已有规则，查看页预检尚未通过。请稍后重试。" : ready;
        // Both APIs replace the whole configuration. Recheck for changes immediately before replacing the rules.
        if (before !== await request(config, signal) || !stillCurrent()) return "存储配置已变化，未写入。请重新检查后再试。";
        signal.throwIfAborted();
        status("正在添加缺少的规则…");
        await request(config, signal, next.output);
        wrote = true;
        status("正在回读并验证…");
        const verified = plan(config, await request(config, signal));
        if (verified.changed || verified.vary !== next.vary || next.rules.some((r,i) => !verified.rules[i] || ruleSignature(r) !== ruleSignature(verified.rules[i])))
            return "配置已提交，回读与预期不一致。请到云控制台核对，画布没有再次写入。";
        if (desktopBucket && !(await probe())) return "已保存规则，云端暂未生效。请稍后再点一次检查。";
        return "已配置并回读验证，原有 " + next.rules.length + " 条规则已保留。";
    } catch (e) {
        if (signal.aborted) return "";
        if (wrote) return "已提交，但还未完成回读验证，请稍后再检查。";
        if (e instanceof StorageIssue) return e.message;
        return desktopBucket ? "无法确认配置，请检查网络和官方地域地址，再点一次检查。" :
            "浏览器无法直接管理这个桶。请在 Windows 或 Mac 版画布中点击「一键配置跨域」，或按下方说明在云控制台设置。";
    }
}
