import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryCollection, createMemoryStorage } from "./helpers/storage";
import { initializeStorage } from "../src/services/storage/runtime";

initializeStorage(createMemoryStorage());
const { CanvasSession } = await import("../src/lib/canvas/canvas-session");
const { createCanvasView } = await import("../src/lib/canvas/canvas-view");
const { createCanvasStore } = await import("../src/stores/canvas/use-canvas-store");

test("聚焦中撤销、切换视口和外部取消分别处理，保留真正的错误", async (t) => {
    const store = createCanvasStore(createMemoryCollection(), createMemoryCollection());
    await store.getState().load();
    const id = store.getState().importProject({ nodes: [], connections: [] });
    const session = new CanvasSession({ project: store.getState().openProject(id)!, store: store.getState() });
    const callbacks = new Map<number, FrameRequestCallback>();
    let frame = 0;
    const previous = { document: globalThis.document, request: globalThis.requestAnimationFrame, cancel: globalThis.cancelAnimationFrame };
    const rect = { width: 1200, height: 800 };
    const element = { getBoundingClientRect: () => rect, querySelector: () => null } as unknown as HTMLElement;
    globalThis.document = element as unknown as Document;
    globalThis.requestAnimationFrame = (cb) => { callbacks.set(++frame, cb); return frame; };
    globalThis.cancelAnimationFrame = (id) => { callbacks.delete(id); };
    const view = createCanvasView(session, { current: element }, () => {}, () => {});
    t.after(async () => {
        view.dispose();
        globalThis.document = previous.document;
        globalThis.requestAnimationFrame = previous.request;
        globalThis.cancelAnimationFrame = previous.cancel;
        await session.close();
    });
    const step = (time: number) => {
        const scheduled = [...callbacks.values()];
        callbacks.clear();
        for (const cb of scheduled) cb(time);
    };
    const source = { kind: "ui" as const };
    const node = { id: "n1", type: "text", title: "n1", position: { x: 2100, y: 900 }, width: 240, height: 160, metadata: {} };
    session.transact([{ type: "add_node", node }], { source });
    const removed = view.focusNode(node.id);
    step(0);
    session.undo(source);
    await removed;
    assert.equal(callbacks.size, 0);
    await assert.rejects(view.focusNode(node.id), { code: "PLUGIN_NOT_FOUND" });

    session.redo(source);
    const interrupted = view.focusNode(node.id);
    step(100);
    step(200);
    const manual = { x: 50, y: -20, k: 1.5 };
    session.setViewport(manual, source);
    step(650);
    await interrupted;
    assert.deepEqual(session.getSnapshot().viewport, manual);
    assert.equal(callbacks.size, 0);

    const replaced = view.focusNode(node.id);
    step(700);
    const second = { ...node, id: "n2", position: { x: 90, y: 40 } };
    session.transact([{ type: "add_node", node: second }], { source });
    const finished = view.focusNode(second.id);
    await replaced;
    assert.equal(callbacks.size, 1);
    step(800);
    step(1300);
    await finished;
    assert.deepEqual(session.getSnapshot().viewport, { x: 390, y: 280, k: 1 });
    assert.deepEqual(session.getSnapshot().selection.nodeIds, [second.id]);
    assert.equal(callbacks.size, 0);

    const controller = new AbortController();
    const aborted = view.focusNode(node.id, controller.signal);
    const reason = new Error("caller cancelled");
    controller.abort(reason);
    await assert.rejects(aborted, (error) => error === reason);
    assert.equal(callbacks.size, 0);

    const error = new Error("viewport write failed");
    const setViewport = session.setViewport;
    session.setViewport = () => { throw error; };
    const failed = view.focusNode(node.id);
    step(1500);
    await assert.rejects(failed, (cause) => cause === error);
    session.setViewport = setViewport;
    assert.equal(callbacks.size, 0);
});
