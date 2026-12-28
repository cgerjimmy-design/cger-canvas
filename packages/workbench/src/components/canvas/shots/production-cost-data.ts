import type { VideoPrices } from "@infinite-canvas/shared/channels";
import { videoTotal } from "../../../lib/canvas/video-price";

export type CostShot = { id: string; label: string; episode: string; videoIds: string[]; adoptedId?: string };
export type Run = {
    shot: string;
    version: string;
    asset: string;
    account: string;
    model: string;
    seconds: number;
    resolution: string;
    ratio: string;
    reference: string;
};
export function bindingProof(run: Run, specs: readonly unknown[]) {
    return JSON.stringify([run, specs]);
}

export type Order = Run & {
    episode: string;
    order: string;
    evidence: string;
    failed: boolean;
    charge: number | null;
    refund: number | null;
    confirmed: boolean;
};
export type Ledger = { orders: Order[]; checked: string[]; budgets: [string, string][]; previous: [string, number][] };
export const emptyLedger = (): Ledger => ({ orders: [], checked: [], budgets: [], previous: [] });

// Settlement and budgets are stored as integer thousandths of a yuan.
export function money(value: unknown) {
    const str = String(value);
    if (!/^\d{1,8}(?:\.\d{1,3}0{0,3})?$/.test(str)) return null;
    const [whole, fraction = ""] = str.split(".");
    return Number(whole) * 1000 + Number(fraction.padEnd(3, "0").slice(0, 3));
}
export const yuan = (amount: number | null | undefined) => amount == null ? "未知" : "¥" + (amount / 1000).toFixed(3).replace(/(\.\d\d)0$/, "$1");

type Rate = {
    meter: string;
    unit: string;
    unit_quantity: number;
    amount: string;
    reference_video_amount?: string;
    reference_video_multiplier?: number;
    reference_video_step?: string;
};
type Spec = { condition: string; parameters: { resolution?: string }; prices: Rate[] };
type Price = Partial<VideoPrices> & { currency: string; call_disabled: boolean; groups: { status: string; specifications: Spec[] }[] };

export function quote(price: Price, resolution: string, seconds: number, video: boolean) {
    const group = price.groups?.[0];
    if (price.currency !== "CNY" || price.call_disabled !== false || price.groups?.length !== 1 ||
        group.status !== "ready" || !Number.isInteger(seconds) || seconds < 1) return null;
    const matches = group.specifications.filter(row => row.parameters &&
        (!row.parameters.resolution || row.parameters.resolution.toLowerCase() === resolution.toLowerCase()));
    const spec = matches[0];
    if (matches.length !== 1 || spec.condition !== "true" || spec.prices.length !== 1 ||
        Object.keys(spec.parameters).some(key => key !== "resolution")) return null;
    if (price.duration_units) {
        const selected = videoTotal(price, resolution, seconds, video);
        return selected && { amount: selected.amount, unit: selected.unit };
    }
    const rate = spec.prices[0];
    const perSecond = rate.meter === "seconds" && rate.unit === "second";
    if ((!perSecond && !(rate.meter === "videos" && rate.unit === "count")) || rate.unit_quantity !== 1) return null;
    const base = Number(rate.amount);
    if (!/^\d+(\.\d+)?$/.test(String(rate.amount)) || !Number.isFinite(base)) return null;
    let cost = base * (perSecond ? seconds : 1);
    let unit = "¥" + rate.amount + (perSecond ? "/秒" : "/条");
    if (video && rate.reference_video_amount !== undefined) {
        if (!perSecond || !/^\d+(\.\d+)?$/.test(String(rate.reference_video_amount))) return null;
        cost = Number(rate.reference_video_amount) * seconds;
        unit = "¥" + rate.reference_video_amount + "/秒（含参考视频）";
    } else if (video && (rate.reference_video_multiplier !== undefined || rate.reference_video_step !== undefined)) {
        const step = Number(rate.reference_video_step);
        const multiplier = Number(rate.reference_video_multiplier);
        if (!perSecond || !(step > 0 && multiplier > 0)) return null;
        cost = Math.round(Math.round(base / step) * seconds * multiplier) * step;
        unit += " × " + multiplier + "（含参考视频，整单取整）";
    }
    // Relay rounds the complete order up to one thousandth of a yuan.
    const decimal = video && rate.reference_video_amount !== undefined ? rate.reference_video_amount : rate.amount;
    const parts = String(decimal).split(".");
    if (parts.join("").length > 64) return null;
    const scale = BigInt("1" + "0".repeat(parts[1]?.length ?? 0));
    const value = BigInt(parts.join("")) * BigInt(perSecond ? seconds : 1) * BigInt(1000);
    const amount = video && rate.reference_video_multiplier !== undefined && rate.reference_video_amount === undefined
        ? Math.round(cost * 1000)
        : Number((value + scale - BigInt(1)) / scale);
    return Number.isSafeInteger(amount) && amount >= 0 && !(amount === 0 && cost > 0) ? { amount, unit } : null;
}

export function totals(orders: Order[], adopted: Map<string, string>, complete: boolean) {
    let net = 0, failed = 0, refunded = 0, unused = 0, pending = 0;
    const matched = new Set<string>();
    const assets = new Set<string>();
    const ids = new Set<string>();
    for (const row of orders) {
        if (ids.has(row.order)) {
            pending++;
            continue;
        }
        ids.add(row.order);
        if (!row.confirmed || row.charge == null || row.refund == null || row.refund > row.charge) {
            pending++;
            continue;
        }
        const amount = row.charge - row.refund;
        net += amount;
        refunded += row.refund;
        if (row.failed) failed += amount;
        else if (row.asset && adopted.get(row.shot) === row.asset) {
            if (assets.has(row.asset) || matched.has(row.shot)) pending++;
            assets.add(row.asset);
            matched.add(row.shot);
        } else unused += amount;
    }
    const ready = complete && !pending && matched.size === adopted.size && adopted.size > 0 && Number.isSafeInteger(net);
    return { net, failed, refunded, unused, pending, matched: matched.size, average: ready ? Math.round(net / adopted.size) : null };
}

// One write transaction handles both the project revision check and global order uniqueness.
export async function ledgerStore(project: string, change?: { before: Ledger; next: Ledger }) {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
        const open = indexedDB.open("cger-production-cost", 1);
        open.onupgradeneeded = () => {
            open.result.createObjectStore("projects");
            open.result.createObjectStore("orders");
        };
        open.onsuccess = () => resolve(open.result);
        open.onerror = () => reject(open.error);
    });
    try {
        return await new Promise<Ledger>((resolve, reject) => {
            const tx = db.transaction(["projects", "orders"], change ? "readwrite" : "readonly");
            const store = tx.objectStore("projects");
            const get = store.get(project);
            let value: Ledger;
            tx.oncomplete = () => resolve(value);
            tx.onabort = () => reject(tx.error);
            get.onsuccess = () => {
                value = get.result ?? emptyLedger();
                if (!change) return;
                if (JSON.stringify(value) !== JSON.stringify(change.before)) return tx.abort();
                const known = new Set(value.orders.map(row => row.order));
                for (const row of change.next.orders) {
                    if (!known.has(row.order)) tx.objectStore("orders").add(project, row.order);
                }
                store.put(change.next, project);
                value = change.next;
            };
        });
    } finally {
        db.close();
    }
}
