import { useCallback, useEffect, useRef, useState } from "react";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { CanvasDialog } from "@workbench/components/canvas/canvas-dialog";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { missingOrder } from "@workbench/lib/canvas/canvas-generation-helpers";
import { subscribeRuntimeWake } from "@workbench/lib/local-socket";
import { lineLabel } from "@workbench/lib/cger-catalog";
import { cgerBase, isCgerUrl } from "@workbench/lib/model-utils";
import { storage } from "@workbench/services/storage/runtime";
import { videoChannelFingerprint } from "@workbench/services/api/video";
import { callScriptsReady } from "@workbench/stores/use-call-script-store";
import { findGroupModel, channelWrites, encodeGroupModel, resolveModelRequestConfig, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import { ModelExecutionError } from "@infinite-canvas/shared/model-http";
import { toast } from "sonner";

type Row = { id: string; created: number; model: string; state: string; seconds?: number; resolution?: string };
type Choice = { title: string; rows: Row[]; pick: (row: Row) => Promise<void> };
type Proof = { run: string; model: string; fingerprint: string };
type AutoAttempt = { run: string; count: number; lastAt: number };

const key = (session: CanvasSession, node: string) => "cger:video-order:" + JSON.stringify([session.projectId, node]);
const video = builtinCallScripts.find(s => s.id === "cger-video")!;
const states: Record<string, string> = { completed: "已完成", processing: "生成中", checking: "查询中", queued: "排队中", submitting: "提交中", failed: "已失败", uncertain: "待核对" };

// Write the receipt before POST. Only the original device, project, node and channel can resume automatically.
export async function reserveOrder(session: CanvasSession, node: string, config: AiConfig, run: string, fingerprint: string) {
    const call = resolveModelRequestConfig(config, config.model || config.videoModel);
    if (call.scriptId !== video.id || call.script !== video.source || !isCgerUrl(call.baseUrl)) return undefined;
    await session.flush();
    const model = encodeGroupModel(call.groupId, call.model);
    await storage.preferences.setItem<Proof>(key(session, node), { run, model, fingerprint });
    if (session.getSnapshot().nodes.find(n => n.id === node)?.metadata?.webVideoSubmissionId !== run)
        throw new ModelExecutionError("MODEL_TASK_CONFLICT");
    return run;
}

type Recover = (node: CanvasNodeData, model: string, run: string, id: string, fingerprint: string, script: string, submittedAt: number | undefined) => Promise<void>;
export function useVideoRecovery(session: CanvasSession, recover: Recover) {
    const [choice, setChoice] = useState<Choice | null>(null);
    const [busy, setBusy] = useState(false);
    const active = useRef(new Set<string>());
    const autoAttempts = useRef(new Map<string, AutoAttempt>());

    const find = useCallback(async (node: CanvasNodeData, automatic = false) => {
        if (active.current.has(node.id)) return false;
        active.current.add(node.id);
        try {
            await Promise.all([callScriptsReady, channelWrites.flush()]);
            const proof = await storage.preferences.getItem<Proof>(key(session, node.id));
            const exact = !!proof && proof.run === node.metadata?.cgerRecoveryId;
            if (automatic && (!exact || !/^[a-f0-9-]{36}$/i.test(proof.run))) return false;
            const config = useConfigStore.getState().config;
            const selected = exact ? proof.model : node.metadata?.model;
            if (!selected) throw new Error("请先选定原来的 CGER 视频模型和 Key。");
            const call = resolveModelRequestConfig(config, selected);
            if (!isCgerUrl(call.baseUrl) || !call.apiKey || call.scriptId !== video.id)
                throw new Error("请先切回原 CGER 视频分组和 Key。");
            const model = encodeGroupModel(call.groupId, call.model);
            const run = automatic && exact ? proof.run : crypto.randomUUID();
            const fingerprint = await videoChannelFingerprint(config, model, run);
            if (exact && (automatic ? fingerprint : await videoChannelFingerprint(config, model, proof.run)) !== proof.fingerprint) throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
            const bind = async (id: string, submittedAt: number | undefined) => {
                if (await videoChannelFingerprint(useConfigStore.getState().config, model, run) !== fingerprint)
                    throw new ModelExecutionError("MODEL_VIDEO_CONNECTION_CHANGED");
                const current = session.getSnapshot().nodes.find(n => n.id === node.id);
                if (!current || current.metadata?.model !== node.metadata?.model || current.metadata?.webVideoTask !== node.metadata?.webVideoTask ||
                    current.metadata?.cgerRecoveryId !== node.metadata?.cgerRecoveryId || current.metadata?.status !== "error")
                    throw new ModelExecutionError("MODEL_TASK_CONFLICT");
                await recover(current, model, run, id, fingerprint, video.source, submittedAt);
                return true;
            };
            if (automatic) return await bind("receipt:" + run, node.metadata?.generationSubmittedAt);
            const timeout = AbortSignal.timeout(20_000);
            const response = await fetch(cgerBase + "/videos?view=recent", {
                headers: { Authorization: "Bearer " + call.apiKey.trim() }, signal: AbortSignal.any([session.signal, timeout]), redirect: "error", cache: "no-store", credentials: "omit",
            }).then(res => res.ok ? res.json() : null).catch(() => null);
            session.signal.throwIfAborted();
            if (timeout.aborted) throw new Error("查询原单超时，请点击「找回原单」重试。未提交生成。");
            if (!response) throw new Error("未能读取原单，请检查网络和原 Key。未提交生成。");
            const list = response.data;
            if (!Array.isArray(list)) throw new Error("暂时无法读取生成记录，请稍后再试。");
            const line = findGroupModel(config, selected)?.model?.catalog?.line;
            const rows = list.filter((r: Row) => r.model === (line?.model ?? call.model) && /^job_[0-9a-f]{32}$/.test(r.id));
            session.signal.throwIfAborted();
            setChoice({ title: line ? line.model + " · " + lineLabel(line) : call.model, rows, pick: async row => { await bind(row.id, Number.isFinite(row.created) && row.created > 0 ? row.created * 1000 : undefined); } });
            return true;
        } catch (error) {
            if (!automatic && !session.signal.aborted) toast.error(error instanceof Error ? error.message : "找回失败，未重新生成。");
            return false;
        } finally { active.current.delete(node.id); }
    }, [recover, session]);

    const recoverAllMissing = useCallback(async (force = false, targetNodeId?: string): Promise<number> => {
        if (session.signal.aborted) return 0;
        const now = Date.now();
        let started = 0;
        for (const node of session.getMetadataNodes()) {
            if (targetNodeId && node.id !== targetNodeId) continue;
            const recoveryId = typeof node.metadata?.cgerRecoveryId === "string" ? node.metadata.cgerRecoveryId : "";
            if (node.metadata?.webVideoTask || !missingOrder(node) || !recoveryId || active.current.has(node.id)) continue;
            const record = autoAttempts.current.get(node.id);
            if (!force && record && record.run === recoveryId) {
                const cooldownMs = Math.min(60_000, 5_000 * 2 ** Math.max(0, record.count - 1));
                if (now >= record.lastAt && now - record.lastAt < cooldownMs) continue;
            }
            const nextCount = record && record.run === recoveryId ? (force ? 1 : record.count + 1) : 1;
            autoAttempts.current.set(node.id, { run: recoveryId, count: nextCount, lastAt: now });
            started += 1;
            void find(node, true);
        }
        return started;
    }, [find, session]);

    // 不仅在进入画布时自动找回，在开着画布期间若提交遭遇闪断产生 cgerRecoveryId 或网络恢复唤醒时，
    // 也自动凭本机预存回执（receipt:<run>）无感衔接查原单（0 重发新单、0 二次扣费），免关画布！
    useEffect(() => {
        void recoverAllMissing(false);
        const unsubscribeSession = session.subscribe(() => {
            void recoverAllMissing(false);
        });
        const unsubscribeWake = subscribeRuntimeWake((reason) => {
            void recoverAllMissing(reason === "manual-sync" || reason === "online" || reason === "system-resume" || reason === "clock-jump");
        });
        return () => {
            unsubscribeSession();
            unsubscribeWake();
        };
    }, [recoverAllMissing, session]);

    const dialog = choice && <CanvasDialog open title="找回原单" width={540} onClose={() => setChoice(null)}>
        <p className="mb-3 text-sm">当前 Key · {choice.title} · 近 48 小时</p>
        <p className="mb-3 text-xs text-muted-foreground">多人共用 Key 时会看到其他人的订单。请核对完整任务号，勿仅凭时间或模型选择。取回只查询原单，不重新扣费。</p>
        <div className="thin-scrollbar max-h-[52vh] overflow-y-auto">
            {choice.rows.length === 0 && <p className="py-4 text-sm">未找到同模型记录，请检查原 Key、提交时间和线路。</p>}
            {choice.rows.map(r => <div key={r.id} className="flex items-center justify-between gap-3 border-t py-3 text-sm">
                <div className="min-w-0"><p>{new Date(r.created * 1000).toLocaleString("zh-CN", { hour12: false })}（本地） · {r.resolution} {r.seconds ? r.seconds + " 秒" : ""}</p>
                    <p className="select-text break-all font-mono text-xs text-muted-foreground">{r.id}</p></div>
                <Button size="sm" variant="outline" disabled={busy || !["completed","processing","queued","checking","submitting","uncertain"].includes(r.state)}
                    onClick={() => { setBusy(true); setChoice(null); void choice.pick(r).catch(e => { if (!session.signal.aborted) toast.error(e.message); }).finally(() => setBusy(false)); }}>
                    {r.state === "completed" ? "取回视频" : r.state === "uncertain" ? "跟进原单" : states[r.state] || "待复核"}
                </Button>
            </div>)}
        </div>
    </CanvasDialog>;
    return { find, recoverAllMissing, dialog };
}
