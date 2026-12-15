import { useEffect, useRef, useState } from "react";
import { ArrowLeftRight, CopyPlus, Film, Image as Photo, Pause, Play, ScanSearch, Scissors } from "lucide-react";
import { readImageBlob } from "@workbench/services/image-storage";
import { readMediaBlob } from "@workbench/services/file-storage";
import { stamp } from "../edit/media";
import type { Media } from "./graph";

type Pair = [Media, Media];
type Props = {
    options: Media[];
    selected: string[];
    locate: (id: string) => void;
    useImage: (source: Media) => void;
    addVideo: (id: string) => void;
    version: (id: string) => void;
    picked: string[];
};
function useSource(item: Media, attempt: number) {
    const [source, setSource] = useState<{ id: string; attempt: number; url?: string; failed?: boolean }>();
    const id = item.storageKey || item.url || "";
    useEffect(() => {
        let local = "";
        const controller = new AbortController();
        const read = item.kind === "image" ? readImageBlob : readMediaBlob;
        read(item.storageKey, item.url, { signal: controller.signal })
            .then((blob) => {
                if (controller.signal.aborted) return;
                local = URL.createObjectURL(blob);
                setSource({ id, attempt, url: local });
            })
            .catch(() => {
                if (!controller.signal.aborted) setSource({ id, attempt, failed: true });
            });
        return () => {
            controller.abort();
            if (local) URL.revokeObjectURL(local);
        };
    }, [attempt, id, item.kind, item.storageKey, item.url]);
    return source?.id === id && source.attempt === attempt ? source : undefined;
}

