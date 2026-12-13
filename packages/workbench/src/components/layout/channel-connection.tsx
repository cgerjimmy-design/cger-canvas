import { useEffect, useRef, useState } from "react";
import { Activity, CircleAlert, CircleCheck, LoaderCircle } from "lucide-react";
import { toast } from "sonner";
import type { ModelChannel, ModelGroup, ModelListFormat } from "@infinite-canvas/shared/channels";
import { ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { StorageError } from "@infinite-canvas/shared/storage-data";
import { workbenchMessageOptions } from "@workbench/components/ui/sonner";
import { channels } from "@workbench/services/channels/runtime";
import { channelWrites } from "@workbench/stores/use-config-store";

type Props = { channel: ModelChannel; group?: ModelGroup; format?: ModelListFormat; compact?: boolean; editing?: boolean };
type Result = { state: "idle" | "testing" | "ok" | "error"; detail: string };
const idle: Result = { state: "idle", detail: "只查询模型列表，不发起生成" };

// Settings and the canvas toolbar mount separately. Group objects are replaced on key edits.
// Keep the latest test in memory only, without storing the API key or serializing it.
const recent = new WeakMap<ModelGroup, { baseUrl: string; format: ModelListFormat; result: Result }>();

export function ChannelConnection({ channel, group, format = "openai", compact, editing }: Props) {
    const active = useRef<AbortController | null>(null);
    const [{ state, detail }, update] = useState(idle);
    useEffect(() => {
        const previous = group && recent.get(group);
        update(!editing && previous?.baseUrl === channel.baseUrl && previous.format === format ? previous.result : idle);
        return () => {
            active.current?.abort();
            active.current = null;
        };
    }, [channel.id, channel.baseUrl, group, format, editing]);

    function finish(result: Result) {
        if (group) recent.set(group, { baseUrl: channel.baseUrl, format, result });
        update(result);
    }

    async function test() {
        if (active.current) {
            active.current.abort();
            active.current = null;
            update(idle);
            return;
        }
        const controller = new AbortController();
        if (group) recent.delete(group);
        active.current = controller;
        const { signal } = controller;
        update({ state: "testing", detail: "正在查询模型列表…" });
        try {
            if (!group || !(group.apiKey?.trim() || group.hasApiKey)) throw new ModelExecutionError("MODEL_LIST_AUTH", "此分组未填写 API Key，请先填写密钥。");
            await channelWrites.flush();
            signal.throwIfAborted();
            const names = await channels.listModels(channel, group, format, signal);
            signal.throwIfAborted();
            const count = new Set(names).size;
            finish({ state: "ok", detail: count ? "已连通 · 可查询 " + count + " 个模型" : "已连通 · 模型列表为空" });
        } catch (error) {
            if (signal.aborted) return;
            const detail = error instanceof ModelExecutionError || error instanceof StorageError ? error.message : modelErrorMessages.MODEL_LIST_FAILED;
            finish({ state: "error", detail });
            if (compact) toast.error(detail, workbenchMessageOptions.error);
        } finally {
            if (active.current === controller) active.current = null;
        }
    }

    const ok = state === "ok";
    const failed = state === "error";
    const testing = state === "testing";
    const Icon = testing ? LoaderCircle : ok ? CircleCheck : failed ? CircleAlert : Activity;
    const tone = ok ? "text-green-700 dark:text-green-400" : failed ? "text-destructive" : "text-muted-foreground";
    const label = testing ? "取消测试" : compact && ok ? "已连通" : compact && failed ? "未连通" : "测试连接";
    return <div className={"flex min-w-0 items-center gap-2 text-xs " + tone}>
        <button type="button" className="inline-flex shrink-0 cursor-pointer items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-1 font-medium hover:bg-muted"
            title={(group?.name ? group.name + " · " : "") + detail + (ok || failed ? " · 点击重新测试" : "")}
            aria-label={label + " · " + detail} onClick={test}>
            <Icon className={testing ? "size-3.5 animate-spin" : "size-3.5"} />{label}
        </button>
        <span role="status" className={compact ? "sr-only" : "min-w-0 break-words leading-5 [overflow-wrap:anywhere]"}>{detail}</span>
    </div>;
}
