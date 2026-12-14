import { createContext, useContext, useMemo, type ReactNode } from "react";
import { useDrama } from "./drama-store";
import type { Book, Profile } from "./drama";

const Store = createContext<ReturnType<typeof useDrama> | null>(null);
export function useProjectBook() {
    const store = useContext(Store);
    if (!store) throw Error("未打开画布项目");
    return store;
}
export type Slot = "picture" | "sheet" | "voice" | "view";
export type Link = { group: "people" | "places"; profile: Profile; slot: Slot; view?: string; label: string };
const Index = createContext(new Map<string, Link[]>());
export const useLinks = (id: string) => useContext(Index).get(id);
function links(book?: Book) {
    const byNode = new Map<string, Link[]>();
    for (const group of ["people", "places"] as const) {
        for (const profile of book?.[group] ?? []) {
            const actor = group === "people";
            function add(node: string | undefined, slot: Slot, name: string, view?: string) {
                if (!node) return;
                const label = (profile.name || "未命名") + " · " + name;
                const list = byNode.get(node) ?? [];
                list.push({ group, profile, slot, label, view });
                byNode.set(node, list);
            }
            add(profile.picture, "picture", actor ? "主体" : "场景");
            if (actor) {
                add(profile.sheet, "sheet", "三视图");
                add(profile.voice, "voice", "音色");
            }
            for (const v of profile.views ?? []) add(v.picture, "view", v.name || (actor ? "造型" : "机位"), v.id);
        }
    }
    return byNode;
}
export function ProjectBook({ project, children }: { project: string; children: ReactNode }) {
    const store = useDrama(project);
    const index = useMemo(() => links(store.book), [store.book?.people, store.book?.places]);
    return (
        <Store.Provider value={store}>
            <Index.Provider value={index}>{children}</Index.Provider>
        </Store.Provider>
    );
}
export function BindingLabel({ id }: { id: string }) {
    const list = useLinks(id);
    if (!list?.length) return null;
    return (
        <div
            data-node-binding={id}
            className="pointer-events-none absolute bottom-full left-2 mb-1 max-w-[calc(100%-16px)] truncate text-xs font-medium"
        >
            {list.map((x) => x.label).join("  /  ")}
        </div>
    );
}
