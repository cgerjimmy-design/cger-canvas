import { StorageError } from "@infinite-canvas/shared/storage-data";
import { canvasDocumentSchema, isSimpleSnapshotNode, isSimpleSnapshotConnection, type CanvasDocument } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { StorageCollection } from "@infinite-canvas/shared/storage";

// Only the store's private, freshly serialized object is passed to this
// function. Other callers can mutate their inputs as soon as setItem returns.
const writing = new WeakSet<object>();

export function writeProjectSnapshot(projects: StorageCollection, key: string, snapshot: CanvasDocument) {
    writing.add(snapshot);
    try {
        return projects.setItem(key, snapshot);
    } finally {
        writing.delete(snapshot);
    }
}

export function isProjectSnapshot(value: unknown): value is CanvasDocument {
    return typeof value === "object" && value !== null && writing.has(value);
}

export function yieldStorageTask() {
    return new Promise<void>(resolve => {
        const channel = new MessageChannel();
        channel.port1.onmessage = () => {
            channel.port1.close();
            channel.port2.close();
            resolve();
        };
        channel.port2.postMessage(null);
    });
}

// Large saves still validate every node, edge, project field and plugin domain.
// Yield only between independent array chunks and publish a single atomic write.
export async function validateLargeSnapshot(id: string, snapshot: CanvasDocument) {
    const valid = canvasDocumentSchema.safeParse({ ...snapshot, nodes: [], connections: [] });
    if (!valid.success || valid.data.id !== id || !Array.isArray(snapshot.nodes) || !Array.isArray(snapshot.connections))
        throw new StorageError("STORAGE_INVALID");
    let start = performance.now();
    for (const field of ["nodes", "connections"] as const) {
        const array = snapshot[field];
        const schema = canvasDocumentSchema.shape[field];
        for (let i = 0; i < array.length; i += 128) {
            const chunk = array.slice(i, i + 128);
            const simple = field === "nodes"
                ? (chunk as CanvasDocument["nodes"]).every(isSimpleSnapshotNode)
                : (chunk as CanvasDocument["connections"]).every(isSimpleSnapshotConnection);
            if (!simple && !schema.safeParse(chunk).success) throw new StorageError("STORAGE_INVALID");
            if (performance.now() - start >= 3 && typeof document !== "undefined" && !document.hidden) {
                await yieldStorageTask();
                start = performance.now();
            }
        }
    }
}
