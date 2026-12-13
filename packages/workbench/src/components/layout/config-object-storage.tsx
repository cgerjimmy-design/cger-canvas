import { chooseMacBucket, macBucketHost, macPrefix, macUpload, useMacBucket } from "@workbench/services/mac-cos";
import { useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { storagePaths, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { modelErrorMessages, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import { network } from "@workbench/services/network/runtime";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";
import { SettingsNetworkSwitch, SettingsPasswordInput } from "./settings-network-controls";
import "./config-network.css";

const fields = [
    ["region", "存储区域", "ap-guangzhou"],
    ["bucket", "存储桶名称", "example-1250000000"],
    ["endpoint", "上传服务地址", "https://s3.example.com"],
    ["prefix", "桶内目录", "留空存入桶根目录"],
    ["accessKeyId", "Access Key ID", "腾讯云 SecretId"],
    ["secretAccessKey", "Secret Access Key", "腾讯云 SecretKey"],
    ["publicBaseUrl", "公开访问地址", "https://media.example.com"],
    ["expiresSeconds", "签名链接有效秒数", "需覆盖排队和生成时间"],
] as const;

function explain(error: unknown) {
    const key = error instanceof Error ? error.message : "";
    return Object.hasOwn(modelErrorMessages, key) ? modelErrorMessages[key as ModelErrorCode] : "请检查存储配置和浏览器跨域权限。";
}

export function ConfigObjectStorage({ signal }: { signal: AbortSignal }) {
    const { objectStorage: storage, updateObjectStorage: update, setObjectStorage } = useWorkspaceConfigStore();
    const [checking, setChecking] = useState(false);
    const [result, setResult] = useState("");
    const [native, setNative] = useState(useMacBucket);
    const tutorial = <a className="inline-flex font-medium text-foreground underline underline-offset-4" href="https://www.bilibili.com/video/BV1BTyMz1E3N/" target="_blank" rel="noopener noreferrer">腾讯云 COS 配置视频教程 ↗</a>;
    const nativeChoice = macBucketHost && <div className="space-y-3 rounded-lg border border-(--channel-line) p-4">
        <label className="flex items-center gap-3 text-sm font-medium"><SettingsNetworkSwitch id="use-mac-cos" checked={native} onCheckedChange={value => {
            chooseMacBucket(value);
            setNative(value);
            setResult("");
        }} />使用本机预设的腾讯云存储桶</label>
        {native && <>
            <p className="break-all text-sm">{macBucketHost}/{macPrefix}/</p>
            <p className="text-sm text-amber-700 dark:text-amber-400">此桶允许匿名读写，文件以公开链接提供。请勿上传保密素材。</p>
            <p className="text-xs text-muted-foreground">生成时直传本地参考素材。结果默认保存在本机。关闭上方开关可改用自己的私有桶。</p>
            <Button disabled={checking} variant="outline" onClick={async () => {
                setChecking(true);
                setResult("");
                try {
                    const check = new Blob(["canvas-check-" + crypto.randomUUID()], { type: "text/plain" });
                    await macUpload(check, signal, true);
                    setResult("写入和回读内容一致。");
                } catch { if (!signal.aborted) setResult("测试失败，请检查桶的读写权限和网络。"); }
                finally { setChecking(false); }
            }}>{checking ? "正在测试…" : "测试上传和回读"}</Button>
            <p className="text-xs text-muted-foreground">测试会在专用目录保留一个随机命名的文本文件。</p>
            <p role="status" className="text-sm">{result}</p>
        </>}
    </div>;
    if (native) return <div className="settings-network generation-workspace-controls space-y-4">{tutorial}{nativeChoice}</div>;
    const region = storage.region.trim(), bucket = storage.bucket.trim();
    const cosReady = /^[a-z0-9-]+$/.test(region) && /^[a-z0-9-]+-\d+$/.test(bucket);
    const applyCos = () => {
        const domain = "cos." + region + ".myqcloud.com";
        setResult("");
        void setObjectStorage({ ...storage, endpoint: "https://" + domain, publicBaseUrl: "https://" + bucket + "." + domain, forcePathStyle: false });
    };
    let preview = "", issue = "";
    try {
        const paths = storagePaths(storage, "example.png");
        preview = decodeURI(paths.target.href);
    } catch (error) { issue = explain(error); }

    async function check() {
        setChecking(true);
        setResult("");
        let uploaded = false;
        try {
            await workspaceConfigWrites.flush();
            const text = "canvas-check-" + crypto.randomUUID();
            const blob = new Blob([text], { type: "text/plain" });
            const url = await uploadPublicMedia(blob, storage, async () => blob, network.url, signal);
            uploaded = true;
            const read = await fetch(network.url(url), { cache: "no-store", credentials: "omit", signal });
            if (!read.ok || await read.text() !== text) throw new Error();
            setResult("写入和回读内容一致。请在桶内按需清理测试文件。");
        } catch (error) {
            if (!signal.aborted) setResult(uploaded ? "已写入，回读失败。请核对访问地址、读取权限、签名或跨域设置。" : explain(error));
        } finally { setChecking(false); }
    }
    return <div className="settings-network generation-workspace-controls space-y-5">
        {tutorial}
        {nativeChoice}
        <p className="text-sm text-muted-foreground">支持腾讯云 COS、S3、R2 和 MinIO。需要链接的模型会上传本地参考素材。生成结果默认保存在本机，可在节点上手动上传。</p>
        <p className="text-xs leading-5 text-muted-foreground">本地素材直接上传到你的桶，CGER 和上游模型通过链接读取。建议使用私有桶和仅限此目录的读写密钥。请为桶配置浏览器跨域，来源需覆盖本地文件，允许 GET、PUT 以及 Authorization、Content-Type、x-amz-date、x-amz-content-sha256 请求头，无需匿名写入。</p>
        <fieldset disabled={checking} className="min-w-0 space-y-4" onChange={() => setResult("")}>
            <div className="flex flex-wrap items-center gap-3">
                <Button type="button" variant="outline" size="sm" disabled={!cosReady} onClick={applyCos}>填入腾讯云 COS 地址</Button>
                <span className="text-xs text-muted-foreground">先填区域和含 APPID 的桶名。此操作会替换上传、读取地址和寻址方式。</span>
            </div>
            <div className="grid gap-x-5 gap-y-4 md:grid-cols-2">
                {fields.map(([key, label, placeholder]) => {
                    if (key === "publicBaseUrl" && storage.signedRead || key === "expiresSeconds" && !storage.signedRead) return null;
                    const id = "object-storage-" + key;
                    const props = { id, placeholder, value: storage[key] ?? (key === "prefix" ? "references" : ""), onChange: (event: React.ChangeEvent<HTMLInputElement>) => void update(key, event.target.value) };
                    return <div key={key} className="min-w-0">
                        <label htmlFor={id} className="mb-2 block text-sm">{label}</label>
                        {key === "accessKeyId" || key === "secretAccessKey" ? <SettingsPasswordInput {...props} label={label} autoComplete="new-password" /> : <Input {...props} className="settings-network-field" />}
                    </div>;
                })}
            </div>
            <div className="flex flex-wrap items-center gap-x-8 gap-y-3">
                <label className="flex items-center gap-3 text-sm"><SettingsNetworkSwitch id="object-storage-path-style" checked={storage.forcePathStyle} onCheckedChange={(checked) => { setResult(""); void update("forcePathStyle", checked); }} />路径中包含桶名</label>
                <label className="flex items-center gap-3 text-sm"><SettingsNetworkSwitch id="object-storage-signed" checked={!!storage.signedRead} onCheckedChange={(checked) => { setResult(""); void update("signedRead", checked); }} />私有桶使用临时签名链接</label>
            </div>
        </fieldset>
        <div className="rounded-lg border border-(--channel-line) p-4 text-sm">
            <p className="mb-1 text-xs text-muted-foreground">上传路径预览</p>
            <p className="break-all">{preview || issue}</p>
            <p className="mt-2 text-xs text-muted-foreground">{storage.signedRead ? "读取链接按上传地址签名，需有读写权限。到期后对象仍保留。" : "公开地址须对应桶根目录，模型需要能直接读文件。"}</p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
            <Button type="button" variant="outline" disabled={checking || !!issue || !storage.accessKeyId || !storage.secretAccessKey} onClick={check}>{checking ? "正在测试…" : "测试上传和回读"}</Button>
            <span className="text-xs text-muted-foreground">将写入一个随机命名的 .txt 小文件，保留在桶内。</span>
        </div>
        <p role="status" className="text-sm">{result}</p>
    </div>;
}
