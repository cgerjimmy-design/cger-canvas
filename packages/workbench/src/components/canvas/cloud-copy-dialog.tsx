import { useMacBucket, macBucketHost, macPrefix } from "@workbench/services/mac-cos";
import { useEffect, useState } from "react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { modelErrorMessages, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import { useConfigStore } from "@workbench/stores/use-config-store";
import { useWorkspaceConfigStore } from "@workbench/stores/use-workspace-config-store";
import { toPublicMediaUrl } from "@workbench/services/object-storage";
import { CanvasDialog } from "./canvas-dialog";

export type CloudCopy = { signal: AbortSignal; read: () => Promise<Blob>; close: () => void };

export function CloudCopyDialog({ access }: { access: CloudCopy }) {
    const config = useWorkspaceConfigStore((state) => state.objectStorage);
    const local = useMacBucket();
    const [url, setUrl] = useState("");
    const [status, setStatus] = useState("");
    const [busy, setBusy] = useState(false);
    useEffect(() => {
        if (access.signal.aborted) access.close();
        else access.signal.addEventListener("abort", access.close, { once: true });
        return () => access.signal.removeEventListener("abort", access.close);
    }, [access]);
    const upload = async () => {
        setStatus("");
        setBusy(true);
        try {
            const media = await access.read();
            access.signal.throwIfAborted();
            if (config !== useWorkspaceConfigStore.getState().objectStorage) throw new Error();
            const link = await toPublicMediaUrl(media, access.signal);
            access.signal.throwIfAborted();
            setUrl(link);
        } catch (error) {
            const key = error instanceof Error ? error.message : "";
            setStatus(Object.hasOwn(modelErrorMessages, key) ? modelErrorMessages[key as ModelErrorCode] : "上传未完成，请检查素材和存储配置。");
        } finally { setBusy(false); }
    };
    return <CanvasDialog title="上传到对象存储" open onClose={access.close} width={500}>
        <div className="space-y-4 text-sm">
            <p className="break-all">{local ? macBucketHost + "/" + macPrefix : config.bucket ? config.bucket + "/" + (config.prefix ?? "references") : "尚未设置存储桶。"} </p>
            <p className="text-muted-foreground">仅上传当前素材，本地原件保留。{!local && config.signedRead ? "临时链接到期后失效。" : "使用公开链接，持有链接的人可读取此文件。"}</p>
            {url && <Input aria-label="云端链接" readOnly value={url} onFocus={event => event.target.select()} />}
            {status && <p role="status">{status}</p>}
            <div className="flex justify-end gap-2">
                <Button variant="ghost" onClick={access.close}>关闭</Button>
                {url ? <Button onClick={() => navigator.clipboard.writeText(url).then(() => setStatus("链接已复制"), () => setStatus("请选中链接手动复制。"))}>复制链接</Button> : <>
                    <Button variant="outline" disabled={busy} onClick={() => { access.close(); useConfigStore.getState().openConfigDialog(false, "builtin:object-storage"); }}>存储设置</Button>
                    <Button disabled={(!local && !config.bucket) || busy} onClick={upload}>{busy ? "上传中…" : "确认上传"}</Button>
                </>}
            </div>
        </div>
    </CanvasDialog>;
}
