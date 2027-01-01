import { z } from "zod";
import { cgerBase } from "@workbench/lib/model-utils";
import type { BudgetSpec } from "./production-cost-reservation";

const units = z.number().int().safe().nonnegative();
const id = z.string().min(1).max(256);
const spec = z.object({
    model: id, billing: id.optional(), seconds: units.positive(), resolution: id, ratio: id.optional(),
    images: units.optional(), videos: units.optional(), audios: units.optional(),
    start_image: z.boolean().optional(), end_image: z.boolean().optional(),
    audio: z.boolean().optional(), generate_audio: z.boolean().optional(),
}).strict();
const line = z.object({ index: units, spec, units: units.positive() });
const summary = z.object({
    total_units: units.positive(), available_units: units, expires: units.positive(), server_time: units.positive(),
});
const quoted = summary.extend({ quote: z.string().min(1), items: line.array().min(1).max(50) });
const batch = summary.omit({ available_units: true, server_time: true }).extend({
    id, request_id: id, remaining_units: units, state: z.enum(["active", "released", "expired", "consumed"]),
    items: line.extend({ token: z.string().min(1).max(4096), job: id.nullable() }).array().min(1).max(50),
});
const receipt = batch.extend({ server_time: units, available_units: units });
const listing = z.object({ available_units: units, server_time: units, budgets: batch.array() });

export type Batch = z.infer<typeof receipt> & { expiresAt: number };
export type Quote = z.infer<typeof quoted> & { expiresAt: number };

export function sameSpec(a: BudgetSpec, b: BudgetSpec) {
    const ordered = (value: BudgetSpec) => JSON.stringify(Object.entries(value).sort(([x], [y]) => x.localeCompare(y)));
    return ordered(a) === ordered(b);
}

function validate<T extends z.infer<typeof summary> & { items: z.infer<typeof line>[] }>(data: T, started: number) {
    if (data.items.some((row, i) => row.index !== i) ||
        data.items.reduce((sum, row) => sum + row.units, 0) !== data.total_units) throw Error();
    const expiresAt = started + (data.expires - data.server_time) * 1000;
    if (!Number.isSafeInteger(expiresAt)) throw Error();
    return { ...data, expiresAt };
}

function verifyBatch(data: z.infer<typeof receipt>, started: number) {
    const remaining = data.items.reduce((sum, row) => sum + (row.job ? 0 : row.units), 0);
    if (new Set(data.items.map(row => row.token)).size !== data.items.length ||
        (data.state === "active" ? remaining !== data.remaining_units || !remaining : data.remaining_units !== 0)) throw Error();
    return validate(data, started);
}

export class BudgetError extends Error {
    constructor(readonly status: number) {
        super(({ 400: "规格或请求不符合中转站要求", 401: "密钥失效", 403: "没有预留权限",
            404: "中转站未提供预留服务，可继续使用本机预算", 405: "中转站未提供预留服务，可继续使用本机预算",
            402: "可用余额不足", 409: "报价已失效或预留冲突，请查原批次", 429: "查询频繁，请稍后查原批次",
        } as Record<number, string>)[status] || "中转站响应异常");
    }
}

async function request(key: string, body: unknown, signal: AbortSignal) {
    if (!key.trim()) throw Error();
    const response = await fetch(cgerBase + "/video-budgets", {
        method: "POST", headers: { Authorization: "Bearer " + key.trim(), "Content-Type": "application/json" },
        credentials: "omit", redirect: "error", cache: "no-store", body: JSON.stringify(body),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) throw new BudgetError(response.status);
    const data = await response.json();
    if (data?.error || data?.success === false) throw Error();
    return data;
}

export async function serverQuote(key: string, items: BudgetSpec[], signal: AbortSignal): Promise<Quote> {
    const started = Date.now();
    const data = validate(quoted.parse(await request(key, { action: "quote", items }, signal)), started);
    if (data.items.length !== items.length || data.items.some((row, i) => !sameSpec(row.spec, items[i])) ||
        data.expiresAt <= Date.now() || data.expiresAt > started + 120000) throw Error();
    return data;
}

export async function reserveBatch(key: string, quote: Quote, request_id: string, signal: AbortSignal) {
    const started = Date.now();
    if (started >= quote.expiresAt) throw Error();
    const items = quote.items.map(row => row.spec);
    const result = verifyBatch(receipt.parse(await request(key, { action: "reserve", items, quote: quote.quote, request_id }, signal)), started);
    if (result.request_id !== request_id || result.total_units !== quote.total_units || result.items.length !== items.length ||
        result.items.some((row, i) => row.units !== quote.items[i].units || !sameSpec(row.spec, items[i]))) throw Error();
    return result;
}

export async function listBatches(key: string, signal: AbortSignal, request_id?: string) {
    const started = Date.now();
    const data = listing.parse(await request(key, { action: "list", request_id }, signal));
    const budgets = data.budgets.map(row => verifyBatch({ ...row, server_time: data.server_time, available_units: data.available_units }, started));
    if (new Set(budgets.map(row => row.id)).size !== budgets.length ||
        (request_id && budgets.some(row => row.request_id !== request_id))) throw Error();
    return { budgets, available: data.available_units, serverTime: data.server_time };
}

export async function releaseBatch(key: string, id: string, signal: AbortSignal) {
    const started = Date.now();
    const result = verifyBatch(receipt.parse(await request(key, { action: "release", id }, signal)), started);
    if (result.id !== id || result.state === "active") throw Error();
    return result;
}
