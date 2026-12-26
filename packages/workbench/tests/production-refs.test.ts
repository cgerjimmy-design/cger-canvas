import assert from "node:assert/strict";
import { test } from "node:test";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import { nodeResources } from "@infinite-canvas/plugin-sdk/builtin";
import { createMemoryCollection, createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";
import { initializeNetwork } from "../src/services/network/runtime";

const adapter = createMemoryStorage();
initializeStorage(adapter);
initializeNetwork({ kind: "browser", url: url => url });
const { CanvasSession } = await import("../src/lib/canvas/canvas-session");
const { createCanvasStore } = await import("../src/stores/canvas/use-canvas-store");
const { setPluginCanvas } = await import("../src/lib/plugins/runtime");
const { builtinPlugin } = await import("../src/lib/plugins/registry");
const { inspectReferences, establishBaselines, branchReferenceVersion, isLocked, setLocked } = await import("../src/components/canvas/shots/production-refs");
const { assertNoPendingOrder, checkProduction, exclusiveGeneration } = await import("../src/components/canvas/shots/production-generation");
const { defaultConfig, encodeGroupModel } = await import("../src/stores/use-config-store");

for (const kind of ["image", "video", "text"] as const) builtinPlugin.extensions.contribute(nodeResources, {
    id: "builtin:" + kind + "-resource",
    value: { resolve(node) {
        if (node.type !== kind) return null;
        const m = node.metadata;
        if (kind === "text") return m?.content ? { kind, text: m.content } : null;
        return m?.storageKey || m?.content ? { kind, storageKey: m.storageKey, url: m.content } : null;
    } },
});

function node(id: string, type = "image", title = id, metadata: CanvasNodeData["metadata"] = {}): CanvasNodeData {
    return { id, type, title, metadata, width: 200, height: 180, position: { x: 0, y: 0 } };
}
const ui = { source: { kind: "ui" as const } };
const link = (fromNodeId: string, toNodeId: string) => ({ id: fromNodeId + "-" + toNodeId, fromNodeId, toNodeId });
const image = (key: string, content = key) => adapter.images.setItem(key, new Blob([content], { type: "image/png" }));
async function fixture(nodes: CanvasNodeData[], connections: ReturnType<typeof link>[] = [], store = createCanvasStore(createMemoryCollection(), createMemoryCollection())) {
    await store.getState().load();
    const id = store.getState().importProject({ nodes, connections });
    store.getState().updateProject(id, { nodes, connections });
    await store.getState().flush(id);
    const session = new CanvasSession({ project: store.getState().openProject(id)!, store: store.getState() });
    setPluginCanvas(session);
    return session;
}

test("12 镜换图仅影响实际依赖，锁镜只读，同名节点隔离，分支保留旧连线", async t => {
    await image("a");
    await image("b");
    await image("new");
    const nodes = [node("a", "image", "原图", { storageKey: "a" }), node("b", "image", "另一张", { storageKey: "b" }),
        node("new", "image", "新图", { storageKey: "new" })];
    const edges: ReturnType<typeof link>[] = [];
    for (let i = 0; i < 12; i++) {
        const title = "镜头 " + i + " · ";
        const id = "v" + i;
        nodes.push(node(id, "video", title + "视频", { composerContent: "@[node:" + (i < 4 ? "a" : "b") + "]" }));
        edges.push(link(i < 4 ? "a" : "b", id));
    }
    nodes.push(node("unrelated", "video", "镜头 0 · 视频"));
    const session = await fixture(nodes, edges);
    t.after(() => session.close());
    await establishBaselines(session, await inspectReferences(session));
    setLocked(session, "v0", true);
    assert.equal(isLocked(session.getSnapshot(), "unrelated"), false);
    await image("a", "changed");
    const rows = await inspectReferences(session);
    assert.deepEqual(rows.filter(r => r.state === "changed").map(r => r.id), ["v0", "v1", "v2", "v3"]);
    await assert.rejects(branchReferenceVersion(session, rows[0]), /锁定/);
    const id = await branchReferenceVersion(session, rows[1], { from: "a", to: "new" });
    const graph = session.getSnapshot();
    assert.equal(graph.nodes.find(n => n.id === id)?.metadata?.composerContent, "@[node:new]");
    assert.equal(graph.nodes.find(n => n.id === id)?.metadata?.versionOf, "v1");
    assert.equal(graph.connections.find(c => c.toNodeId === id)?.fromNodeId, "new");
    assert.equal(graph.connections.find(c => c.toNodeId === "v1")?.fromNodeId, "a");
    await assert.rejects(branchReferenceVersion(session, rows[2]), /变化/);
});

test("锁定关联文字和分镜图，沿实际连线提示下游，签名变化不影响本地内容，缺原件待核", async t => {
    await image("source");
    await image("board");
    const session = await fixture([
        node("input", "image", "参考", { storageKey: "source", content: "https://example.invalid/?sig=1" }),
        node("text", "text", "镜头 01 · 文字", { content: "开场" }),
        node("board", "image", "镜头 01 · 分镜图", { storageKey: "board" }),
        node("video", "video", "镜头 01 · 视频"),
    ], [link("input", "board"), link("text", "board"), link("board", "video")]);
    t.after(() => session.close());
    await establishBaselines(session, await inspectReferences(session));
    setLocked(session, "video", true);
    for (const id of ["text", "board", "video"]) assert.equal(isLocked(session.getSnapshot(), id), true);
    assert.equal(isLocked(session.getSnapshot(), "input"), false);
    session.transact([{ type: "update_node", id: "input", metadata: { content: "https://example.invalid/?sig=2" } }], ui);
    assert.equal((await inspectReferences(session))[0].state, "same");
    await image("source", "changed");
    const [board, video] = await inspectReferences(session);
    assert.equal(board.state, "changed");
    assert.deepEqual(video.upstream, [board.title]);
    await adapter.images.removeItem("source");
    assert.equal((await inspectReferences(session))[0].state, "unknown");
});

test("仅核实的同项目成功结果可复用，保留旧版本，改变参数、线路、素材顺序和原件失效均排除", async t => {
    await image("one");
    await image("two");
    await image("result");
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    const session = await fixture([node("target")], [], store);
    t.after(() => session.close());
    const config = { ...defaultConfig, count: "1", model: encodeGroupModel("group", "demo"),
        channels: [{ id: "line", name: "line", baseUrl: "https://example.invalid", groups: [
            { id: "group", name: "group", hasApiKey: true, apiKey: "synthetic-key-1", models: [{ name: "demo", capability: "image" as const, scriptId: "cger-image" }] },
        ] }] };
    const request = () => ({ node: session.getSnapshot().nodes[0], prompt: "测试", composer: "测试", config,
        images: ["one", "two"].map(id => ({ id, name: id, type: "image/png", storageKey: id })), signal: session.signal });
    const never = async () => { throw Error("不应提示相同结果"); };
    const first = await checkProduction(session, request(), never);
    assert.ok(first);
    session.transact([{ type: "update_node", id: "target", metadata: { ...first.metadata, status: "success", prompt: "测试", storageKey: "result" } }], ui);
    await first.record();
    assert.ok(session.getSnapshot().nodes[0].metadata?.productionResult);
    assert.doesNotMatch(JSON.stringify(session.getSnapshot()), /synthetic-key/);
    let count = 0;
    const cancel = async () => { count++; return "cancel" as const; };
    assert.equal(await checkProduction(session, request(), cancel), undefined);
    assert.equal(count, 1);
    assert.equal(await checkProduction(session, { ...request(), images: request().images.map(r => ({ ...r, url: "https://example.invalid/?sig=new" })) }, cancel), undefined);
    assert.equal(count, 2);
    assert.equal(session.getSnapshot().nodes.length, 1);
    assert.ok(await checkProduction(session, request(), async () => "generate"));
    assert.equal(await checkProduction(session, request(), async () => "reuse"), undefined);
    assert.equal(session.getSnapshot().nodes.length, 2);
    assert.equal(session.getSnapshot().nodes[1].metadata?.storageKey, "result");
    assert.ok(await checkProduction(session, { ...request(), prompt: "其他" }, never));
    assert.ok(await checkProduction(session, { ...request(), config: { ...config, size: "9:16" } }, never));
    assert.ok(await checkProduction(session, { ...request(), config: { ...config, channels: [{ ...config.channels[0], id: "other" }] } }, never));
    for (const apiKey of ["synthetic-key-2", ""]) {
        const channel = config.channels[0];
        const changed = { ...channel, groups: [{ ...channel.groups[0], apiKey }] };
        assert.ok(await checkProduction(session, { ...request(), config: { ...config, channels: [changed] } }, never));
    }
    assert.ok(await checkProduction(session, { ...request(), images: request().images.reverse() }, never));
    await image("one", "changed");
    assert.ok(await checkProduction(session, request(), never));
    await image("one");
    await assert.rejects(checkProduction(session, request(), async () => {
        await image("one", "changed during prompt");
        return "reuse";
    }), /原件已变化/);
    assert.equal(session.getSnapshot().nodes.length, 2);
    await image("one");
    await adapter.images.removeItem("two");
    assert.ok(await checkProduction(session, request(), never));
    await image("two");
    await store.getState().flush(session.projectId);
    const reopened = new CanvasSession({ project: store.getState().openProject(session.projectId)!, store: store.getState() });
    t.after(() => reopened.close());
    assert.equal(await checkProduction(reopened, { ...request(), node: reopened.getSnapshot().nodes[0], signal: reopened.signal }, cancel), undefined);
    const second = await fixture(session.getSnapshot().nodes);
    t.after(() => second.close());
    assert.ok(await checkProduction(second, { ...request(), node: second.getSnapshot().nodes[0], signal: second.signal }, never));
    await image("result", "changed");
    assert.ok(await checkProduction(session, request(), never));
    setLocked(session, "target", true);
    await assert.rejects(checkProduction(session, request(), never), /锁定/);
})

test("自建镜头锁定后，断线、覆盖、删节点和代理撤销均被阻断，原单回写和显式解锁有效", async t => {
    const session = await fixture([node("t", "text", "文字", { content: "原文" }), node("i"), node("v", "video", "定稿", {
        status: "error", cgerRecoveryId: "unconfirmed",
    })], [link("t", "i"), link("i", "v")]);
    t.after(() => session.close());
    setLocked(session, "v", true);
    for (const id of ["t", "i", "v"]) assert.ok(isLocked(session.getSnapshot(), id));
    const denied = /锁定/;
    assert.throws(() => session.undo({ kind: "agent" }), denied);
    assert.throws(() => session.transact([{ type: "update_node", id: "v", metadata: { productionLock: undefined } }], ui), denied);
    assert.throws(() => session.transact([{ type: "update_node", id: "t", metadata: { content: "覆盖" } }], ui), denied);
    assert.throws(() => session.transact([{ type: "update_node", id: "i", metadata: { storageKey: "new" } }], ui), denied);
    assert.throws(() => session.updateDocument(g => ({ ...g, nodes: g.nodes.filter(n => n.id !== "v"), connections: [link("t", "i")] }), ui), denied);
    assert.throws(() => session.updateDocument(g => ({ ...g, connections: [link("t", "i")] }), ui), denied);
    session.transact([{ type: "move_nodes", items: [{ id: "i", x: 15, y: 20 }] },
        { type: "update_node", id: "v", metadata: { productionEpisode: "第 1 集" } }], ui);
    session.updateDocument(g => ({ ...g, nodes: g.nodes.map(n => n.id === "v" ? {
        ...n, metadata: { ...n.metadata, status: "success", storageKey: "file", cgerRecoveryId: undefined },
    } : n) }), { history: false, source: { kind: "system", id: "generation" } });
    assert.ok(isLocked(session.getSnapshot(), "v"));
    setLocked(session, "v", false);
    assert.equal(isLocked(session.getSnapshot(), "t"), false);
    setLocked(session, "v", true);
    session.undo(ui.source);
    assert.equal(isLocked(session.getSnapshot(), "v"), false);
});

test("同一源节点异步预检互斥，取消与异常后释放，其他源节点正常执行", async t => {
    const session = await fixture([node("a"), node("b")]);
    t.after(() => session.close());
    let finish!: () => void;
    let calls = 0;
    const first = exclusiveGeneration(session, "a", () => new Promise<void>(resolve => { finish = resolve; calls++; }));
    await assert.rejects(exclusiveGeneration(session, "a", async () => { calls++; }), /请勿重复提交/);
    await exclusiveGeneration(session, "b", async () => { calls++; });
    assert.equal(calls, 2);
    finish();
    await first;
    await assert.rejects(exclusiveGeneration(session, "a", async () => { throw Error("取消"); }), /取消/);
    await exclusiveGeneration(session, "a", async () => { calls++; });
    assert.equal(calls, 3);
});

test("监听退出后保留各类原单绑定，未定终态拒绝新提交，首次生成与明确失败可重试", () => {
    for (const metadata of [
        { tasks: [{ taskId: "t", nodeId: "n", sourceId: "n", projectId: "p" }] },
        { webVideoSubmissionId: "old" }, { webVideoTask: { id: "old" } },
        { status: "loading" }, { status: "error", errorDetails: "未取得视频任务编号" },
        { status: "error", errorDetails: "订单待核" }, { status: "error", cgerRecoveryId: "old" },
    ]) assert.throws(() => assertNoPendingOrder(node("n", "video", "原单", metadata as CanvasNodeData["metadata"])), /尚未核清/);
    for (const metadata of [{}, { status: "success" }, { status: "error", errorDetails: "审核拒绝" }])
        assert.doesNotThrow(() => assertNoPendingOrder(node("n", "video", "原单", metadata as CanvasNodeData["metadata"])));
});

test("保留分集预算归属，移除原镜及再次另建版本后仍归原集", async t => {
    const { branch } = await import("../src/components/canvas/shots/graph");
    const { productionRows } = await import("../src/components/canvas/shots/production-data");
    const session = await fixture([node("v", "video", "原镜", { productionEpisode: "第 3 集" })]);
    t.after(() => session.close());
    const id = branch(session, "v");
    session.transact([{ type: "delete_node", ids: ["v"] }], ui);
    const next = branch(session, id);
    const graph = session.getSnapshot();
    const { shots } = productionRows(graph);
    assert.equal(shots.length, 1);
    assert.deepEqual(shots[0].videoIds, [id, next]);
    assert.equal(shots[0].episode, "第 3 集");
    for (const item of graph.nodes) assert.equal(item.metadata?.productionEpisode, "第 3 集");
});
