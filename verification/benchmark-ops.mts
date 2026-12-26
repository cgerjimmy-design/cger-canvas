// 在仓库根目录运行。参数为节点数、计时轮数、可选的原版签名。
// packages/workbench/node_modules/.bin/tsx --tsconfig packages/workbench/tsconfig.json verification/benchmark-ops.mts 10000 3
// 每项预热一次，计时仅包含真实 applyOps。回归使用内存项目与 CanvasSession，不访问外部服务。
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { applyOps, type CanvasDocumentOp } from "../packages/shared/src/canvas/ops/apply.ts";
import type { CanvasGraph, CanvasNodeData } from "../packages/shared/src/canvas/schema/canvas.ts";
import { initializeStorage } from "../packages/workbench/src/services/storage/runtime.ts";
import { createMemoryCollection, createMemoryStorage } from "../packages/workbench/tests/helpers/storage.ts";

const [size = "1000", iterations = "3", baselineSignature] = process.argv.slice(2);
const count = Number(size);
const rounds = Number(iterations);
assert(Number.isSafeInteger(count) && count >= 4);
assert(Number.isSafeInteger(rounds) && rounds > 0);

const node = (i: number): CanvasNodeData => ({
    id: "n" + i, type: "text", title: "a", position: { x: i * 160, y: 10 },
    width: 100, height: 80, metadata: { prompt: "abc" },
});
const nodes = Array.from({ length: count }, (_, i) => node(i));
const connections = nodes.slice(1).map((target, i) => ({ id: "e" + i, fromNodeId: nodes[i].id, toNodeId: target.id }));
const graph = { nodes, connections, revision: 43 };
const empty: CanvasGraph = { nodes: [], connections: [] };
const add = nodes.map(node => ({ type: "add_node", node } as const));
const connect = connections.map(connection => ({ type: "connect_nodes", connection } as const));
const update = nodes.map(node => ({ type: "update_node", id: node.id, patch: { title: "b" } } as const));
const removed = Math.floor(count / 2);
const cases: Record<string, [CanvasGraph, CanvasDocumentOp[]]> = {
    build: [empty, [...add, ...connect]],
    update: [graph, update],
    delete: [graph, [{ type: "delete_node", ids: nodes.slice(0, removed).map(node => node.id) }]],
    duplicate: [graph, connect],
    move: [graph, [{ type: "move_nodes", items: nodes.map(node => ({ id: node.id, dx: 1 })) }]],
};
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const original = digest(graph);
const results: Record<string, { medianMs: number; signature: string }> = {};
Object.freeze(nodes);
Object.freeze(connections);
for (const [name, [input, ops]] of Object.entries(cases)) {
    const times: number[] = [];
    let signature = "";
    for (let i = 0; i <= rounds; i++) {
        const started = performance.now();
        const output = applyOps(input, ops);
        const elapsed = performance.now() - started;
        if (i) times.push(elapsed);
        const current = digest(output);
        if (i) assert.equal(current, signature);
        signature = current;
        if (name === "build") {
            assert.deepEqual(output, { nodes, connections });
            assert.notEqual(output.nodes[0], nodes[0]);
            assert.notEqual(output.nodes[0].metadata, nodes[0].metadata);
            assert.notEqual(output.connections[0], connections[0]);
        }
        if (name === "update") {
            assert.equal(output.connections, connections);
            assert(output.nodes.every((item, j) => item.title === "b" && item.metadata === nodes[j].metadata));
        }
        if (name === "delete") {
            assert.deepEqual(output.nodes, nodes.slice(removed));
            assert.deepEqual(output.connections, connections.slice(removed));
            assert.equal(output.nodes[0], nodes[removed]);
        }
        if (name === "duplicate") assert.equal(output, graph);
        if (name === "move") {
            assert(output.nodes.every((item, j) => item.position.x === nodes[j].position.x + 1 && item.metadata === nodes[j].metadata));
            assert.equal(output.connections, connections);
        }
    }
    times.sort((a, b) => a - b);
    const median = (times[Math.floor((rounds - 1) / 2)] + times[Math.floor(rounds / 2)]) / 2;
    results[name] = { medianMs: Number(median.toFixed(2)), signature };
}
assert.equal(digest(graph), original);

