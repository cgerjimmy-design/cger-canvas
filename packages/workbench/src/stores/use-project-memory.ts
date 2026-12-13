import { create } from "zustand";
import { z } from "zod";
import { nanoid } from "nanoid";
import { storage } from "@workbench/services/storage/runtime";
import { categories, makeIndex, sensitive, type Book, type Memory } from "@workbench/lib/agent/project-memory";

const fact = z.object({
    title: z.string().trim().min(1),
    text: z.string().trim().min(1),
    source: z.string(),
    category: z.enum(categories),
    at: z.number(),
    manual: z.boolean(),
});
const schema = z.object({
    revision: z.string(),
    auto: z.boolean(),
    excluded: z.array(z.string()).optional(),
    rows: z.array(fact.extend({ id: z.string(), past: z.array(fact) })),
});
const key = (id: string) => "cger:agent:project-memory:" + id;
const empty: Book = { revision: "", auto: true, rows: [] };
const initial = { book: empty, index: makeIndex([]), status: "loading" as "ready" | "loading" | "failed", saving: false };
export const useProjectMemory = create(() => ({ ...initial, project: "", query: "" }));
const get = useProjectMemory.getState;
const set = useProjectMemory.setState;
const notifications = typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("cger:memory-invalidated") : undefined;
let generation = 0;
let writing = Promise.resolve();
async function read(project: string): Promise<Book> {
    const raw = await storage.preferences.getItem<Book>(key(project));
    if (raw == null) return empty;
    const book = schema.parse(raw);
    if (book.rows.some((r) => sensitive(r.title + "\n" + r.text))) throw Error("记忆中有疑似凭据。");
    return book;
}

export async function loadMemory(project: string, refresh = false) {
    if (!project || (!refresh && get().project === project)) return;
    const token = ++generation;
    if (get().project !== project) set({ ...initial, project, query: "" });
    try {
        await writing;
        const book = await read(project);
        if (generation === token && get().project === project && (get().status !== "ready" || book.revision !== get().book.revision))
            set({ book, index: makeIndex(book.rows), status: "ready", saving: false });
    } catch {
        if (generation === token) set({ ...initial, status: "failed" });
    }
}

if (notifications)
    notifications.onmessage = (event) => {
        if (event.data === get().project) void loadMemory(event.data, true);
    };

export function saveMemory(project: string, base: Book, update: Partial<Pick<Book, "rows" | "auto" | "excluded">>) {
    if (get().saving || get().project !== project || get().book !== base || get().status !== "ready")
        return Promise.reject(Error("项目记忆已变化，请重新打开核对。"));
    set({ saving: true });
    const task = writing
        .then(async () => {
            let current: Book;
            try {
                current = await read(project);
            } catch {
                throw Error("无法核对原记忆，已保留原件。请重新读取。");
            }
            if (current.revision !== base.revision || get().project !== project) {
                void loadMemory(project, true);
                throw Error("记忆已在其他窗口更改，请核对后再保存。");
            }
            const book = { ...base, ...update, revision: nanoid() };
            try {
                await storage.preferences.setItem(key(project), book);
            } catch {
                throw Error("未能写入本机，请检查可用空间后重试。");
            }
            if (get().project === project) {
                ++generation;
                set({ book, index: makeIndex(book.rows), status: "ready" });
            }
            notifications?.postMessage(project);
        })
        .finally(() => {
            if (get().project === project) set({ saving: false });
        });
    writing = task.catch(() => {});
    return task;
}

export async function forgetProjectMemory(project: string) {
    if (get().project === project) {
        ++generation;
        set({ ...initial, project: "", query: "" });
    }
    await writing;
    await storage.preferences.removeItem(key(project));
    notifications?.postMessage(project);
}

// Recheck the exact versions previewed by the user, including after the async chat write.
export function checkedReferences(project: string, rows: Memory[]) {
    const state = get();
    if (!rows.length || state.project !== project || state.status !== "ready") return [];
    const current = new Set(state.book.rows);
    return rows.filter((r) => current.has(r));
}
