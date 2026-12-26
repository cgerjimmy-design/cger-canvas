export type ReadonlySnapshot<T> = T extends object ? { readonly [K in keyof T]: ReadonlySnapshot<T[K]> } : T;

const snapshots = new WeakMap<object, object>();
// Drag previews create fresh immutable objects directly. Their only mapping
// would be to themselves, so keep them out of the source-to-copy cache.
const positioned = new WeakSet<object>();

/** 仅识别由本工具构造并递归冻结的快照，不把普通浅冻结对象视为安全快照。 */
export function isReadonlySnapshot(value: object) {
    return positioned.has(value) || snapshots.get(value) === value;
}

/**
 * 画布数据按不可变更新维护；复用未变化分支，隔离插件持有的读取引用。
 */
export function readonlySnapshot<T>(value: T): ReadonlySnapshot<T> {
    if (value === null || typeof value !== "object") return value as ReadonlySnapshot<T>;
    if (positioned.has(value)) return value as ReadonlySnapshot<T>;
    const cached = snapshots.get(value);
    if (cached) return cached as ReadonlySnapshot<T>;
    const snapshot = Object.freeze(Array.isArray(value)
        ? value.map((item) => readonlySnapshot(item))
        : Object.fromEntries(Object.entries(value).map(([key, item]) => [key, readonlySnapshot(item)])));
    snapshots.set(value, snapshot);
    snapshots.set(snapshot, snapshot);
    return snapshot as ReadonlySnapshot<T>;
}

/** Only position changes during a drag. All other branches come from our own frozen snapshot. */
export function positionedSnapshot<T extends { position: { x: number; y: number } }>(node: T, x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error("INVALID_POSITION");
    if (!isReadonlySnapshot(node)) return readonlySnapshot({ ...node, position: { x, y } }) as T;
    if (node.position.x === x && node.position.y === y) return node;
    const position = Object.freeze({ x, y });
    const moved = Object.freeze({ ...node, position });
    positioned.add(position);
    positioned.add(moved);
    return moved as T;
}

/** A drag has a fixed, already verified source. Reading the viewport or
 * selection should not force every translated node to be allocated. */
export function translatedSnapshot<T extends { nodes: { id?: string; position: { x: number; y: number } }[] }>(
    base: T, dx: number, dy: number, moves?: (id: string) => boolean,
): T {
    const source = readonlySnapshot(base) as T;
    let nodes: T["nodes"] | undefined;
    const snapshot = Object.freeze({
        ...source,
        get nodes() {
            if (!nodes) {
                nodes = readonlySnapshot(source.nodes.map(node =>
                    moves && (node.id === undefined || !moves(node.id))
                        ? node
                        : positionedSnapshot(node, node.position.x + dx, node.position.y + dy))) as T["nodes"];
            }
            return nodes;
        },
    });
    positioned.add(snapshot);
    return snapshot;
}
