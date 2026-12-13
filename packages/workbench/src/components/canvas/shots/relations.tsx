import { Plus, X } from "lucide-react";
import type { Book } from "./drama";
import type { Edit } from "./drama-profiles";
export function Relations({ b, edit }: { b: Book; edit: Edit }) {
    const rows = b.relations ?? [];
    if (b.people.length < 2 && !rows.length) return null;
    return (
        <section className="dr-card">
            <div className="sb-row">
                <strong>人物关系 · {rows.length}</strong>
                <span className="grow sb-hint">仅把勾选的关系带入二人同场的分镜。</span>
                <button
                    disabled={b.people.length < 2}
                    onClick={() =>
                        edit({
                            relations: [...rows, { from: b.people[0].id, to: b.people[1].id, label: "", source: "", confirmed: false }],
                        })
                    }
                >
                    <Plus />
                    添加关系
                </button>
            </div>
            {rows.map((row, i) => {
                const patch = (v: Partial<typeof row>) =>
                    edit({ relations: rows.map((r) => (r === row ? { ...r, confirmed: false, ...v } : r)) });
                const person = (field: "from" | "to") => (
                    <select
                        aria-label={"关系" + (i + 1) + (field === "from" ? "人物" : "对象")}
                        value={row[field]}
                        onChange={(e) => patch({ [field]: e.target.value })}
                    >
                        {b.people.map((c) => (
                            <option value={c.id} key={c.id}>
                                {c.name || "未命名"}
                            </option>
                        ))}
                    </select>
                );
                return (
                    <div className="dr-variant" key={i}>
                        <div className="sb-row">
                            {person("from")} 是 {person("to")} 的
                            <input
                                aria-label={"关系" + (i + 1) + "说明"}
                                value={row.label}
                                className="sb-wide"
                                onChange={(e) => patch({ label: e.target.value })}
                                placeholder="如 妹妹、同事"
                            />
                            <label>
                                <input
                                    type="checkbox"
                                    disabled={!row.label.trim() || row.from === row.to}
                                    checked={row.confirmed}
                                    onChange={(e) => patch({ confirmed: e.target.checked })}
                                />
                                确认关系
                            </label>
                            <button aria-label={"移除关系" + (i + 1)} onClick={() => edit({ relations: rows.filter((x) => x !== row) })}>
                                <X />
                            </button>
                        </div>
                        {row.source && <p className="sb-hint">原文 · {row.source}</p>}
                    </div>
                );
            })}
        </section>
    );
}
