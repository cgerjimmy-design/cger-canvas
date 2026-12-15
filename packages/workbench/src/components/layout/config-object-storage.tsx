import { bucketOrigin } from "@infinite-canvas/model-runtime/bucket-cors";
import { configureCors, editorOrigin, permissions } from "@workbench/services/configure-cors";
import { desktopBucket, viewerOrigin, bucketFetch } from "@workbench/services/bucket-transport";
import { chooseMacBucket, macBucketHost, macPrefix, macUpload, useMacBucket } from "@workbench/services/mac-cos";
import { useState } from "react";
import { create } from "zustand";
import { CirclePlay, Cloud, ExternalLink } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { ossEndpoint, storagePaths, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { modelErrorMessages, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import { mapBucketUrl } from "@workbench/services/object-storage";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { useWorkspaceConfigStore, workspaceConfigWrites, selectObjectStorage } from "@workbench/stores/use-workspace-config-store";
import { SettingsNetworkSwitch, SettingsPasswordInput } from "./settings-network-controls";
import "./config-network.css";

const consoles = {
    cos: "https://console.cloud.tencent.com/cos/bucket",
    oss: "https://oss.console.aliyun.com/",
};

const fields = [
    ["region", "存储区域", "例如 ap-guangzhou"],
    ["bucket", "存储桶名称", "含 APPID，如 example-1250000000"],
    ["endpoint", "上传服务地址", "https://cos.ap-guangzhou.myqcloud.com"],
    ["prefix", "桶内目录（选填）", "留空存入桶根目录"],
    ["accessKeyId", "Access Key ID / SecretId", "请输入存储访问 ID"],
    ["secretAccessKey", "Secret Access Key / SecretKey", "请输入存储访问密钥"],
    ["publicBaseUrl", "公开访问地址", "https://media.example.com"],
    ["expiresSeconds", "签名链接有效秒数", "例如 3600（1 小时）"],
] as const;

function explain(error: unknown) {
    const key = error instanceof Error ? error.message : "";
    return Object.hasOwn(modelErrorMessages, key) ? modelErrorMessages[key as ModelErrorCode] : "请检查存储配置和浏览器跨域权限。";
}

// Keep the last round trip only in this session, keyed by the exact configuration object.
// A changed endpoint or credential creates a new object, without ever caching a copy of the key.
const presetConfig = {};
type Receipt = { ok: boolean; at: string };
const tests = new WeakMap<object, Receipt>();
const useConnection = create(() => ({ online: typeof navigator === "undefined" || navigator.onLine, revision: 0 }));
function refreshConnection() {
    useConnection.setState((state) => ({ online: navigator.onLine, revision: state.revision + 1 }));
}
if (typeof window !== "undefined") {
    window.addEventListener("offline", () => {
        tests.delete(presetConfig);
        tests.delete(useWorkspaceConfigStore.getState().objectStorage);
        refreshConnection();
    });
    window.addEventListener("online", refreshConnection);
}
export function ActiveBucketLight() {
    const storage = useWorkspaceConfigStore((state) => state.objectStorage);
    const { online } = useConnection();
    const last = tests.get(useMacBucket() ? presetConfig : storage);
    if (!online || !last?.ok) return null;
    return <span aria-hidden data-active-bucket title={"当前存储桶读写已连通 · " + last.at} className="absolute -right-0.5 -top-0.5 size-2 rounded-full bg-emerald-500 ring-1 ring-background" />;
}

function ConnectionLight({ config, testing, label }: { config: object; testing: boolean; label: string }) {
    const offline = !useConnection().online;
    const last = tests.get(config);
    const state = offline ? "offline" : testing ? "checking" : !last ? "unknown" : last.ok ? "connected" : "failed";
    const text = { offline: "网络离线", checking: "正在检测", unknown: "未测试", connected: "已连通", failed: "测试失败" }[state];
    const color = { offline: "bg-muted-foreground", checking: "bg-amber-500", unknown: "bg-muted-foreground/50", connected: "bg-emerald-500", failed: "bg-red-500" }[state];
    return <span role="status" data-connection={state} className="inline-flex items-center gap-1.5 text-xs font-normal" title="显示本次打开画布后最近的上传和回读结果。分享跨域单独检查。">
        <span aria-hidden className={"size-2.5 shrink-0 rounded-full " + color} />
        <span className="sr-only">{label}</span>{text}
        {last && !offline && !testing && <span className="text-muted-foreground">· {last.at}</span>}
    </span>;
}

function recordTest(config: object, ok: boolean) {
    if (navigator.onLine) tests.set(config, { ok, at: new Date().toLocaleTimeString("zh-CN", { hour12: false }) });
    refreshConnection();
}

export function ConfigObjectStorage({ signal }: { signal: AbortSignal }) {
    const { objectStorage: storage, updateObjectStorage: update, setObjectStorage } = useWorkspaceConfigStore();
    const [checking, setChecking] = useState<"preset" | "own" | "cors" | "switch" | null>(null);
    const [result, setResult] = useState("");
    const [native, setNative] = useState(useMacBucket);
    const [presetResult, setPresetResult] = useState("");
    const [corsStatus, setCorsStatus] = useState("");
    function switchBucket(value: boolean) {
        chooseMacBucket(value);
        refreshConnection();
        setNative(value);
        setPresetResult("");
        setResult("");
        setCorsStatus("");
    }
    async function checkPreset() {
        tests.delete(presetConfig);
        refreshConnection();
        setChecking("preset");
        setPresetResult("");
        try {
            const blob = new Blob(["canvas-check-" + crypto.randomUUID()], { type: "text/plain" });
            await macUpload(blob, signal, true);
            if (signal.aborted || !useMacBucket()) return;
            recordTest(presetConfig, true);
            setPresetResult("预设桶写入和回读内容一致。");
        } catch {
            if (!signal.aborted && useMacBucket()) {
                recordTest(presetConfig, false);
                setPresetResult("预设桶测试失败，请检查读写权限和网络。");
            }
        } finally { setChecking(null); }
    }
    const region = storage.region.trim(), bucket = storage.bucket.trim();
    const oss = storage.provider === "oss";
    async function changeProvider(next: "oss" | "s3") {
        if (next === (storage.provider || "s3")) return;
        const { provider, alternate, ...current } = storage;
        const fresh = {
            endpoint: "", region: "", bucket: "", accessKeyId: "", secretAccessKey: "", publicBaseUrl: "",
            signedRead: true, expiresSeconds: "3600", forcePathStyle: next === "s3",
        };
        setResult("");
        setCorsStatus("");
        setChecking("switch");
        try {
            await selectObjectStorage({ ...(alternate || fresh), provider: next, alternate: current });
        } catch {
            if (!signal.aborted) setResult("未能保存存储选择，请检查本机可用空间后重试。");
        } finally {
            setChecking(null);
        }
    }
    const cosReady = /^[a-z0-9-]+$/.test(region) && /^[a-z0-9-]+-\d+$/.test(bucket);
    const domain = "cos." + region + ".myqcloud.com";
    const cosDefaults = { ...storage, endpoint: "https://" + domain, publicBaseUrl: "https://" + bucket + "." + domain, forcePathStyle: false };
    const applyCos = () => {
        setResult("");
        setCorsStatus("");
        void setObjectStorage(cosDefaults);
    };
    let preview = "", issue = "";
    try {
        const paths = storagePaths(storage, "example.png");
        preview = decodeURI(paths.target.href);
    } catch (error) { issue = explain(error); }

    function field([key, title, hint]: (typeof fields)[number]) {
        let label: string = title, placeholder: string = hint;
        if (oss) {
            if (key === "region") placeholder = "例如 cn-hangzhou 或 oss-cn-hangzhou";
            if (key === "bucket") placeholder = "例如 my-film-assets";
            if (key === "endpoint") placeholder = "填写区域后自动生成";
            if (key === "accessKeyId") label = "AccessKey ID";
            if (key === "secretAccessKey") label = "AccessKey Secret";
        }
        const id = "object-storage-" + key;
        const props = {
            id, placeholder, value: storage[key] ?? (key === "prefix" ? "references" : ""),
            readOnly: oss && key === "endpoint",
            onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
                const value = event.target.value;
                if (oss && key === "region") void setObjectStorage({ ...storage, region: value, endpoint: ossEndpoint(value) });
                else void update(key, value);
            },
        };
        return <div key={key} className="min-w-0">
            <label htmlFor={id} className="mb-1 block text-sm">{label}</label>
            {key === "accessKeyId" || key === "secretAccessKey"
                ? <SettingsPasswordInput {...props} label={label} autoComplete="new-password" />
                : <Input {...props} className="settings-network-field" />}
        </div>;
    }
    const ready = !issue && !!storage.accessKeyId.trim() && !!storage.secretAccessKey.trim();
    const target = !oss && cosReady && !storage.endpoint.trim()
        ? { ...cosDefaults, publicBaseUrl: storage.publicBaseUrl || cosDefaults.publicBaseUrl }
        : storage;
    const vendor = bucketOrigin(target);
    const service = oss ? "阿里云 OSS" : "腾讯云 COS";
    const guide = service + " · " + bucket + "（" + region + "）\n" +
        "保留现有跨域规则，添加来源 " + viewerOrigin + "，仅允许 GET。无需修改桶的访问权限。" +
        (editorOrigin ? "\n网页版另添加来源 " + editorOrigin + "，允许 GET、PUT 及 " + (oss ? "Content-Type" : "Content-Type、Authorization、x-amz-date、x-amz-content-sha256") + "。" : "");
    async function configure() {
        if (checking || !vendor) return;
        setChecking("cors");
        setResult("");
        let selected = storage;
        const current = () => selected === useWorkspaceConfigStore.getState().objectStorage && !signal.aborted;
        try {
            await workspaceConfigWrites.flush();
            if (!current()) return;
            if (target !== storage) {
                selected = target;
                await setObjectStorage(target);
                if (!current()) return;
            }
            const message = await configureCors(target, signal, current, setCorsStatus);
            if (current()) setCorsStatus(message);
        } catch {
            if (current()) setCorsStatus("配置保存失败，请检查本机存储后重试。");
        } finally { setChecking(null); }
    }
    async function check() {
        const current = () => !signal.aborted && storage === useWorkspaceConfigStore.getState().objectStorage;
        tests.delete(storage);
        refreshConnection();
        setChecking("own");
        setResult("");
        setCorsStatus("");
        let uploaded = false;
        try {
            await workspaceConfigWrites.flush();
            if (!current()) return;
            const text = "canvas-check-" + crypto.randomUUID();
            const blob = new Blob([text], { type: "text/plain" });
            const url = await uploadPublicMedia(blob, storage, async () => blob, mapBucketUrl, signal, bucketFetch);
            uploaded = true;
            const mappedRead = mapBucketUrl(url);
            const read = await bucketFetch(mappedRead, {
                cache: "no-store",
                credentials: mappedRead !== url ? "same-origin" : "omit",
                signal,
            });
            if (!read.ok || await read.text() !== text) throw new Error();
            if (!current()) return;
            recordTest(storage, true);
            setResult("写入和回读内容一致。请在桶内按需清理测试文件。");
        } catch (error) {
            if (!current()) return;
            recordTest(storage, false);
            setResult(uploaded ? "已写入，回读失败。请核对访问地址、读取权限、签名或跨域设置。" : explain(error));
        } finally { setChecking(null); }
    }
    return <div className="settings-network generation-workspace-controls space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
                <div className="flex flex-wrap items-center gap-2">
                    <h3 className="font-semibold">我的存储桶</h3>
                    {!native && <ConnectionLight config={storage} testing={checking === "own"} label="自填存储桶" />}
                </div>
                <p className="text-xs text-muted-foreground">支持阿里云 OSS、腾讯云 COS、S3、R2 和 MinIO。配置分别保存在本机。</p>
            </div>
            <div role="group" aria-label="存储控制台与教程" className="flex flex-wrap items-center gap-2">
                <Button asChild variant="outline" size="sm">
                    <a href={consoles.cos} target="_blank" rel="noopener noreferrer">
                        腾讯云 COS 控制台<ExternalLink aria-hidden className="size-3.5" />
                    </a>
                </Button>
                <Button asChild variant="outline" size="sm">
                    <a href={consoles.oss} target="_blank" rel="noopener noreferrer">
                        阿里云 OSS 控制台<ExternalLink aria-hidden className="size-3.5" />
                    </a>
                </Button>
                <Button asChild variant="outline" size="sm">
                    <a href="https://www.bilibili.com/video/BV1BTyMz1E3N/" target="_blank" rel="noopener noreferrer" title="观看 CGER 腾讯云 COS 配置教程">
                        <CirclePlay aria-hidden className="size-4" />教程
                    </a>
                </Button>
            </div>
        </div>
        {macBucketHost && <fieldset disabled={!!checking} className="min-w-0 space-y-1 rounded-lg border border-(--channel-line) px-3 py-2">
            <label className="flex items-center gap-2 text-sm font-medium">
                <SettingsNetworkSwitch id="use-mac-cos" checked={native} onCheckedChange={switchBucket} />
                使用本机预设的腾讯云存储桶
            </label>
            {native && <div className="flex flex-wrap items-center gap-2 text-xs">当前预设桶
                <ConnectionLight config={presetConfig} testing={checking === "preset"} label="当前预设桶" />
            </div>}
            {native ? <p className="text-xs text-amber-700 dark:text-amber-400">当前预设桶允许匿名读写。请勿上传保密素材。下方可直接填写和测试自己的桶，关闭开关后生效。</p>
                : <p className="text-xs text-muted-foreground">当前使用下方配置。开启后将改用允许匿名读写的公开桶。</p>}
        </fieldset>}
        <fieldset disabled={!!checking} className="min-w-0 space-y-3" onChange={() => { setResult(""); setCorsStatus(""); }}>
            <div className="flex flex-wrap gap-2" role="group" aria-label="存储服务">
                {checking === "switch" && <span role="status">正在保存…</span>}
                <Button size="sm" variant={!oss ? "default" : "outline"} aria-pressed={!oss} onClick={() => changeProvider("s3")}>腾讯云 COS / S3</Button>
                <Button size="sm" variant={oss ? "default" : "outline"} aria-pressed={oss} onClick={() => changeProvider("oss")}>阿里云 OSS</Button>
            </div>
            <div className="storage-pair">{fields.slice(0, 2).map(field)}</div>
            {oss ? <p className="text-xs leading-5 text-muted-foreground">
                使用 OSS 公网地域和桶名，自动填写 Endpoint。建议使用仅限该目录的 RAM 凭据或 STS，授予 PutObject 和 GetObject。
                <a className="ml-1 underline" href="https://help.aliyun.com/zh/oss/user-guide/how-to-obtain-the-url-of-a-single-object-or-the-urls-of-multiple-objects" target="_blank" rel="noopener noreferrer">OSS 文档</a>
            </p> : (
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" variant="outline" size="sm" disabled={!cosReady} onClick={applyCos}>填入腾讯云 COS 地址</Button>
                <span className="text-xs text-muted-foreground">填写区域和完整桶名后，可自动替换上传、读取地址和寻址方式。</span>
            </div>
            )}
            <div className="storage-pair">{fields.slice(2, 6).map(field)}</div>
            {oss && <div>
                <label className="mb-1 block text-sm" htmlFor="oss-sts">SecurityToken（仅 STS 临时凭据填写）</label>
                <SettingsPasswordInput id="oss-sts" label="SecurityToken" autoComplete="new-password"
                    placeholder="临时凭据过期后需重新填写" value={storage.securityToken || ""}
                    onChange={(event) => void update("securityToken", event.target.value)} />
            </div>}
            <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
                {!oss && <label className="flex items-center gap-3 text-sm"><SettingsNetworkSwitch id="object-storage-path-style" checked={storage.forcePathStyle} onCheckedChange={(checked) => { setResult(""); void update("forcePathStyle", checked); }} />路径中包含桶名</label>}
                <label className="flex items-center gap-3 text-sm"><SettingsNetworkSwitch id="object-storage-signed" checked={!!storage.signedRead} onCheckedChange={(checked) => { setResult(""); void update("signedRead", checked); }} />私有桶使用临时签名链接</label>
            </div>
            <div className="storage-pair items-end">
                {field(storage.signedRead ? fields[7] : fields[6])}
                <p className="text-xs leading-5 text-muted-foreground">{storage.signedRead
                    ? "有效期需覆盖排队和生成。链接过期后文件仍保留在桶内。"
                    : "请填模型可直接读取的公开域名，地址需对应桶根目录。"}</p>
            </div>
        </fieldset>
        {(oss || !storage.endpoint || /\.myqcloud\.com\/?$/i.test(storage.endpoint.trim())) && (
            <div className="space-y-2 rounded-lg border border-(--channel-line) px-3 py-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-sm font-medium">{service} · 分享跨域</span>
                    <Button id="configure-cors" type="button" size="sm" disabled={!vendor || !!checking} onClick={configure}>
                        {checking === "cors" ? "正在配置…" : "一键配置跨域"}
                    </Button>
                </div>
                <p className="break-all text-xs leading-5 text-muted-foreground">
                    {vendor ? "为「" + bucket + "」添加查看页 GET 读取权限，保留原规则。" : oss ? "请先填写地域和桶名。" : "请填写地域和带 APPID 的桶名。已有地址需匹配腾讯云 COS。"}
                    {editorOrigin && "为当前网站 " + editorOrigin + " 另加 GET、PUT。"}
                    不会把私有桶改为公开。
                    {native && "这里只配置上方填写的桶。使用它分享前，请点「启用我的存储桶」。"}
                    {!desktopBucket && !editorOrigin && "单文件版可能被浏览器拦截，首次配置建议使用桌面版。"}
                </p>
                {corsStatus && <div role="status" id="cors-result" className="break-words text-sm">{corsStatus}</div>}
                <details className="text-xs leading-5 text-muted-foreground">
                    <summary className="cursor-pointer">权限与手动配置</summary>
                    <p>仅此桶需要 {permissions(storage).join(" 和 ")}。也可以让管理员一次性设置，日常使用只保留对象读写权限。</p>
                    <p className="whitespace-pre-wrap break-all">{guide}</p>
                    <div className="mt-1 flex flex-wrap items-center gap-4">
                        <a href={oss ? consoles.oss : consoles.cos} target="_blank" rel="noopener noreferrer" className="underline">打开{service}控制台</a>
                        <button type="button" disabled={!vendor || !!checking} className="underline" onClick={async () => {
                            try { await navigator.clipboard.writeText(guide); setCorsStatus("已复制配置说明，未包含密钥。"); }
                            catch { setCorsStatus("请选中并复制下方说明。"); }
                        }}>复制给管理员</button>
                    </div>
                </details>
            </div>
        )}
        {preview ? <p className="break-all text-xs text-muted-foreground">我的上传路径　{preview}</p>
            : region && bucket && storage.endpoint && <p className="text-xs text-amber-700 dark:text-amber-400">{issue}</p>}
        <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" disabled={!!checking || !ready} onClick={check}>{checking === "own" ? "正在测试…" : "测试上传和回读"}</Button>
            <ConnectionLight config={storage} testing={checking === "own"} label="自填存储桶" />
            {native && <Button type="button" variant="outline" disabled={!!checking || !ready} onClick={() => switchBucket(false)}>启用我的存储桶</Button>}
            <Button type="button" variant="ghost" size="sm" onClick={() => useConfigStore.getState().openConfigDialog(false, "builtin:cloud-sync")}>
                <Cloud aria-hidden className="size-4" />画布云同步与历史版本
            </Button>
            <span className="text-xs text-muted-foreground">将写入一个随机命名的 .txt 小文件，保留在桶内。</span>
        </div>
        {result && <p role="status" className="text-sm">{result}</p>}
        {native && <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">预设桶详情与测试</summary>
            <p className="my-2 break-all">{macBucketHost}/{macPrefix}/</p>
            <Button type="button" disabled={!!checking} variant="outline" size="sm" onClick={checkPreset}>{checking === "preset" ? "正在测试…" : "测试预设桶"}</Button>
            <p>会保留一个随机命名的测试文件。</p>
            <p role="status">{presetResult}</p>
        </details>}
        <details className="text-xs leading-5 text-muted-foreground">
            <summary className="cursor-pointer">上传说明与跨域设置</summary>
            <p>本地素材直传存储桶，CGER 和上游模型通过链接读取。生成结果默认保存在本机。建议使用私有桶和仅限此目录的读写密钥。</p>
            <p>桌面版直连两家云厂商的标准桶地址。自定义域名或 CDN 需另行允许查看页跨域 GET。</p>
        </details>
    </div>;
}