function Viewer({ pair }: { pair: Pair }) {
    const [attempt, setAttempt] = useState(0);
    const a = useSource(pair[0], attempt),
        b = useSource(pair[1], attempt);
    const isVideo = pair[0].kind === "video";
    const [split, setSplit] = useState(!isVideo);
    const [percent, slide] = useState(50);
    const [zoom, magnify] = useState(1);
    const [voice, listen] = useState(0);
    const [playing, play] = useState(false);
    const [length, duration] = useState(0);
    const [time, clock] = useState(0);
    const [problem, fail] = useState("");
    const stage = useRef<HTMLDivElement>(null);
    const left = useRef<HTMLVideoElement>(null),
        right = useRef<HTMLVideoElement>(null);
    const dragging = useRef(false);
    function stop() {
        left.current?.pause();
        right.current?.pause();
        play(false);
    }
    function seek(to: number) {
        if (left.current && right.current) {
            left.current.currentTime = right.current.currentTime = to;
            clock(to);
        }
    }
    function loaded() {
        const len = Math.min(left.current?.duration || 0, right.current?.duration || 0);
        if (Number.isFinite(len) && len > 0) duration(len);
    }
    function error() {
        stop();
        fail("无法解码这份素材，请改选其他版本。");
    }
    function start() {
        const l = left.current,
            r = right.current;
        if (!l || !r || !length) return;
        if (time >= length - 0.01) seek(0);
        play(true);
        Promise.all([l.play(), r.play()]).catch((e) => {
            if (e.name !== "AbortError") {
                stop();
                fail("无法同步播放，请检查两段素材的格式。");
            }
        });
    }
    useEffect(() => {
        const l = left.current,
            r = right.current;
        if (!l || !r || !playing) return;
        let raf = 0;
        const sync = () => {
            if (l.ended || r.ended || l.currentTime >= length) {
                stop();
                seek(length);
                return;
            }
            if (!r.seeking && Math.abs(r.currentTime - l.currentTime) > 0.075) r.currentTime = l.currentTime;
            clock(l.currentTime);
            raf = requestAnimationFrame(sync);
        };
        raf = requestAnimationFrame(sync);
        return () => cancelAnimationFrame(raf);
    }, [playing, length]);
    useEffect(
        () => () => {
            for (const el of [left.current, right.current]) {
                if (!el) continue;
                el.pause();
                el.removeAttribute("src");
                el.load();
            }
        },
        [],
    );
    if (problem || a?.failed || b?.failed)
        return (
            <div role="alert" className="sb-empty">
                <p>{problem || "无法读取原素材，请检查本地文件或远程链接。"}</p>
                <button
                    type="button"
                    onClick={() => {
                        fail("");
                        setAttempt((n) => n + 1);
                    }}
                >
                    重新加载
                </button>
            </div>
        );
    if (!a?.url || !b?.url) return <div className="sb-empty">正在载入两份原素材…</div>;
    return (
        <>
            <div className="sb-row sb-tools">
                <button aria-pressed={!split} onClick={() => setSplit(false)}>
                    并排
                </button>
                <button aria-pressed={split} onClick={() => setSplit(true)}>
                    滑动对比
                </button>
                {!isVideo && (
                    <>
                        <i />
                        <ScanSearch size={16} />
                        {[1, 2, 4].map((x) => (
                            <button key={x} aria-pressed={x === zoom} onClick={() => magnify(x)}>
                                {x}×
                            </button>
                        ))}
                    </>
                )}
                <div className="grow" />
                <span className="sb-hint">
                    {isVideo
                        ? "两段从同一时刻播放，到较短片段结束"
                        : zoom > 1
                          ? "移动指针同步查看局部"
                          : "按原比例显示，画幅不同会留边"}
                </span>
            </div>
            <div
                ref={stage}
                className={"sb-stage " + (split ? "wipe" : "")}
                onPointerDown={(e) => {
                    if (split) {
                        dragging.current = true;
                        e.currentTarget.setPointerCapture(e.pointerId);
                        const rect = e.currentTarget.getBoundingClientRect();
                        slide((100 * (e.clientX - rect.left)) / rect.width);
                    }
                }}
                onLostPointerCapture={() => (dragging.current = false)}
                onPointerMove={(e) => {
                    const rect = e.currentTarget.getBoundingClientRect();
                    let x = Math.min(100, Math.max(0, ((e.clientX - rect.left) * 100) / rect.width));
                    if (dragging.current && split) slide(x);
                    if (zoom === 1) return;
                    if (!split) x = (x > 50 ? x - 50 : x) * 2;
                    e.currentTarget.style.setProperty("--origin", x + "% " + ((e.clientY - rect.top) * 100) / rect.height + "%");
                }}
            >
                {[a.url, b.url].map((url, i) => (
                    <div
                        className="sb-pane"
                        key={i}
                        style={split && i === 1 ? { clipPath: "inset(0 0 0 " + percent + "%)" } : undefined}
                    >
                        {isVideo ? (
                            <video
                                playsInline
                                preload="auto"
                                muted={voice !== i}
                                ref={i ? right : left}
                                src={url}
                                onLoadedMetadata={loaded}
                                onError={error}
                            />
                        ) : (
                            <img
                                draggable={false}
                                src={url}
                                alt={pair[i].title}
                                onError={error}
                                style={{ transform: "scale(" + zoom + ")" }}
                            />
                        )}
                    </div>
                ))}
                <span>A</span>
                <span>B</span>
                {split && (
                    <div className="sb-divider" style={{ left: percent + "%" }}>
                        <ArrowLeftRight size={24} />
                    </div>
                )}
            </div>
            {split && (
                <input
                    className="sb-slide"
                    type="range"
                    aria-label="对比位置"
                    value={percent}
                    onChange={(e) => slide(+e.target.value)}
                />
            )}
            {isVideo && (
                <div className="sb-row sb-play">
                    <button
                        disabled={!length}
                        onClick={() => (playing ? stop() : start())}
                        aria-label={playing ? "暂停对比" : "同步播放"}
                    >
                        {playing ? <Pause /> : <Play />} {playing ? "暂停" : "同步播放"}
                    </button>
                    <span>
                        {stamp(time)} / {stamp(length)}
                    </span>
                    <input
                        aria-label="同步播放位置"
                        className="grow"
                        type="range"
                        step=".001"
                        min="0"
                        max={length}
                        value={time}
                        onChange={(e) => {
                            stop();
                            seek(+e.target.value);
                        }}
                    />
                    {["听 A", "听 B", "静音"].map((t, i) => (
                        <button key={t} aria-pressed={voice === i} onClick={() => listen(i)}>
                            {t}
                        </button>
                    ))}
                </div>
            )}
        </>
    );
}

