import { useState } from "react";
import { Link2 } from "lucide-react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import { formatConfigReference } from "@infinite-canvas/shared/canvas/config-references";
import { appearance, type Book } from "./drama";
import { Still } from "./drama-preview";
import type { Media } from "./graph";

export function ApplyProfiles({
    book,
    node,
    session,
    items,
    close,
}: {
    book: Book;
    node: CanvasNodeData;
    session: CanvasSession;
    items: Media[];
    close: () => void;
}) {
    const [selected, set] = useState<Record<string, boolean>>({});
    const [views, pick] = useState<Record<string, string>>({});
    const media = new Map(items.map((m) => [m.key, m]));
    const rows = [...book.people, ...book.places].flatMap((p) => {
        const actor = book.people.includes(p);
        const selectedView = views[p.id] ?? (!p.picture ? p.views?.find((v) => v.picture)?.id : undefined);
        const { picture, detail } = appearance(p, selectedView);
        const assets = [
            { key: picture, label: actor ? "主体" : "场景", kind: "image" },
            { key: p.sheet, label: "三视图", kind: "image" },
            { key: node.type === "video" && p.voice, label: "音色", kind: "audio" },
        ];
        return assets.flatMap(({ key, label, kind }) => {
            if (!key) return [];
            const id = p.id + label;
            const m = media.get(key);
            const bad = !m || m.kind !== kind || key === node.id;
            const title = p.name + " · " + label;
            return [
                {
                    p,
                    id,
                    key,
                    m,
                    title,
                    bad,
                    selectedView,
                    detail: label === "主体" || label === "场景" ? detail : "",
                    options: label === "主体" || label === "场景" ? p.views : undefined,
                },
            ];
        });
    });
    const chosen = rows.filter((x) => selected[x.id] && !x.bad);
    const changeMode = node.type === "video" && node.metadata?.videoMode !== "reference";
    function connect() {
        const { nodes, connections } = session.getSnapshot();
        const current = nodes.find((n) => n.id === node.id);
        if (!current || current.metadata?.status === "loading" || session.signal.aborted) return;
        const ids = new Set(chosen.map((x) => x.key));
        const descendants = new Set([node.id]);
        for (const id of descendants) for (const link of connections) if (link.fromNodeId === id) descendants.add(link.toNodeId);
        if ([...ids].some((id) => descendants.has(id))) return toast.error("所选素材来自本节点的下游，请换用其他素材以免形成循环。");
        const ops: CanvasDocumentOp[] = [];
        let text = current.metadata?.composerContent ?? current.metadata?.prompt ?? "";
        for (const id of ids) {
            if (!connections.some((c) => c.fromNodeId === id && c.toNodeId === node.id))
                ops.push({ type: "connect_nodes", connection: { id: nanoid(), fromNodeId: id, toNodeId: node.id } });
        }
        for (const x of chosen) {
            const line = [x.title, x.detail, formatConfigReference(x.key)].filter(Boolean).join(" ");
            if (!text.split("\n").includes(line)) text += (text ? "\n" : "") + line;
        }
        ops.push({
            type: "update_node",
            id: node.id,
            metadata: { composerContent: text, ...(changeMode ? { videoMode: "reference" } : {}) },
        });
        session.transact(ops, { source: { kind: "ui" }, selection: { nodeIds: [node.id], connectionId: null } });
        close();
        toast.success("已连线并加入提示词，可撤销");
    }
    return (
        <>
            <div className="nt-list">
                {rows.map(({ id, key, m, title, options, p, bad, selectedView }) => (
                    <div key={id} className="nt-link">
                        <label>
                            <input
                                type="checkbox"
                                disabled={bad}
                                checked={!bad && !!selected[id]}
                                onChange={(e) => set({ ...selected, [id]: e.target.checked })}
                            />
                            {m?.kind === "image" && (
                                <span className="nt-mini">
                                    <Still m={m} />
                                </span>
                            )}
                            <span>
                                {title}
                                {bad && (key === node.id ? "（当前节点）" : "（请重新绑定）")}
                            </span>
                        </label>
                        {options?.length ? (
                            <select
                                aria-label={title + "参考"}
                                value={selectedView ?? ""}
                                onChange={(e) => pick({ ...views, [p.id]: e.target.value })}
                            >
                                <option value="" disabled={!p.picture}>
                                    主图
                                </option>
                                {options.map((v) => (
                                    <option key={v.id} value={v.id} disabled={!v.picture}>
                                        {v.name || "未命名"}
                                    </option>
                                ))}
                            </select>
                        ) : null}
                    </div>
                ))}
            </div>
            {!rows.length ? (
                <p>先在本画布的图片节点绑定主体或场景。视频也可引用音频节点绑定的音色。</p>
            ) : (
                <>
                    <p className="nt-caption">
                        保留原提示词，追加选中的参考并自动连线。{changeMode ? "视频将切换至参考模式。" : ""}不会自动生成。
                    </p>
                    <button className="nt-confirm" onClick={connect} disabled={!chosen.length || node.metadata?.status === "loading"}>
                        <Link2 size={16} />
                        连线并引用{chosen.length ? " · " + chosen.length : ""}
                    </button>
                </>
            )}
        </>
    );
}
