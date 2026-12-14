import { useEffect, useMemo, useRef, useState } from "react";
import { Pause, Play, Scissors, AudioLines } from "lucide-react";
import { stamp } from "./media";

function waveform(audio: AudioBuffer) {
    const size = 240;
    const channels = Array.from({ length: audio.numberOfChannels }, (_, i) => audio.getChannelData(i));
    const peaks = Array.from({ length: size }, (_, i) => {
        let peak = 0;
        const end = Math.floor(((i + 1) * audio.length) / size);
        for (const c of channels) for (let j = Math.floor((i * audio.length) / size); j < end; j++) peak = Math.max(peak, Math.abs(c[j]));
        return peak;
    });
    const max = Math.max(...peaks) || 1;
    return peaks
        .map((p, i) => {
            const h = Math.max(1, (p / max) * 34);
            return "M" + (i * 2 + 1) + " " + (36 - h) + "v" + 2 * h;
        })
        .join("");
}
export function Trim({ audio, initial, save }: { audio: AudioBuffer; initial: number; save: (ranges: [number, number][]) => void }) {
    const { length, sampleRate: rate } = audio;
    const shape = useMemo(() => waveform(audio), [audio]);
    const [head, move] = useState(initial > 0 && initial < audio.duration ? Math.round(initial * rate) : Math.floor(length / 2));
    const [start, left] = useState(0),
        [end, right] = useState(length);
    const [playing, play] = useState(false);
    const [error, warn] = useState("");
    const ctx = useRef<AudioContext | null>(null),
        active = useRef<AudioBufferSourceNode | null>(null);
    const frame = useRef(0);
    function stop() {
        cancelAnimationFrame(frame.current);
        if (active.current) {
            active.current.onended = null;
            active.current.stop();
            active.current.disconnect();
            active.current = null;
        }
        play(false);
    }
    useEffect(
        () => () => {
            stop();
            void ctx.current?.close();
        },
        [],
    );
    function listen(from: number, until: number) {
        stop();
        warn("");
        try {
            const context = (ctx.current ??= new AudioContext());
            const source = context.createBufferSource();
            active.current = source;
            source.buffer = audio;
            source.connect(context.destination);
            const at = context.currentTime;
            const tick = () => {
                move(Math.min(until, from + Math.round((context.currentTime - at) * rate)));
                frame.current = requestAnimationFrame(tick);
            };
            source.onended = () => {
                if (active.current === source) {
                    stop();
                    move(until);
                }
            };
            void context.resume().catch(() => {
                if (active.current === source) {
                    stop();
                    warn("无法播放，请检查设备的音频输出。");
                }
            });
            source.start(at, from / rate, (until - from) / rate);
            play(true);
            tick();
        } catch {
            stop();
            warn("当前设备无法试听，请检查音频输出。");
        }
    }
    const pct = (v: number) => (100 * v) / length + "%";
    const seconds = (v: number) => Number((v / rate).toFixed(5));
    const input = (name: string, value: number, update: (n: number) => void) => (
        <label>
            {name}
            <input
                aria-label={name + "（秒）"}
                type="number"
                min={0}
                max={seconds(length)}
                step="any"
                value={seconds(value)}
                onChange={(e) => {
                    stop();
                    const t = e.target.valueAsNumber;
                    update(Number.isFinite(t) ? Math.max(0, Math.min(length, Math.round(t * rate))) : 0);
                }}
            />
        </label>
    );
    const valid = start < end;
    return (
        <>
            <div className="flex items-center justify-between text-xs tabular-nums">
                <span>播放头 {stamp(head / rate)}</span>
                <span>总长 {stamp(length / rate)}</span>
            </div>
            <div
                className="relative h-20 rounded-lg overflow-hidden"
                style={{ background: "color-mix(in srgb,currentColor 6%,transparent)" }}
            >
                {valid && (
                    <div
                        className="absolute inset-y-0"
                        style={{
                            left: pct(start),
                            width: pct(end - start),
                            background: "color-mix(in srgb,currentColor 11%,transparent)",
                            borderInline: "1px solid",
                        }}
                    />
                )}
                <svg aria-hidden viewBox="0 0 480 72" preserveAspectRatio="none" className="absolute inset-0 size-full opacity-65">
                    <path d={shape} stroke="currentColor" strokeWidth="1.35" />
                </svg>
                <div className="absolute inset-y-0 w-0.5 bg-current" style={{ left: "min(" + pct(head) + ", calc(100% - 2px))" }} />
                <input
                    aria-label="波形播放头"
                    aria-valuetext={stamp(head / rate)}
                    className="absolute inset-0 size-full cursor-crosshair opacity-0"
                    type="range"
                    min={0}
                    max={length}
                    step={1}
                    value={head}
                    onChange={(e) => {
                        stop();
                        move(+e.target.value);
                    }}
                />
            </div>
            <div className="flex flex-wrap gap-2">
                <button onClick={() => (playing ? stop() : listen(head === length ? 0 : head, length))}>
                    {playing ? (
                        <>
                            <Pause size={15} />
                            暂停
                        </>
                    ) : (
                        <>
                            <Play size={15} />
                            从此播放
                        </>
                    )}
                </button>
                <button
                    onClick={() => {
                        stop();
                        left(head);
                    }}
                >
                    设为起点
                </button>
                <button
                    onClick={() => {
                        stop();
                        right(head);
                    }}
                >
                    设为终点
                </button>
                <button
                    onClick={() => {
                        stop();
                        left(0);
                        right(length);
                        move(Math.floor(length / 2));
                    }}
                >
                    重置
                </button>
            </div>
            <div className="grid grid-cols-2 gap-3">
                {input("起点", start, left)}
                {input("终点", end, right)}
            </div>
            <div className="flex items-center justify-between gap-2">
                <button disabled={!valid} onClick={() => listen(start, end)}>
                    <Play size={15} />
                    试听选段
                </button>
                <span className="nt-caption">{valid ? "选段 " + stamp((end - start) / rate) : "起点须早于终点"}</span>
            </div>
            <div className="flex flex-wrap gap-2">
                <button
                    className="nt-confirm grow"
                    disabled={!valid}
                    onClick={() => {
                        stop();
                        save([[start, end]]);
                    }}
                >
                    <AudioLines size={16} />
                    保存选段
                </button>
                <button
                    className="nt-confirm grow"
                    disabled={head <= 0 || head >= length}
                    onClick={() => {
                        stop();
                        save([
                            [0, head],
                            [head, length],
                        ]);
                    }}
                >
                    <Scissors size={16} />
                    从播放头剪开
                </button>
            </div>
            <p className="nt-caption">拖动波形上的播放头定位。保存选段会新建一个节点，剪开会把整段原声分成前后两个节点。</p>
            {error && <p role="alert">{error}</p>}
        </>
    );
}