export function Compare({ options, selected, locate, useImage, addVideo, version, picked }: Props) {
    const order = [...options.filter((o) => selected.includes(o.node.id)), ...options.filter((o) => !selected.includes(o.node.id))];
    const videos = order.filter((o) => o.kind === "video"),
        images = order.filter((o) => o.kind === "image");
    const [video, mode] = useState(
        videos.length >= 2 && (images.length < 2 || order.find((o) => o.kind !== "audio")?.kind === "video"),
    );
    const [a, left] = useState(""),
        [b, right] = useState("");
    const items = video ? videos : images;
    const first = items.find((i) => i.key === a) || items[0],
        second = items.find((i) => i.key === b && i !== first) || items.find((i) => i !== first);
    function choose(index: number, key: string) {
        if (!first || !second) return;
        if (index === 0) {
            if (second.key === key) right(first.key);
            left(key);
        } else {
            if (first.key === key) left(second.key);
            right(key);
        }
    }
    return (
        <div>
            <div className="sb-row">
                <button aria-pressed={!video} onClick={() => mode(false)}>
                    <Photo />
                    图片 {images.length}
                </button>
                <button aria-pressed={video} onClick={() => mode(true)}>
                    <Film />
                    视频 {videos.length}
                </button>
                <span className="grow" />
                {first && second && (
                    <button onClick={() => choose(0, second.key)}>
                        <ArrowLeftRight />
                        交换 A / B
                    </button>
                )}
            </div>
            {!first || !second ? (
                <div className="sb-empty">请在画布上准备至少两{video ? "段视频" : "张图片，同一节点生成的多张图也可以对比"}。</div>
            ) : (
                <>
                    <div className="sb-pair">
                        {[first, second].map((item, i) => (
                            <label key={i}>
                                <b>{i ? "B" : "A"}</b>
                                <select
                                    aria-label={"素材 " + (i ? "B" : "A")}
                                    value={item.key}
                                    onChange={(e) => choose(i, e.target.value)}
                                >
                                    {items.map((m, n) => (
                                        <option key={m.key} value={m.key}>
                                            {n + 1}. {m.title}
                                            {m.node.metadata?.model ? " · " + m.node.metadata.model : ""}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        ))}
                    </div>
                    <Viewer
                        key={JSON.stringify([
                            first.key,
                            second.key,
                            first.storageKey || first.url,
                            second.storageKey || second.url,
                        ])}
                        pair={[first, second]}
                    />
                    <div className="sb-pair">
                        {[first, second].map((m, i) => (
                            <div className="sb-row" key={i}>
                                <button onClick={() => locate(m.node.id)}>定位 {i ? "B" : "A"}</button>
                                <button onClick={() => version(m.node.id)} title="复制提示词、参数和原输入连线，保留原结果">
                                    <CopyPlus />
                                    另建版本
                                </button>
                                {video ? (
                                    <button aria-pressed={picked.includes(m.node.id)} onClick={() => addVideo(m.node.id)}>
                                        <Scissors />
                                        {picked.includes(m.node.id) ? "已选" : "选用"} {i ? "B" : "A"}
                                    </button>
                                ) : (
                                    <button className="primary" onClick={() => useImage(m)}>
                                        用 {i ? "B" : "A"} 建视频节点
                                    </button>
                                )}
                            </div>
                        ))}
                    </div>
                </>
            )}
        </div>
    );
}
