import { useState } from "react";
import { Save, Plus, X } from "lucide-react";
import { nanoid } from "nanoid";
import { toast } from "sonner";
import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { type CanvasNodeData, type CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import type { Book } from "./drama";
import type { Edit } from "./drama-profiles";
import { nextSpace } from "./graph";
type Kit = NonNullable<Book["kits"]>[number];
function settings(node: CanvasNodeData, ids: Map<string, string>) {
    const m = node.metadata ?? {};
    const result: CanvasNodeMetadata = {};
    for (const key of [
        "fontSize",
        "generationType",
        "model",
        "reasoningEffort",
        "size",
        "quality",
        "background",
        "count",
        "textCount",
        "seconds",
        "vquality",
        "generateAudio",
        "watermark",
        "videoMode",
        "audioVoice",
        "audioFormat",
        "audioSpeed",
        "audioInstructions",
        "freeResize",
    ] as const)
        if (m[key] !== undefined) Object.assign(result, { [key]: m[key] });
    if (m.groupId && ids.has(m.groupId)) result.groupId = ids.get(m.groupId);
    if (node.type === "text" && m.content != null) {
        result.content = m.content;
        result.status = "success";
    }
    for (const key of ["composerContent", "prompt"] as const) {
        if (m[key] == null) continue;
        result[key] = parseComposerTokens(m[key])
            .map((t) => {
                if (t.type !== "reference") return t.value;
                const id = ids.get(t.nodeId);
                if (!id) throw Error("「" + node.title + "」引用了选区外的素材，请把对应节点一起选中。");
                return formatConfigReference(id);
            })
            .join("");
    }
    return result;
}
function deploy(session: CanvasSession, kit: Kit, center: { x: number; y: number }) {
    const { nodes, connections } = kit;
    if (!nodes.length) return;
    const ids = new Map(nodes.map((n) => [n.id, nanoid()]));
    const left = Math.min(...nodes.map((n) => n.position.x)),
        top = Math.min(...nodes.map((n) => n.position.y));
    const space = nextSpace(
        session.getSnapshot().nodes,
        center,
        Math.max(...nodes.map((n) => n.position.x + n.width)) - left,
        Math.max(...nodes.map((n) => n.position.y + n.height)) - top,
    );
    const copies = nodes.map((n) => ({
        ...n,
        id: ids.get(n.id)!,
        position: { x: n.position.x - left + space.x, y: n.position.y - top + space.y },
        metadata: settings(n, ids),
    }));
    const edges = connections.map((e) => ({ id: nanoid(), fromNodeId: ids.get(e.fromNodeId)!, toNodeId: ids.get(e.toNodeId)! }));
    session.transact(
        [
            ...copies.map((node) => ({ type: "add_node" as const, node })),
            ...edges.map((connection) => ({ type: "connect_nodes" as const, connection })),
        ],
        { source: { kind: "ui" }, selection: { nodeIds: copies.map((n) => n.id), connectionId: null } },
    );
    return copies[0].id;
}
export function Kits({
    b,
    edit,
    session,
    locate,
    center,
}: {
    b: Book;
    edit: Edit;
    session: CanvasSession;
    locate: (id: string) => void;
    center: () => { x: number; y: number };
}) {
    const graph = session.getSnapshot();
    const [title, name] = useState("");
    const [picked, select] = useState<string[]>(graph.selection.nodeIds.slice());
    const ids = new Set(picked);
    const children = new Map<string, string[]>();
    for (const node of graph.nodes)
        if (node.metadata?.groupId) {
            const group = node.metadata.groupId;
            const parts = children.get(group) ?? [];
            parts.push(node.id);
            children.set(group, parts);
        }
    for (const parent of ids) for (const child of children.get(parent) ?? []) ids.add(child);
    const nodes = graph.nodes.filter((n) => ids.has(n.id));
    const connections = graph.connections.filter((e) => ids.has(e.fromNodeId) && ids.has(e.toNodeId));
    const kits = b.kits ?? [];
    function save() {
        try {
            if (!title.trim() || !nodes.length) return;
            const mapping = new Map(nodes.map((n) => [n.id, n.id]));
            const kit = {
                name: title.trim(),
                nodes: nodes.map((n) => {
                    if (!["image", "audio", "video", "text", "group"].includes(n.type)) throw Error("请只选文字、图片、音频、视频或分组。");
                    const { id, type, title, position, width, height } = n;
                    return { id, type, title, position: { ...position }, width, height, metadata: settings(n as CanvasNodeData, mapping) };
                }),
                connections: connections.map((e) => ({ ...e })),
            };
            const old = kits.find((k) => k.name === kit.name);
            if (old && !confirm("替换本项目的同名节点模板？")) return;
            edit({ kits: [...kits.filter((k) => k !== old), kit] });
            name("");
        } catch (err) {
            toast.error(err instanceof Error ? err.message : "未保存模板。");
        }
    }
    return (
        <section className="dr-card">
            <div className="sb-row">
                <strong>节点组合模板</strong>
                <span className="sb-hint">
                    {nodes.length} 节点 · {connections.length} 连线
                </span>
            </div>
            <p className="sb-hint">
                保留本项目的布局、文字、参数、内部引用与连线。素材位留空，不复制历史结果和运行任务。插入后可整体撤销。
            </p>
            <details>
                <summary>选择模板节点</summary>
                <div className="sb-row">
                    <button onClick={() => select(graph.selection.nodeIds.slice())}>使用画布选区</button>
                    <button onClick={() => select(graph.nodes.map((n) => n.id))}>全选节点</button>
                    <button onClick={() => select([])}>取消全选</button>
                </div>
                <div className="dr-pick">
                    {graph.nodes.map((n) => (
                        <label key={n.id}>
                            <input
                                type="checkbox"
                                checked={ids.has(n.id)}
                                disabled={!!n.metadata?.groupId && ids.has(n.metadata.groupId)}
                                onChange={(e) => select(e.target.checked ? [...picked, n.id] : picked.filter((x) => x !== n.id))}
                            />
                            {n.title || n.type}
                        </label>
                    ))}
                </div>
            </details>
            <div className="sb-row mt-2">
                <input
                    className="sb-wide"
                    aria-label="节点模板名称"
                    placeholder="例如 双人对白正反打"
                    value={title}
                    onChange={(e) => name(e.target.value)}
                />
                <button disabled={!title.trim() || !nodes.length} onClick={save}>
                    <Save />
                    保存节点模板
                </button>
            </div>
            {kits.map((k) => (
                <div key={k.name} className="sb-row dr-variant">
                    <strong>{k.name}</strong>
                    <span className="sb-hint grow">
                        {k.nodes.length} 节点 · {k.connections.length} 连线
                    </span>
                    <button
                        onClick={() => {
                            try {
                                const id = deploy(session, k, center());
                                if (id) locate(id);
                            } catch (e) {
                                toast.error(e instanceof Error ? e.message : "模板插入失败。");
                            }
                        }}
                    >
                        <Plus />
                        插入画布
                    </button>
                    <button
                        aria-label={"移除模板" + k.name}
                        onClick={() => {
                            if (confirm("删除节点模板「" + k.name + "」？已建节点保留。")) edit({ kits: kits.filter((a) => a !== k) });
                        }}
                    >
                        <X />
                    </button>
                </div>
            ))}
        </section>
    );
}