const small = { nodes: nodes.slice(0, 4), connections: connections.slice(0, 3) };
const group: CanvasDocumentOp = { type: "group_nodes", ids: ["n0", "n1"], id: "g", title: "group" };
const grouped = applyOps(small, [group]);
const groupBefore = digest(grouped);
const single = applyOps(small, [update[0]]);
assert.equal(single.nodes[1], small.nodes[1]);
assert.equal(single.nodes[0].position, small.nodes[0].position);
assert.equal(single.nodes[0].metadata, small.nodes[0].metadata);
assert.equal(single.connections, small.connections);
const changed = applyOps(small, [
    { type: "replace_graph", graph: small },
    { type: "update_node", id: "n0", metadata: { prompt: "changed" } },
    { type: "connect_nodes", connection: { id: "new", fromNodeId: "n0", toNodeId: "n3" } },
]);
assert.equal(changed.nodes[1], small.nodes[1]);
assert.equal(changed.connections[0], small.connections[0]);
assert.equal(small.connections.length, 3);
assert.equal(small.nodes[0].metadata?.prompt, "abc");
assert.equal(changed.nodes[0].metadata?.composerContent, "changed");
assert.throws(() => applyOps(grouped, [
    { type: "update_node", id: "n1", patch: { title: "changed" } },
    { type: "update_node", id: "g", patch: { type: "text" } },
]), /GROUP_MEMBER_INVALID/);
assert.throws(() => applyOps(small, [
    { type: "update_node", id: "n1", metadata: { groupId: "missing" } },
]), /GROUP_MEMBER_INVALID/);
assert.throws(() => applyOps(grouped, [
    { type: "connect_nodes", connection: { id: "invalid", fromNodeId: "n1", toNodeId: "g" } },
]), /GROUP_CONNECTION_TARGET/);
assert.equal(digest(grouped), groupBefore);
const mixed: CanvasDocumentOp[] = [
    { type: "add_node", node: node(count) },
    { type: "update_node", id: "n0", metadata: { prompt: "new" } },
    { type: "connect_nodes", connection: { id: "extra", fromNodeId: "n0", toNodeId: "n" + count } },
    group,
    { type: "update_node", id: "g", patch: { position: { x: 100, y: 100 } } },
    { type: "ungroup_nodes", ids: ["g"] },
    { type: "delete_connections", ids: ["extra"] },
    { type: "connect_nodes", connection: { id: "extra", fromNodeId: "n1", toNodeId: "n" + count } },
    { type: "delete_node", ids: ["n2"] },
    { type: "add_node", node: node(2) },
];
const batch = applyOps(small, mixed);
const stepwise = mixed.reduce((state, op) => applyOps(state, [op]), small);
assert.deepEqual(batch, stepwise);
assert.equal(batch.nodes.find(n => n.id === "n0")?.metadata?.composerContent, "new");
assert.equal(batch.nodes.find(n => n.id === "n3"), small.nodes[3]);
assert.throws(() => applyOps(small, [...mixed, add[0]]), /NODE_ID_EXISTS/);
assert.throws(() => applyOps(small, [...mixed, { type: "connect_nodes", connection: { ...connections[0], toNodeId: "n3" } }]), /CONNECTION_ID_EXISTS/);
assert.equal(digest(graph), original);
assert.equal(applyOps(small, [{ type: "replace_graph", graph: small }]), small);

initializeStorage(createMemoryStorage());
const { CanvasSession } = await import("../packages/workbench/src/lib/canvas/canvas-session.ts");
const { createCanvasStore } = await import("../packages/workbench/src/stores/canvas/use-canvas-store.ts");
const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
await store.getState().load();
const id = store.getState().importProject(small);
await store.getState().flush(id);
const session = new CanvasSession({ project: store.getState().openProject(id)!, store: store.getState() });
const source = { kind: "agent" } as const;
try {
    const before = session.getSnapshot();
    const after = session.transact(mixed, { source });
    assert.deepEqual(after.nodes, batch.nodes);
    assert.deepEqual(after.connections, batch.connections);
    assert.throws(() => session.transact([add[0]], { source }), /NODE_ID_EXISTS/);
    assert.equal(session.getSnapshot(), after);
    const undone = session.undo(source);
    assert.deepEqual(undone.nodes, before.nodes);
    assert.deepEqual(undone.connections, before.connections);
    assert(undone.canRedo);
    const redone = session.redo(source);
    assert.deepEqual(redone.nodes, after.nodes);
    assert.deepEqual(redone.connections, after.connections);
    assert(redone.canUndo);
    await session.flush();
} finally {
    await session.close();
}
const signature = digest([Object.values(results).map(result => result.signature), batch]);
if (baselineSignature) assert.equal(signature, baselineSignature);
console.log(JSON.stringify({ count, rounds, results, signature, regression: "passed" }, null, 2));
