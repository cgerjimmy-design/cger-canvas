import assert from "node:assert/strict";
import { test } from "node:test";
import { isReadonlySnapshot, positionedSnapshot, readonlySnapshot, translatedSnapshot } from "../src/readonly-snapshot";

test("drag snapshots preserve earlier positions and share only verified immutable branches", () => {
    const initial = { position: { x: 1, y: 2 }, metadata: { tags: ["a"] } };
    const first = positionedSnapshot(Object.freeze(initial), 3.25, -4.5);
    const next = positionedSnapshot(first, 7, 8);
    initial.metadata.tags.push("b");
    assert.deepEqual(first.position, { x: 3.25, y: -4.5 });
    assert.deepEqual(next.position, { x: 7, y: 8 });
    assert.deepEqual(next.metadata.tags, ["a"]);
    assert.equal(next.metadata, first.metadata);
    assert.equal(positionedSnapshot(next, 7, 8), next);
    for (const value of [first, first.position, next, next.position, next.metadata.tags]) {
        assert.ok(Object.isFrozen(value));
        assert.ok(isReadonlySnapshot(value));
        assert.equal(readonlySnapshot(value), value);
    }
    assert.equal(isReadonlySnapshot(initial), false);
    assert.throws(() => positionedSnapshot(next, NaN, 0), /INVALID_POSITION/);
});


test("translated frames remain immutable and preserve extra node fields", () => {
    const base = readonlySnapshot({
        nodes: [{ position: { x: 7, y: 12 }, extra: { value: 24 } }],
        revision: 5,
    });
    const frame = translatedSnapshot(base, 0.25, -1.5);
    assert.equal(frame.revision, 5);
    assert.equal(readonlySnapshot(frame), frame);
    assert.equal(frame.nodes, frame.nodes);
    assert.deepEqual(frame.nodes[0].position, { x: 7.25, y: 10.5 });
    assert.equal(frame.nodes[0].extra, base.nodes[0].extra);
    assert.ok(Object.isFrozen(frame.nodes) && Object.isFrozen(frame.nodes[0]));
    assert.deepEqual(base.nodes[0].position, { x: 7, y: 12 });
});

test("scale-only observers do not expand a partial selection, reading positions does so once", () => {
    const nodes = [
        { id: "a", position: { x: 3, y: 10 }, metadata: { job: "old" } },
        { id: "b", position: { x: 4, y: 20 }, metadata: { job: "new" } },
    ];
    const source = readonlySnapshot({ nodes, scale: 1 }) as { nodes: typeof nodes; scale: number };
    let visits = 0;
    const view = translatedSnapshot(source, 0.125, -2, id => { visits++; return id === "b"; });
    assert.equal(view.scale, 1);
    assert.equal(visits, 0);
    assert.equal(view.nodes[0], source.nodes[0]);
    assert.equal(view.nodes[1].metadata, source.nodes[1].metadata);
    assert.deepEqual(view.nodes[1].position, { x: 4.125, y: 18 });
    assert.ok(Object.isFrozen(view.nodes[1].position));
    assert.equal(view.nodes, view.nodes);
    assert.equal(visits, 2);
});
