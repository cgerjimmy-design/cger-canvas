// 在仓库根目录运行，参数依次为现有节点数、布局（row 或 grid）、重复次数。
// packages/workbench/node_modules/.bin/tsx --tsconfig packages/workbench/tsconfig.json verification/perf-daily-agent.mts 2000 grid 9
// 仅使用合成画布。单节点读取、批量改稿、分镜预演和应用各预热一次。
// 预演与应用计入输入校验、指纹、回执读写和会话落盘。回执与项目存储均在内存中，
// 不含浏览器、真实 IndexedDB、界面渲染、MCP 通信或模型等待。重放和撤销不计时。
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { catalog } from "../packages/shared/src/canvas/tools/personal.ts";
import { initializeStorage } from "../packages/workbench/src/services/storage/runtime.ts";
import { createMemoryCollection, createMemoryStorage } from "../packages/workbench/tests/helpers/storage.ts";

const [nodeCount = "2000", layout = "grid", repeats = "9"] = process.argv.slice(2);
const count = Number(nodeCount);
const rounds = Number(repeats);
assert(Number.isSafeInteger(count) && count >= 100 && Number.isSafeInteger(rounds) && rounds > 0);
assert(layout === "row" || layout === "grid");

initializeStorage(createMemoryStorage());
const require = createRequire(new URL("../packages/workbench/package.json", import.meta.url));
const journal = createMemoryCollection();
let onPending: (() => void) | undefined;
require("localforage").createInstance = () => ({
    getItem: async (key: string) => structuredClone(await journal.getItem(key)),
    removeItem: journal.removeItem,
    setItem: async (key: string, entry: { receipt: { status: string } }) => {
        await journal.setItem(key, entry);
        if (entry.receipt.status === "unknown" || entry.receipt.status === "transferring") onPending?.();
    },
});

const { CanvasSession } = await import("../packages/workbench/src/lib/canvas/canvas-session.ts");
const { createCanvasStore, useCanvasStore } = await import("../packages/workbench/src/stores/canvas/use-canvas-store.ts");
const { useAgentStore } = await import("../packages/workbench/src/stores/use-agent-store.ts");
const { dispatch } = await import("../packages/workbench/src/lib/agent/personal-canvas.ts");

const columns = layout === "row" ? Math.max(count, 1) : 100;
const node = (id: string, x: number, y: number) => ({
    id, type: "text", title: "t", position: { x, y }, width: 300, height: 200,
});
const nodes = Array.from({ length: count }, (_, i) => ({
    ...node(String(i), i % columns * 340, Math.floor(i / columns) * 240), metadata: {},
}));
const projects = createMemoryCollection();
const store = createCanvasStore(projects, createMemoryCollection());
await store.getState().load();
const projectId = store.getState().importProject({ nodes, connections: [] });
await store.getState().flush(projectId);
const session = new CanvasSession({ project: store.getState().openProject(projectId)!, store: store.getState() });
useAgentStore.setState({ canvasContext: { session, signal: session.signal } });
const call = async (name: string, input: object) => {
    const args = catalog[name].schema.parse(["canvas_command_get", "canvas_project_create"].includes(name) ? input : { projectId, ...input });
    const response = await dispatch(name, args, { read: assert.fail }, () => {}, () => {});
    return response.result;
};

