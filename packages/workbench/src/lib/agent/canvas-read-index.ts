import { createCanvasReadIndex } from "@infinite-canvas/shared/canvas/tools/tools";
import type { CanvasSnapshot } from "@infinite-canvas/shared/canvas/tools/types";
import { isReadonlySnapshot } from "@infinite-canvas/plugin-sdk/readonly-snapshot";

const readers = new WeakMap<object, ReturnType<typeof createCanvasReadIndex>>();

// Keep only the latest queried graph for a session, not its entire undo history.
export function readerFor(owner: object, state: CanvasSnapshot) {
    if (state.nodes.length < 512 || !isReadonlySnapshot(state.nodes) || !isReadonlySnapshot(state.connections)) return;
    let reader = readers.get(owner);
    if (!reader || reader.nodes !== state.nodes || reader.connections !== state.connections) {
        reader = createCanvasReadIndex(state);
        readers.set(owner, reader);
    }
    return reader;
}
