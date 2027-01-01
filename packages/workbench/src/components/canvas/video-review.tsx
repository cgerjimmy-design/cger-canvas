import type { VideoContext, VideoPolicy } from "./canvas-node-generation";
import { lineLabel } from "@workbench/lib/cger-catalog";
import type { videoRequestPlan } from "@workbench/services/api/video";
import { CanvasDialog } from "./canvas-dialog";
import { useSyncExternalStore } from "react";
import { subscribeVideoCheck, videoCheckStatus } from "@workbench/services/video-check";
import { toast } from "sonner";

const policies = { locked: "锁定正文", linked: "合并文本", selected: "仅点名", saved: "上次素材" };
type Props = {
    hasSaved: boolean;
    submission?: string;
    video: VideoContext;
    plan: ReturnType<typeof videoRequestPlan>;
    open: boolean;
    show: (value: boolean) => void;
    change: (value: VideoPolicy) => void;
};

export function VideoReview({ hasSaved, submission, video, plan, open, show, change }: Props) {
    const receipt = useSyncExternalStore(subscribeVideoCheck, () => videoCheckStatus(submission));
    const errors = [...video.errors, ...plan.errors];
    const n = video.imageCount + video.videoCount + video.audioCount;
    const length = plan.chars + (plan.limit ? "/" + plan.limit : "") + " 字";
    const o = plan.options;
    const limits = plan.media;
    const frames = ["首帧", "尾帧"];
    const durationRange = plan.durations?.length && plan.durations.every((n,i) => n === plan.durations![0] + i)
        ? [plan.durations[0], plan.durations[plan.durations.length - 1]].join("–") : plan.durations?.join(" / ");
    return <>
        <button type="button" className="mt-1 flex w-full flex-wrap items-center justify-between gap-1 rounded-lg bg-current/5 px-2 py-1.5 text-xs hover:bg-current/10"
            onClick={() => show(true)}>
            <span>{policies[video.policy]} · {length}{plan.byteLimit ? " · " + plan.bytes + "/" + plan.byteLimit + " 字节" : ""} · {n} 份素材</span>
            <strong className={errors.length ? "text-orange-500" : ""}>{errors.length ? errors.length + " 项待修正" : "提交预览"} ›</strong>
        </button>
        <CanvasDialog title="视频提交预览" open={open} width={660} onClose={() => show(false)}>
            <div className="space-y-3 text-sm leading-relaxed" data-canvas-no-zoom>
                <div className="flex gap-1">
                    {(Object.keys(policies) as VideoPolicy[]).filter(k => k !== "saved" || hasSaved || video.policy === k).map(key =>
                        <button type="button" key={key} aria-pressed={key === video.policy} onClick={() => change(key)}
                            className="rounded-md border px-3 py-1 aria-pressed:bg-blue-600 aria-pressed:text-white">{policies[key]}</button>)}
                </div>
                <p className="text-xs opacity-75">{video.policy === "locked" ? "保留正文和换行，只展开素材编号。发送全部连线素材，不追加连线文本。" :
                    video.policy === "saved" ? "仅沿用上次保存的素材顺序，忽略当前连线。若原节点引用已断开，请改用下方所列编号。" :
                    video.policy === "linked" ? "在正文后追加点名文本。未点名文本时追加全部连线文本。发送全部连线素材。" :
                    "只发送点名的素材和文本，依照连线顺序重新连续编号。"} 修改选项会保存到此节点。</p>
                {!!errors.length && <div role="alert" className="rounded-lg bg-orange-500/10 p-2">{errors.join(" ")}</div>}
                <div className="flex justify-between gap-2">
                    <strong>提交正文 · {length} · {plan.bytes}{plan.byteLimit ? "/" + plan.byteLimit : ""} 字节</strong>
                    <button type="button" className="underline" onClick={async () => {
                        try { await navigator.clipboard.writeText(video.prompt); toast.success("正文已复制"); }
                        catch { toast.error("请选中正文后手动复制"); }
                    }}>复制正文</button>
                </div>
                <textarea aria-label="提交正文" readOnly value={video.prompt} className="h-40 w-full resize-y rounded-lg border bg-transparent p-2" />
                <div><strong>素材与文本 · {n} 份素材{plan.cap != null && " / 上限 " + plan.cap}</strong>
                    {limits && <span className="ml-2 text-xs">最多 {limits.images ?? 0} 图 · {limits.videos ?? 0} 视频 · {limits.audios ?? 0} 音频</span>}
                    {video.rows.map(row => <div key={row.nodeId} className="flex gap-3 border-b py-1 text-xs">
                        <b className="min-w-20">{row.label} {plan.frames && row.included && row.kind === "image" && frames[Number(row.label.slice(3)) - 1]}</b>
                        <span className="break-all">{row.title} <small className="opacity-75">{row.detail}</small></span><span className="ml-auto break-all opacity-60">{row.nodeId}</span>
                    </div>)}
                </div>
                <div><strong>{plan.name}{plan.line && " · " + lineLabel(plan.line)}</strong> · {o.seconds} 秒 · {o.resolution} · {o.ratio}
                    <div className="text-xs opacity-80">时长 {durationRange || (plan.low ? plan.low + "–" + plan.high : "未知")} 秒　清晰度 {plan.resolutions?.join(" / ") || "未知"}　画幅 {plan.ratios?.join(" / ") || "未知"}</div>
                    {plan.line?.hint && <div>{plan.line.hint}</div>}
                    {plan.line?.limits?.rows.map(row => <div className="text-xs" key={row.field}>{[row.label, row.size, row.detail, row.formats?.join(" / ")].filter(Boolean).join(" · ")}</div>)}
                    {plan.line?.limits?.note && <div className="text-xs">{plan.line.limits.note}</div>}
                    {plan.cger && <div>声音开关 {plan.audioSwitch ? o.generateAudio ? "开启" : "关闭" : "未传递"} · 水印开关未传递 · {plan.frames ? "首尾帧" : n ? "普通参考" : "纯文本"}</div>}
                </div>
                {receipt && <div className="rounded-md border p-2 text-xs">上次提交 · {receipt}</div>}
                <div className="break-all text-xs opacity-75">正文 SHA-256　{plan.promptSha}
                    <div>{o.fidelity?.remote && "提交时中转将复核正文、参数与各类素材链接顺序。"}{plan.warnings.join(" ")}</div>
                </div>
            </div>
        </CanvasDialog>
    </>;
}
