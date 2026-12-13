import { useState } from "react";
import { z } from "zod";
import type { Clip, Piece, Source } from "./media";
import { stamp } from "./media";

const range = z.object({ clip: z.string(), source: z.string(), start: z.number().finite(), end: z.number().finite() });
export type Retake = z.infer<typeof range>;
export function readRetake(raw: unknown) {
    const check = range.safeParse(raw);
    return check.success && check.data.start >= 0 && check.data.end > check.data.start ? check.data : undefined;
}
export function spliceShot(clips: Clip[], piece: Piece, start: number, end: number, asset: string) {
    if (
        !clips.some((c) => c.id === piece.id) ||
        ![start, end].every(Number.isFinite) ||
        start < piece.start ||
        end > piece.end ||
        end <= start
    )
        throw Error("请在当前片段内选择重拍范围。");
    const part: Clip = { id: crypto.randomUUID(), asset, start: 0, end: end - start, gain: piece.gain, offset: 0 };
    const updated = clips.flatMap((c) =>
        c.id !== piece.id
            ? [c]
            : [
                  ...(start > c.start ? [{ ...c, end: start }] : []),
                  part,
                  ...(end < c.end ? [{ ...c, start: end, id: crypto.randomUUID() }] : []),
              ],
    );
    return { part, updated };
}
type Props = {
    piece: Piece;
    position: number;
    choices: (Source & { range?: Retake })[];
    busy: boolean;
    prepare: (range: Retake, note: string) => void;
    replace: (start: number, end: number, src: Source) => void;
};
export function RetakePanel({ piece, position, choices, busy, prepare, replace }: Props) {
    const matched = choices.filter((c) => c.range?.clip === piece.id && c.range.source === piece.media.id);
    const [selected, pick] = useState(matched.at(-1)?.id ?? "");
    const src = choices.find((c) => c.id === selected);
    const [start, setStart] = useState(String(src?.range?.start ?? piece.start)),
        [end, setEnd] = useState(String(src?.range?.end ?? piece.end));
    const [note, describe] = useState("");
    const valid = !!start && !!end && +start >= piece.start && +end <= piece.end && +start < +end;
    return (
        <details className="cut-retake" open={matched.length > 0 || undefined}>
            <summary>片段局部重拍{matched.length ? " · 已有候选" : ""}</summary>
            <p>只替换所选时间，保留两侧和独立音轨。时间按原素材计算。</p>
            <div className="cut-row">
                <input aria-label="重拍起点" type="number" step="any" value={start} onChange={(e) => setStart(e.target.value)} />
                <button onClick={() => setStart(String(position))}>当前为起点</button>
            </div>
            <div className="cut-row">
                <input aria-label="重拍终点" type="number" step="any" value={end} onChange={(e) => setEnd(e.target.value)} />
                <button onClick={() => setEnd(String(position))}>当前为终点</button>
            </div>
            <p role="status">
                {valid ? stamp(+start) + " → " + stamp(+end) + " · " + (+end - +start).toFixed(3) + " 秒" : "请在片段内选择起止时间"}
            </p>
            <textarea aria-label="局部重拍要求" placeholder="希望这一段怎么改？" value={note} onChange={(e) => describe(e.target.value)} />
            <button
                className="w-full cut-primary"
                disabled={!valid || busy}
                onClick={() => prepare({ source: piece.media.id, clip: piece.id, start: +start, end: +end }, note.trim())}
            >
                提取首尾帧并建重拍节点
            </button>
            <p>在画布选支持首尾帧的模型，核价后点生成。出片再回这里确认替换，也可选其他已出片视频。超长部分会裁去，原件保留。</p>
            <select
                aria-label="重拍候选"
                value={selected}
                onChange={(e) => {
                    const value = e.target.value;
                    pick(value);
                    const v = matched.find((m) => m.id === value)?.range;
                    if (v) {
                        setStart(String(v.start));
                        setEnd(String(v.end));
                    }
                }}
            >
                <option value="">选择替换视频</option>
                {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                        {matched.includes(c) ? "本镜 · " : ""}
                        {c.title}
                    </option>
                ))}
            </select>
            <button className="w-full" disabled={!valid || !src || busy} onClick={() => src && replace(+start, +end, src)}>
                替换选段
            </button>
        </details>
    );
}
