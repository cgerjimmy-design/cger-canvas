// 在仓库根目录运行，参数依次为现有节点数、布局（row 或 grid）、重复次数。
// packages/workbench/node_modules/.bin/tsx --tsconfig packages/workbench/tsconfig.json verification/benchmark-agent.mts 4000 row 5
// 仅使用合成画布。每轮新增 200 个同位置节点，单独预热一次。
// 预演与应用计入输入校验、指纹、回执读写和会话落盘。回执与项目存储均在内存中，
// 不含浏览器、真实 IndexedDB、界面渲染、MCP 通信或模型等待。重放和撤销不计时。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { catalog } from "../packages/shared/src/canvas/tools/personal.ts";
import { initializeStorage } from "../packages/workbench/src/services/storage/runtime.ts";
import { createMemoryCollection, createMemoryStorage } from "../packages/workbench/tests/helpers/storage.ts";

const [nodeCount = "4000", layout = "row", repeats = "5"] = process.argv.slice(2);
const count = Number(nodeCount);
const rounds = Number(repeats);
assert(Number.isSafeInteger(count) && count >= 0 && Number.isSafeInteger(rounds) && rounds > 0);
assert(layout === "row" || layout === "grid");

initializeStorage(createMemoryStorage());
const require = createRequire(new URL("../packages/workbench/package.json", import.meta.url));
const journal = createMemoryCollection();
require("localforage").createInstance = () => ({
    getItem: async (key: string) => structuredClone(await journal.getItem(key)),
    setItem: journal.setItem,
});

const { CanvasSession } = await import("../packages/workbench/src/lib/canvas/canvas-session.ts");
const { createCanvasStore } = await import("../packages/workbench/src/stores/canvas/use-canvas-store.ts");
const { useAgentStore } = await import("../packages/workbench/src/stores/use-agent-store.ts");
const { dispatch } = await import("../packages/workbench/src/lib/agent/personal-canvas.ts");

const columns = layout === "row" ? Math.max(count, 1) : 100;
const node = (id: string, x: number, y: number) => ({
    id, type: "text", title: "t", position: { x, y }, width: 300, height: 200,
});
const nodes = Array.from({ length: count }, (_, i) => ({
    ...node(String(i), i % columns * 340, Math.floor(i / columns) * 240), metadata: {},
}));
const ops = Array.from({ length: 200 }, (_, i) => ({
    ...node("new" + i, 0, 0), type: "add_node", nodeType: "text",
}));
const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
await store.getState().load();
const projectId = store.getState().importProject({ nodes, connections: [] });
await store.getState().flush(projectId);
const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
useAgentStore.setState({ canvasContext: { session, signal: session.signal } });
const call = async (name: string, input: object) => {
    const args = catalog[name].schema.parse({ projectId, ...input });
    const response = await dispatch(name, args, {}, () => {}, () => {});
    return response.result;
};
const samples: { preview: number; apply: number; total: number }[] = [];
try {
    for (let i = 0; i <= rounds; i++) {
        const commandId = "bench" + i;
        const before = session.getSnapshot();
        const start = performance.now();
        const preview = await call("canvas_preview", { commandId, ops });
        const previewMs = performance.now() - start;
        assert.equal(preview.status, "preview");
        assert.equal(session.getSnapshot().revision, before.revision);
        const applyStart = performance.now();
        const applied = await call("canvas_apply", { commandId });
        const applyMs = performance.now() - applyStart;
        assert.equal(applied.status, "applied");
        const after = session.getSnapshot();
        assert.equal(after.nodes.length, count + ops.length);
        const expected = ops.map((op, index) => ({ id: op.id, position: { x: (Math.min(columns, count) + index) * 340, y: 0 } }));
        const positions = ({ id, position }: { id: string; position: unknown }) => ({ id, position });
        assert.deepEqual(preview.nodes.map(positions), expected);
        assert.deepEqual(after.nodes.slice(count).map(positions), expected);
        assert.deepEqual(await call("canvas_apply", { commandId }), applied);
        assert.equal(session.getSnapshot().revision, after.revision);
        session.undo({ kind: "agent" });
        await session.flush();
        assert.deepEqual(session.getSnapshot().nodes, before.nodes);
        if (i) samples.push({ preview: previewMs, apply: applyMs, total: previewMs + applyMs });
    }
} finally {
    useAgentStore.setState({ canvasContext: null });
    await session.close();
}
const median = (key: keyof typeof samples[number]) => {
    const values = samples.map(sample => sample[key]).sort((a, b) => a - b);
    return (values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2;
};
console.log({ count, layout, rounds, previewMs: median("preview"), applyMs: median("apply"), totalMs: median("total") });
