import { useEffect, useRef, useState } from "react";
import { Link2, Save, Scissors, Timer, X } from "lucide-react";
import { toast } from "sonner";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { type Book, type audit, validTime } from "./drama";
import { attachTails } from "./drama-tail";
import { Rules } from "./drama-preview";
import type { Edit } from "./drama-profiles";
import type { Media } from "./graph";

export function Toolbox({
    session,
    b,
    edit,
    results,
    media,
    append,
}: {
    session: CanvasSession;
    b: Book;
    edit: Edit;
    results: ReturnType<typeof audit>;
    media: Media[];
    append: (ids: string[]) => void;
}) {
    const [title, name] = useState("");
    const [busy, working] = useState(false);
    const task = useRef<AbortController | null>(null);
    useEffect(() => () => task.current?.abort(), []);
    const built = new Map(results.map((s) => [s.record.row, s.node.id]));
    const byImage = new Map(results.map(({ record, node }) => [record.image, node.id]));
    const videos = new Set(media.filter((m) => m.kind === "video").map((m) => m.key));
    const clips = b.rows.flatMap((r) => {
        const id = built.get(r.id);
        return id && videos.has(id) ? [id] : [];
    });
    const pairs = results.flatMap(({ record: r, node }) => {
        const from = byImage.get(r.previous);
        return from &&
            videos.has(from) &&
            !r.tail &&
            !videos.has(node.id) &&
            node.metadata?.status !== "loading" &&
            node.metadata?.videoMode === "reference" &&
            r.motion === node.metadata?.composerContent
            ? [{ from, to: node.id }]
            : [];
    });
    async function join() {
        if (
            task.current ||
            !pairs.length ||
            !confirm("提取 " + pairs.length + " 段视频的尾帧，作为后续待生成镜头的新参考图？范围为本项目全部短剧镜头，可整体撤销。")
        )
            return;
        const job = new AbortController();
        task.current = job;
        working(true);
        try {
            await attachTails(session, pairs, job.signal);
            toast.success("已接入 " + pairs.length + " 张尾帧。");
        } catch (e) {
            if (!job.signal.aborted) toast.error(e instanceof Error ? e.message : "未接入尾帧，请检查原视频。");
        } finally {
            task.current = null;
            working(false);
        }
    }
    function save() {
        const key = title.trim();
        if (!key || !validTime(b.seconds)) return;
        if (b.presets.some((p) => p.name === key) && !confirm("替换同名预设？")) return;
        edit({
            presets: [
                ...b.presets.filter((p) => p.name !== key),
                { name: key, seconds: b.seconds, ratio: b.ratio, join: b.join, style: b.style },
            ],
        });
        name("");
    }
    return (
        <div className="dr-grid">
            <section>
                <strong>制作预设</strong>
                <p className="sb-hint">保存本项目的全剧风格、画幅、默认秒数和接镜选择，换集后可直接套用。</p>
                <Rules b={b} edit={edit} />
                <textarea aria-label="预设风格" value={b.style} placeholder="全剧风格" onChange={(e) => edit({ style: e.target.value })} />
                <div className="sb-row my-2">
                    <label>
                        默认
                        <input type="number" min="1" value={b.seconds} onChange={(e) => edit({ seconds: e.target.value })} />秒
                    </label>
                    <input className="sb-wide" placeholder="预设名称" value={title} onChange={(e) => name(e.target.value)} />
                    <button disabled={!title.trim() || !validTime(b.seconds)} onClick={save}>
                        <Save />
                        保存预设
                    </button>
                </div>
                {b.presets.map((p) => (
                    <div key={p.name} className="sb-row dr-card">
                        <span className="flex-1">
                            {p.name} · {p.ratio} · {p.seconds}s
                        </span>
                        <button
                            onClick={() => {
                                if (confirm("用预设替换当前风格、画幅、默认时长和接镜选择？"))
                                    edit({ seconds: p.seconds, style: p.style, ratio: p.ratio, join: p.join });
                            }}
                        >
                            套用
                        </button>
                        <button
                            aria-label={"删除预设" + p.name}
                            onClick={() => {
                                if (confirm("删除这个预设？")) edit({ presets: b.presets.filter((x) => x !== p) });
                            }}
                        >
                            <X />
                        </button>
                    </div>
                ))}
            </section>
            <section>
                <strong>批量处理</strong>
                <p className="sb-hint">将草稿中偏长的对白按每秒约 5 字延长，保留更长的原时长。</p>
                <button
                    disabled={!b.rows.some((r) => r.speaker)}
                    onClick={() => {
                        const rows = b.rows.map((r) =>
                            r.speaker && validTime(r.seconds)
                                ? {
                                      ...r,
                                      seconds: String(
                                          Math.max(
                                              Number(r.seconds),
                                              Math.ceil(r.text.replace(/^.*?[：:]/, "").replace(/\s/g, "").length / 5),
                                          ),
                                      ),
                                  }
                                : r,
                        );
                        edit({ rows });
                        toast.success("已延长 " + rows.filter((r, i) => r.seconds !== b.rows[i].seconds).length + " 镜。");
                    }}
                >
                    <Timer />
                    按对白校时
                </button>
                <p className="sb-hint dr-card">全剧已自动接镜的分镜中，前镜有视频、后镜仍为原始待生成参考模式时，可将真实尾帧补到后镜。</p>
                {busy ? (
                    <button onClick={() => task.current?.abort()}>取消截帧</button>
                ) : (
                    <button disabled={!pairs.length} onClick={join}>
                        <Link2 />
                        批量接入尾帧 · {pairs.length}
                    </button>
                )}
                <p className="sb-hint dr-card">按本次草稿的镜头顺序追加最新一版已出片的视频，跳过未完成镜头。</p>
                <button disabled={!clips.length || busy} onClick={() => append(clips)}>
                    <Scissors />
                    送入剪辑 · {clips.length} / {b.rows.length}
                </button>
            </section>
        </div>
    );
}
