import { cgerBase } from "../../../lib/model-utils";
import { money } from "./production-cost-data";

const reasons = new Map([
    ["unavailable", "原单不可见或未获授权"],
    ["pending", "订单未决"],
    ["refund_pending", "退款待核"],
    ["unverified", "流水未核"],
]);
export function parseSettlementIds(text: string) {
    const ids = text.trim().split(/[\s,，]+/);
    if (ids.length > 50 || ids.some(id => !/^job_[a-f0-9]{32}$/.test(id)) || ids.length !== new Set(ids).size) return null;
    return ids;
}

export function parseSettlements(data: unknown, ids: string[]) {
    const invalid = () => { throw Error("结算回执不完整或顺序不符，请用 CSV 核对。"); };
    const response = data as { object: string; currency: string; data: Record<string, unknown>[] };
    if (response?.object !== "list" || response.currency !== "CNY" || !Array.isArray(response.data) ||
        response.data.length !== ids.length) return invalid();
    return response.data.map((row, i) => {
        if (row?.id !== ids[i] || typeof row.status !== "string") return invalid();
        const failed = row.status === "refunded";
        const done = failed || row.status === "settled";
        const model = typeof row.model === "string" && /^[\w.-]{1,160}$/.test(row.model) ? row.model : "";
        const resolution = typeof row.resolution === "string" && /^(\d{3,4}p|[1248]k)$/i.test(row.resolution) ? row.resolution : "";
        const seconds = typeof row.seconds === "number" && Number.isSafeInteger(row.seconds) && row.seconds > 0 ? row.seconds : 0;
        const charge = money(row.charged);
        const refund = money(row.refunded);
        const spent = money(row.spent);
        let reason = reasons.get(row.status) ?? "";
        if (!done && !reason) return invalid();
        if (done && (charge === null || refund === null || spent === null ||
            (failed ? refund !== charge || spent !== 0 : refund !== 0 || spent !== charge))) return invalid();
        if (done && (!model || !resolution || !seconds)) reason = "规格缺失，请核对原单";
        return { id: ids[i], model, resolution, seconds, failed, reason, charge: done ? charge : null, refund: done ? refund : null };
    });
}

export async function readSettlements(key: string, ids: string[], signal: AbortSignal) {
    const response = await fetch(cgerBase + "/video-settlements", {
        method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        body: JSON.stringify({ ids }), credentials: "omit", cache: "no-store", redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (response.status === 401) throw Error("密钥无效、过期或已停用。");
    if (response.status === 403) throw Error("密钥没有结算读取权限，或当前网络不在授权范围内。");
    if (response.status === 404) throw Error("当前中转站未提供批量核单接口，请导入对账单 CSV。");
    if (response.status === 429) throw Error("查询过于频繁，请稍后核对。");
    if (!response.ok) throw Error("中转站暂时无法核单，请导入对账单 CSV。");
    return parseSettlements(await response.json(), ids);
}