const samples: { preview: number; apply: number; total: number }[] = [];
const median = (key: keyof typeof samples[number]) => {
    const values = samples.map(row => row[key]).sort((a, b) => a - b);
    return (values[Math.floor((rounds - 1) / 2)] + values[Math.floor(rounds / 2)]) / 2;
};
const updates = (size: number) => Array.from({ length: size }, (_, index) => ({
    type: "update_node", id: String(index), patch: { metadata: { prompt: "新提示词" + index } },
}));
const shots = (size: number) => Array.from({ length: size }, (_, index) => ({ text: "分镜" + index }));
const cases = [
    { name: "update1", tool: "canvas_preview", args: { ops: updates(1) } },
    { name: "update20", tool: "canvas_preview", args: { ops: updates(20) } },
    { name: "update100", tool: "canvas_preview", args: { ops: updates(100) } },
    { name: "shots10", tool: "canvas_script_storyboard", args: { shots: shots(10) } },
    { name: "shots30", tool: "canvas_script_storyboard", args: { shots: shots(30) } },
];
try {
    console.log({ count, layout, rounds, unit: "ms" });
    for (let i = 0; i <= rounds; i++) {
        const start = performance.now();
        const result = await call("canvas_query", { ids: ["0"] });
        const total = performance.now() - start;
        assert.equal(result.nodes[0].id, "0");
        if (i) samples.push({ preview: 0, apply: 0, total });
    }
    console.log({ name: "query", total: median("total") });
    for (const { name, tool, args } of cases) {
        samples.length = 0;
        for (let i = 0; i <= rounds; i++) {
            const commandId = name + "x" + i;
            const before = session.getSnapshot();
            const start = performance.now();
            const preview = await call(tool, { commandId, ...args });
            const previewMs = performance.now() - start;
            assert.equal(preview.status, "preview");
            assert.equal(session.getSnapshot().revision, before.revision);
            const applyStart = performance.now();
            const applied = await call("canvas_apply", { commandId });
            const applyMs = performance.now() - applyStart;
            assert.equal(applied.status, "applied");
            assert.deepEqual(applied.nodes, preview.nodes);
            const after = session.getSnapshot();
            assert.deepEqual(await call("canvas_apply", { commandId }), applied);
            assert.equal(session.getSnapshot().revision, after.revision);
            session.undo({ kind: "agent" });
            await session.flush();
            assert.deepEqual(session.getSnapshot().nodes, before.nodes);
            assert.deepEqual(session.getSnapshot().connections, before.connections);
            if (i) samples.push({ preview: previewMs, apply: applyMs, total: previewMs + applyMs });
        }
        console.log({ name, preview: median("preview"), apply: median("apply"), total: median("total") });
    }
    const original = session.getSnapshot();
    const link = { type: "connect_nodes", id: "linkA", fromNodeId: "1", toNodeId: "2" };
    await assert.rejects(call("canvas_preview", { commandId: "doubleEdge", ops: [link, { ...link, id: "linkB" }] }), /INVALID_CONNECTION/);
    const relink = await call("canvas_preview", { commandId: "relink", ops: [
        link, { type: "delete_connections", ids: ["linkA"] }, { ...link, id: "linkB" },
    ] });
    assert.deepEqual(relink.addedConnections.map(c => c.id), ["linkB"]);
    assert.equal(session.getSnapshot().revision, original.revision);
    const cmd = { commandId: "guard", ops: updates(2) };
    await call("canvas_preview", cmd);
    await assert.rejects(call("canvas_preview", { ...cmd, ops: updates(1) }), /COMMAND_ID_CONFLICT/);
    await assert.rejects(call("canvas_apply", { commandId: cmd.commandId, projectId: "other" }), /COMMAND_ID_CONFLICT/);
    await assert.rejects(call("canvas_apply", { commandId: "missing" }), /PREVIEW_NOT_FOUND/);
    const invalid = { type: "update_node", id: "missing", patch: { title: "c" } };
    await assert.rejects(call("canvas_preview", { commandId: "invalid", ops: [...cmd.ops, invalid] }), /NODE_NOT_FOUND/);
    await assert.rejects(call("canvas_preview", { commandId: "width", ops: [...cmd.ops, { ...invalid, patch: { width: -1 } }] }));
    assert.equal(session.getSnapshot().revision, original.revision);
    const group = { type: "group_nodes", id: "group", ids: ["0", "1"] };
    await call("canvas_preview", { commandId: "group", ops: [group, ...cmd.ops] });
    await call("canvas_apply", { commandId: "group" });
    const members = await call("canvas_group_get", { groupId: "group" });
    assert.deepEqual(members.nodes.find(node => node.id === "group").memberIds, ["0", "1"]);
    assert.deepEqual(members.nodes.filter(node => node.type === "text").map(node => node.metadata.prompt), ["新提示词0", "新提示词1"]);
    const reads = [
        { kind: "query", ids: ["0", "2"] },
        { kind: "nodes", ids: ["1", "missing"] },
        { kind: "edges", nodeId: "0" },
        { kind: "group", groupId: "group" },
    ];
    const batch = await call("canvas_read_batch", { reads });
    const tools = ["canvas_query", "canvas_node_get", "canvas_edge_list", "canvas_group_get"];
    for (const [i, { kind, ...filter }] of reads.entries()) {
        assert.deepEqual(batch.results[i], await call(tools[i], filter));
    }
    for (const read of [
        { kind: "query", reads }, { kind: "query", projectId: "other" },
        { kind: "canvas_apply", commandId: "group" }, { kind: "nodes", ids: [] },
        { kind: "edges", limit: 201 }, { kind: "group", groupId: "" },
    ]) await assert.rejects(call("canvas_read_batch", { reads: [read] }));
    await assert.rejects(call("canvas_read_batch", { reads, projectId: "other" }), /PROJECT_CONTEXT_REQUIRED/);
    await assert.rejects(call("canvas_read_batch", { reads, expectedViewVersion: "old" }), /STALE_VIEW/);
    const current = session.getSnapshot();
    await assert.rejects(call("canvas_apply", { commandId: cmd.commandId }), /STALE_VIEW/);
    assert.equal(session.getSnapshot().revision, current.revision);
    const move = (commandId: string) => ({
        commandId, ops: [{ type: "move_nodes", items: [{ id: "2", dx: 10 }] }],
    });
    const x = () => session.getSnapshot().nodes.find(node => node.id === "2")!.position.x;
    const drag = () => {
        const gesture = session.beginPreview();
        gesture.move(new Map([["2", { x: x(), y: 0 }]]), 100, 0);
        return gesture;
    };
    const initialX = x();
    const retry = move("retry");
    const approved = await call("canvas_preview", retry);
    const gesture = drag();
    await assert.rejects(call("canvas_preview", move("busy")), /CANVAS_BUSY/);
    await assert.rejects(call("canvas_apply", { commandId: retry.commandId }), /CANVAS_BUSY/);
    assert.deepEqual(await call("canvas_command_get", { commandId: retry.commandId }), approved);
    assert.equal(x(), initialX + 100);
    gesture.cancel();
    const applied = await call("canvas_apply", { commandId: retry.commandId });
    assert.equal(applied.nodes[0].position.x, initialX + 10);
    assert.equal(x(), initialX + 10);
    const persisted = await projects.getItem<{ nodes: typeof nodes }>(projectId);
    assert.equal(persisted!.nodes.find(node => node.id === "2")!.position.x, x());

    const stale = move("stale");
    await call("canvas_preview", stale);
    drag().commit({ kind: "ui" });
    await session.flush();
    await assert.rejects(call("canvas_apply", { commandId: stale.commandId }), /STALE_VIEW/);
    assert.equal(x(), initialX + 110);
    // 在回执写入完成与事务开始之间模拟用户按下鼠标。
    const checkBusy = async (name: string, input: { commandId: string }, expected = { status: "not_found" }) => {
        const before = session.getSnapshot();
        let gesture: ReturnType<typeof drag> | undefined;
        onPending = () => {
            onPending = undefined;
            gesture = drag();
        };
        try {
            await assert.rejects(call(name, input), /CANVAS_BUSY/);
            assert(gesture);
            assert.deepEqual(await call("canvas_command_get", { commandId: input.commandId }), expected);
        } finally {
            onPending = undefined;
            gesture?.cancel();
        }
        assert.equal(session.getSnapshot().revision, before.revision);
        assert.deepEqual(session.getSnapshot().nodes, before.nodes);
    };
    const interrupted = move("interrupted");
    const saved = await call("canvas_preview", interrupted);
    await checkBusy("canvas_apply", { commandId: interrupted.commandId }, saved);
    assert.equal((await call("canvas_apply", { commandId: interrupted.commandId })).status, "applied");
    const update = { commandId: "direct", id: "2", patch: { title: "updated" } };
    await checkBusy("canvas_node_update", update);
    assert.equal((await call("canvas_node_update", update)).status, "applied");
    const undo = { commandId: "undo", expectedViewVersion: (await call("canvas_query", {})).viewVersion };
    await checkBusy("canvas_undo", undo);
    assert.equal((await call("canvas_undo", undo)).status, "applied");
    const upload = { commandId: "upload", filename: "test.png" };
    await checkBusy("canvas_media_upload", upload);
    const create = { commandId: "create", title: "synthetic" };
    // 模拟本地路由切换，项目只写入内存集合。
    const unsubscribe = store.subscribe(state => useCanvasStore.setState(state));
    useCanvasStore.setState(store.getState());
    const countBefore = store.getState().projects.length;
    await checkBusy("canvas_project_create", create);
    assert.equal(store.getState().projects.length, countBefore);
    let opened: InstanceType<typeof CanvasSession> | undefined;
    Object.defineProperty(globalThis, "location", {
        configurable: true,
        value: {
            set hash(route: string) {
                const id = decodeURIComponent(route.slice("/canvas/".length));
                opened = new CanvasSession({ project: store.getState().openProject(id)!, store: store.getState() });
                useAgentStore.setState({ canvasContext: { session: opened, signal: opened.signal } });
            },
        },
    });
    try {
        const created = await call("canvas_project_create", create);
        assert.equal(created.status, "applied");
        assert.equal(created.projectId, opened!.projectId);
        assert.equal(store.getState().projects.length, countBefore + 1);
        assert.deepEqual(await call("canvas_project_create", create), created);
    } finally {
        unsubscribe();
        Reflect.deleteProperty(globalThis, "location");
        await opened?.close();
    }
    console.log("Guard checks passed");
} finally {
    useAgentStore.setState({ canvasContext: null });
    await session.close();
}
