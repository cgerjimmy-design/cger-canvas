import { test } from "node:test";
import assert from "node:assert/strict";
import { compactCanvasState, createCanvasReadIndex, readCanvasNodes } from "@infinite-canvas/shared/canvas/tools/tools";
import type { CanvasSnapshot } from "@infinite-canvas/shared/canvas/tools/types";
import { readonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";
import { readerFor } from "../src/lib/agent/canvas-read-index";

function graph(): CanvasSnapshot {
    const nodes = Array.from({ length: 10000 }, (_, i) => ({
        id: "n" + i, title: "Node " + i, type: i % 50 === 0 ? "group" : i % 3 === 1 ? "text" : "image",
        metadata: { groupId: i > 0 ? "n" + (Math.floor((i - 1) / 50) * 50) : undefined, content: "line " + i },
        width: 20, height: 20, position: { x: i * 50, y: 1 },
    }));
    const connections = nodes.slice(1).map((n, i) => ({ id: "c" + i, fromNodeId: "n" + i, toNodeId: n.id }));
    return { nodes, connections, selectedNodeIds: ["n96", "n75"], projectId: "project", title: "read test", viewport: { x: 0, y: 0, k: 1 } };
}

test("万节点定向查询与全图过滤逐字段一致，包含逆序、重复、缺失、跨页、组成员和同时命中两端的边", () => {
    const state = graph();
    const index = createCanvasReadIndex(state);
    const ids = ["n51", "missing", "n50", "n49", "n51"];
    for (const filter of [
        { ids }, { ids, types: ["group"] }, { ids, keyword: "line" }, { ids: [] }, { ids, includeConnections: false },
        { selectedOnly: true }, { groupId: "n50" }, { groupId: "n50", ids }, { groupId: "n50", selectedOnly: true },
        { types: ["text"], offset: 199 }, { keyword: "Node 1", offset: 720 }, { offset: 9994 },
    ]) assert.deepEqual(compactCanvasState(state, filter, index), compactCanvasState(state, filter));
    const a = readCanvasNodes(state, ids, index);
    assert.deepEqual(a, readCanvasNodes(state, ids));
    a.nodes[1].memberIds?.splice(0);
    assert.deepEqual(readCanvasNodes(state, ids, index), readCanvasNodes(state, ids));
    const changed = { ...state, nodes: state.nodes.slice(0, 5), connections: state.connections.slice(0, 4) };
    assert.deepEqual(compactCanvasState(changed, { ids }, index), compactCanvasState(changed, { ids }));
});

test("只复用当前不可变图的索引，更新连线、切工程及撤销都不能串图", () => {
    const session = {};
    const original = graph();
    assert.equal(readerFor(session, original), undefined);
    const state = readonlySnapshot(original) as CanvasSnapshot;
    const first = readerFor(session, state);
    assert.ok(first);
    assert.equal(readerFor(session, { ...state, selectedNodeIds: [] }), first);
    assert.notEqual(readerFor({}, state), first);
    const changed = { ...state, connections: readonlySnapshot([]) as unknown as CanvasSnapshot["connections"] };
    assert.deepEqual(readerFor(session, changed)?.edges(new Set(["n1"])), []);
    assert.equal(readerFor(session, state)?.edges(new Set(["n1"])).length, 2);
});
