import { readMediaBlob } from "@workbench/services/file-storage";
import { useEffect, useMemo, useRef, useState } from "react";
import { SkipBack, SkipForward, Pause, Play, Clapperboard, Link2 } from "lucide-react";
import { loadImagePreview } from "@workbench/services/image-storage";
import { type Media } from "./graph";
import { type Book, linked, plan, validTime } from "./drama";
import type { Edit } from "./drama-profiles";
function Film({ media, time, playing }: { media: Media; time: number; playing: boolean }) {
    const ref = useRef<HTMLVideoElement>(null);
    const [error, warn] = useState("");
    const [src, url] = useState("");
    const [attempt, setAttempt] = useState(0);
    useEffect(() => {
        const job = new AbortController();
        let local = "";
        url("");
        warn("");
        void readMediaBlob(media.storageKey, media.url, { signal: job.signal })
            .then((blob) => {
                if (job.signal.aborted) return;
                local = URL.createObjectURL(blob);
                url(local);
            })
            .catch(() => {
                if (!job.signal.aborted) warn("视频读取失败，可重试或切回分镜图。");
            });
        return () => {
            job.abort();
            if (ref.current) {
                ref.current.pause();
                ref.current.removeAttribute("src");
                ref.current.load();
            }
            if (local) URL.revokeObjectURL(local);
        };
    }, [attempt, media.storageKey, media.url]);
    useEffect(() => {
        const v = ref.current;
        if (!v || !src) return;
        const sync = () => {
            const t = Math.min(time, Math.max(0, v.duration - 0.001));
            if (Number.isFinite(t) && Math.abs(v.currentTime - t) > (playing ? 0.2 : 0.012)) v.currentTime = t;
            if (!playing || time >= v.duration) v.pause();
            else if (v.paused) void v.play().catch(() => {});
        };
        if (v.readyState) sync();
        else v.addEventListener("loadedmetadata", sync);
        return () => v.removeEventListener("loadedmetadata", sync);
    }, [time, playing, src]);
    return error ? (
        <span role="alert" className="inline-flex flex-col items-center gap-2">
            <span>{error}</span>
            <button type="button" onClick={() => setAttempt((n) => n + 1)}>重试加载</button>
        </span>
    ) : src ? (
        <video ref={ref} aria-label="预演视频" playsInline muted src={src} onError={() => warn("无法解码，请切回分镜图。")} />
    ) : (
        <span>载入视频…</span>
    );
}
export function Still({ m }: { m: Media }) {
    const [src, show] = useState("");
    useEffect(() => {
        let active = true;
        show("");
        if (m.storageKey)
            void loadImagePreview(m.storageKey)
                .then((url) => {
                    if (active && url) show(url);
                })
                .catch(() => {});
        else if (m.url && /^(blob:|data:image\/)/.test(m.url)) show(m.url);
        return () => {
            active = false;
        };
    }, [m.storageKey, m.url]);
    return src ? <img src={src} alt={m.title} /> : <span className="sb-hint">{m.title}</span>;
}
export function Rules({ b, edit }: { b: Book; edit: Edit }) {
    return (
        <div className="sb-row">
            <label>
                画幅
                <select value={b.ratio} onChange={(e) => edit({ ratio: e.target.value as Book["ratio"] })}>
                    <option>9:16</option>
                    <option>16:9</option>
                    <option>1:1</option>
                </select>
            </label>
            <label>
                <input type="checkbox" checked={b.join} onChange={(e) => edit({ join: e.target.checked })} />
                同集同场自动接镜
            </label>
        </div>
    );
}
type Props = {
    b: Book;
    edit: Edit;
    media: Media[];
    built: Map<string, string>;
    videos: Map<string, string>;
    create: (shots: ReturnType<typeof plan>["shots"]) => void;
    script: () => void;
};
export function Preview({ b, media, built, videos, edit, create, script }: Props) {
    const [useVideo, videoMode] = useState(true);
    const library = useMemo(() => new Map(media.map((m) => [m.key, m])), [media]);
    const [at, seek] = useState(0);
    const [playing, play] = useState(false);
    const { shots, errors, notes } = useMemo(() => plan(b, media), [b, media]);
    const starts = [0];
    for (const r of b.rows) starts.push(starts.at(-1)! + (validTime(r.seconds) ? Number(r.seconds) : 0));
    const total = starts.at(-1)!;
    useEffect(() => {
        if (!playing) return;
        const start = performance.now() - at * 1000;
        let raf: number;
        function tick(t: number) {
            const time = Math.max(0, (t - start) / 1000);
            seek(Math.min(time, total));
            if (time >= total) play(false);
            else raf = requestAnimationFrame(tick);
        }
        raf = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(raf);
    }, [playing, total]);
    if (!b.rows.length)
        return (
            <div className="sb-empty">
                <p>先拆解剧本或手动加一镜。</p>
                <button onClick={script}>去剧本拆解</button>
            </div>
        );
    const i = Math.min(
        b.rows.length - 1,
        starts.findLastIndex((t) => t <= at),
    );
    const r = b.rows[i];
    const image = library.get(r.still || built.get(r.id) || "");
    const clip = library.get(r.clip || videos.get(r.id) || "");
    const showVideo = useVideo && clip?.kind === "video";
    function binding(field: "still" | "clip", kind: Media["kind"], label: string) {
        return (
            <label>
                {label}
                <select
                    aria-label={"本镜" + label}
                    value={r[field] || ""}
                    onChange={(e) => {
                        play(false);
                        edit({ rows: b.rows.map((row) => (row === r ? { ...row, [field]: e.target.value } : row)) });
                    }}
                >
                    <option value="">自动匹配已建镜头</option>
                    {r[field] && !library.has(r[field]) && <option value={r[field]}>原素材已失效</option>}
                    {media
                        .filter((m) => m.kind === kind)
                        .map((m) => (
                            <option key={m.key} value={m.key}>
                                {m.title}
                            </option>
                        ))}
                </select>
            </label>
        );
    }
    const pictures = image ? [image] : shots[i].drama!.refs.filter((m) => m.kind === "image");
    function jump(index: number) {
        play(false);
        seek(starts[index]);
    }
    return (
        <>
            <div className="sb-row">
                <Rules b={b} edit={edit} />
                <div className="grow" />
                <strong>
                    {b.rows.length} 镜 · {total} 秒
                </strong>
                <button
                    className="primary"
                    disabled={!!errors.length}
                    onClick={() => {
                        play(false);
                        create(shots);
                    }}
                >
                    <Clapperboard />
                    建到画布
                </button>
            </div>
            <p className="sb-hint">
                按计划时长静音播放。已有视频优先，短片段定格至切镜，缺片时显示分镜图、参考图或文字。自动接镜把上一张分镜图连入下一镜，出片后可在工具箱接入真实尾帧。建镜不调用模型。
            </p>
            <div className="dr-player">
                <div>
                    <div className="dr-stage">
                        <div className="dr-screen" style={{ aspectRatio: b.ratio.replace(":", "/") }}>
                            {showVideo ? (
                                <Film key={r.id + clip.key} media={clip} time={at - starts[i]} playing={playing} />
                            ) : pictures.length ? (
                                pictures.map((m) => <Still key={m.key} m={m} />)
                            ) : (
                                <span className="sb-hint">{r.text || "待补充"}</span>
                            )}
                        </div>
                    </div>
                    <div className="sb-row mt-2">
                        <button disabled={!i} aria-label="上一镜" onClick={() => jump(i - 1)}>
                            <SkipBack />
                        </button>
                        <button
                            disabled={!total}
                            onClick={() => {
                                if (at >= total) seek(0);
                                play(!playing);
                            }}
                        >
                            {playing ? <Pause /> : <Play />}
                            {playing ? "暂停" : "播放"}
                        </button>
                        <button disabled={i === b.rows.length - 1} aria-label="下一镜" onClick={() => jump(i + 1)}>
                            <SkipForward />
                        </button>
                        <input
                            className="min-w-0 flex-1"
                            aria-label="预演进度"
                            type="range"
                            min={0}
                            max={total}
                            step="any"
                            value={at}
                            onChange={(e) => {
                                play(false);
                                seek(Number(e.target.value));
                            }}
                        />
                        <span>
                            {at.toFixed(1)} / {total}s
                        </span>
                    </div>
                    <p>
                        <strong>第 {i + 1} 镜</strong>　{r.episode}　{b.places.find((p) => p.id === r.place)?.name}　
                        {showVideo ? "视频" : image ? "分镜图" : pictures.length ? "参考图" : "文字卡"}
                    </p>
                    <div className="whitespace-pre-wrap">{r.text}</div>
                    <label>
                        <input type="checkbox" checked={useVideo} onChange={(e) => videoMode(e.target.checked)} />
                        优先播放视频
                    </label>
                    <div className="dr-bind">
                        {binding("still", "image", "分镜图")}
                        {binding("clip", "video", "视频")}
                    </div>
                    <p className="sb-hint">{shots[i].drama!.record.cast.map((c) => c.name + (c.voice ? " · 已绑音色" : "")).join("、")}</p>
                </div>
                <div className="dr-sequence">
                    {b.rows.map((row, j) => (
                        <button key={row.id} aria-pressed={i === j} onClick={() => jump(j)}>
                            <span>{starts[j]}s</span>
                            <span className="dr-thumb">
                                {(() => {
                                    const m =
                                        library.get(row.still || built.get(row.id) || "") ??
                                        shots[j].drama?.refs.find((m) => m.kind === "image");
                                    return m ? <Still m={m} /> : j + 1;
                                })()}
                            </span>
                            {library.has(row.clip || videos.get(row.id) || "") && <small className="dr-warning">已出片</small>}
                            {linked(b, j) && <Link2 aria-label="接镜" />}
                            <span className="truncate">{row.text || "待补充"}</span>
                            <span>{row.seconds} 秒</span>
                        </button>
                    ))}
                </div>
            </div>
            {!!(errors.length + notes.length) && (
                <div className="dr-card">
                    <strong>{errors.length ? "请先修正" : "预演提示"}</strong>
                    {errors.map((e) => (
                        <p role="alert" key={e} className="dr-warning">
                            {e}
                        </p>
                    ))}
                    {notes.map((n) => (
                        <p key={n} className="sb-hint">
                            {n}
                        </p>
                    ))}
                </div>
            )}
        </>
    );
}
