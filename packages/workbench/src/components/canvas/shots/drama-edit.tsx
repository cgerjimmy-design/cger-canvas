import { ArrowUp, ArrowDown, Plus, X, FileText, WandSparkles, Play } from "lucide-react";
import { readScript } from "./drama-import";
import { Relations } from "./relations";
import { useEffect, useRef, useState } from "react";
import { blank, linked, type Book, type Beat } from "./drama";
import { demo, splitScript } from "./drama-script";
import type { Edit } from "./drama-profiles";
export function Script({ b, edit, selected, preview }: { b: Book; edit: Edit; selected: string; preview: () => void }) {
    const [error, warn] = useState("");
    const input = useRef<HTMLInputElement>(null);
    const [reading, loading] = useState(false);
    const latest = useRef(b);
    latest.current = b;
    const generation = useRef(0);
    useEffect(
        () => () => {
            generation.current++;
        },
        [],
    );
    async function upload(file: File) {
        const request = ++generation.current;
        loading(true);
        warn("");
        try {
            const raw = await readScript(file);
            if (request !== generation.current) return;
            if (latest.current !== b) return warn("草稿已变化，未覆盖，请重新选择文件。");
            if (!raw.trim()) throw Error("没有读到剧本正文。");
            const next = splitScript({ ...b, raw });
            if ((b.raw || b.rows.length) && !confirm("用导入的剧本替换原文和分镜草稿？画布上的镜头和档案会保留。")) return;
            edit({ ...next, raw });
        } catch (e) {
            warn(e instanceof Error ? e.message : "无法导入，请另存为纯文本。");
        } finally {
            loading(false);
        }
    }
    function parse() {
        warn("");
        try {
            const next = splitScript(b);
            if (b.rows.length && !confirm("重新拆解会替换下方草稿，已有档案和画布节点保留。继续吗？")) return;
            edit(next);
        } catch (e) {
            warn(e instanceof Error ? e.message : "请检查剧本格式。");
        }
    }
    function render(r: Beat, i: number) {
        const patch = (p: Partial<Beat>) => edit({ rows: b.rows.map((row) => (row === r ? { ...r, ...p } : row)) });
        function move(step: number) {
            const rows = [...b.rows];
            rows.splice(i + step, 0, ...rows.splice(i, 1));
            edit({ rows });
        }
        const tag = "第" + (i + 1) + "镜";
        return (
            <div className="dr-card" key={r.id}>
                <div className="sb-row">
                    <strong>{tag}</strong>
                    <input
                        aria-label={tag + "集数"}
                        value={r.episode}
                        placeholder="集数"
                        className="w-24"
                        onChange={(e) => patch({ episode: e.target.value })}
                    />
                    <select aria-label={tag + "场景"} value={r.place} onChange={(e) => patch({ place: e.target.value })}>
                        <option value="">选择场景</option>
                        {b.places.map((c) => (
                            <option key={c.id} value={c.id}>
                                {c.name}
                            </option>
                        ))}
                    </select>
                    <select
                        aria-label={tag + "说话人"}
                        value={r.speaker}
                        onChange={(e) => {
                            const speaker = e.target.value;
                            patch({ speaker, cast: speaker ? [...new Set([...r.cast, speaker])] : r.cast });
                        }}
                    >
                        <option value="">无对白</option>
                        {b.people.map((c) => (
                            <option key={c.id} value={c.id}>
                                {c.name}
                            </option>
                        ))}
                    </select>
                    <label>
                        <input
                            aria-label={tag + "时长"}
                            type="number"
                            min="1"
                            value={r.seconds}
                            onChange={(e) => patch({ seconds: e.target.value })}
                        />
                        秒
                    </label>
                    <div className="grow" />
                    <button aria-label={tag + "前移"} disabled={!i} onClick={() => move(-1)}>
                        <ArrowUp />
                    </button>
                    <button aria-label={tag + "后移"} disabled={i === b.rows.length - 1} onClick={() => move(1)}>
                        <ArrowDown />
                    </button>
                    <button
                        aria-label={"移除" + tag}
                        onClick={() => {
                            if (!r.text || confirm("从草稿移除" + tag + "？")) edit({ rows: b.rows.filter((row) => row !== r) });
                        }}
                    >
                        <X />
                    </button>
                </div>
                <textarea
                    aria-label={tag + "内容"}
                    placeholder="画面、动作或台词"
                    value={r.text}
                    onChange={(e) => patch({ text: e.target.value })}
                />
                <div className="sb-row mt-2">
                    {[...b.places.filter((c) => c.id === r.place), ...b.people.filter((c) => r.cast.includes(c.id))]
                        .filter((c) => c.views?.length)
                        .map((c) => (
                            <label key={c.id}>
                                {c.name}
                                <select
                                    aria-label={tag + c.name + (c.id === r.place ? "机位" : "造型")}
                                    value={r.choices?.[c.id] || ""}
                                    onChange={(e) => patch({ choices: { ...r.choices, [c.id]: e.target.value } })}
                                >
                                    <option value="">默认{c.id === r.place ? "机位" : "造型"}</option>
                                    {c.views?.map((a, k) => (
                                        <option key={a.id} value={a.id}>
                                            {a.name || "未命名"} · {k + 1}
                                        </option>
                                    ))}
                                </select>
                            </label>
                        ))}
                </div>
                <div className="sb-row mt-2">
                    {!!b.people.length && <span className="sb-hint">出场</span>}
                    {b.people.map((c) => (
                        <label key={c.id}>
                            <input
                                type="checkbox"
                                checked={r.cast.includes(c.id)}
                                disabled={r.speaker === c.id}
                                onChange={(e) => patch({ cast: e.target.checked ? [...r.cast, c.id] : r.cast.filter((id) => id !== c.id) })}
                            />
                            {c.name}
                        </label>
                    ))}
                    <div className="grow" />
                    {i > 0 && b.join && r.place && r.place === b.rows[i - 1].place && r.episode === b.rows[i - 1].episode && (
                        <label>
                            <input type="checkbox" checked={linked(b, i)} onChange={(e) => patch({ cut: !e.target.checked })} />
                            接上一镜
                        </label>
                    )}
                </div>
            </div>
        );
    }
    return (
        <>
            <div className="sb-row">
                <strong>剧本原文</strong>
                <input
                    hidden
                    type="file"
                    ref={input}
                    aria-label="选择剧本文件"
                    accept=".docx,.txt,.md,.tsv,.fountain"
                    onChange={(e) => {
                        const file = e.target.files?.[0];
                        e.target.value = "";
                        if (file) void upload(file);
                    }}
                />
                <button disabled={reading} onClick={() => input.current?.click()}>
                    <FileText />
                    {reading ? "读取中…" : "导入并拆解"}
                </button>
                <div className="grow" />
                <button disabled={!!b.raw} onClick={() => edit({ raw: demo })}>
                    填入示例
                </button>
                <button disabled={!selected} onClick={() => edit({ raw: [b.raw, selected].filter(Boolean).join("\n") })}>
                    <FileText />
                    追加选中文字节点
                </button>
            </div>
            <textarea
                rows={5}
                aria-label="剧本原文"
                placeholder={"第1集\n1-1 车站 夜 外\n人物：小夏、林舟\n△ 小夏收起雨伞。\n林舟：我不走了。"}
                value={b.raw}
                onChange={(e) => edit({ raw: e.target.value })}
            />
            <p className="sb-hint">
                可导入 Word（DOCX）、TXT、MD、TSV 或
                Fountain。本机按行拆解。支持集数、场景、人物、动作、对白，或批量分镜的三列表。核对说话人与出场人物后，可在档案中补充参考图和音色。
            </p>
            <div className="sb-row">
                <label>
                    每镜默认
                    <input
                        aria-label="每镜默认秒数"
                        type="number"
                        min="1"
                        value={b.seconds}
                        onChange={(e) => edit({ seconds: e.target.value })}
                    />
                    秒
                </label>
                <button className="primary" disabled={!b.raw.trim()} onClick={parse}>
                    <WandSparkles />
                    自动拆解
                </button>
                <div className="grow" />
                <strong>{b.rows.length} 镜</strong>
                <button
                    onClick={() => {
                        const last = b.rows.at(-1);
                        edit({ rows: [...b.rows, { ...blank(b.seconds), episode: last?.episode ?? "", place: last?.place ?? "" }] });
                    }}
                >
                    <Plus />
                    加一镜
                </button>
                <button disabled={!b.rows.length} onClick={preview}>
                    <Play />
                    去预演
                </button>
            </div>
            {error && (
                <p className="dr-warning" role="alert">
                    {error}
                </p>
            )}
            <Relations b={b} edit={edit} />
            {b.rows.map(render)}
        </>
    );
}
