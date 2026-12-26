import assert from "node:assert/strict";
import { money, quote, totals, type Order } from "../packages/workbench/src/components/canvas/shots/production-cost-data.ts";

assert.equal(money("12.000000"), 12000);
assert.equal(money("0.001"), 1);
for (const value of ["", "-1", "1.0001", "1e2", "NaN", undefined, null]) assert.equal(money(value), null);
const rate = { meter: "seconds", unit: "second", unit_quantity: 1, amount: "0.12" };
const spec = { condition: "true", parameters: { resolution: "720p" }, prices: [rate] };
const price = { currency: "CNY", call_disabled: false, groups: [{ status: "ready", specifications: [spec] }] };
assert.equal(quote(price, "720P", 5, false)?.amount, 600);
assert.equal(quote(price, "480p", 5, false), null);
assert.equal(quote({ ...price, call_disabled: true }, "720p", 5, false), null);
assert.equal(quote({ ...price, currency: "USD" }, "720p", 5, false), null);
assert.equal(quote({ ...price, groups: [{ status: "ready", specifications: [spec, spec] }] }, "720p", 5, false), null);
function withRate(overrides: Record<string, unknown>) {
    return { ...price, groups: [{ status: "ready", specifications: [{ ...spec, prices: [{ ...rate, ...overrides }] }] }] };
}
assert.equal(quote(withRate({ reference_video_amount: "0.24" }), "720p", 5, true)?.amount, 1200);
assert.equal(quote(withRate({ reference_video_multiplier: 1.2, reference_video_step: "0.012" }), "720p", 5, true)?.amount, 720);
assert.equal(quote(withRate({ meter: "videos", unit: "count" }), "720p", 5, false)?.amount, 120);
assert.equal(quote(withRate({ amount: "0.00201" }), "720p", 5, false)?.amount, 11);
assert.equal(quote(withRate({ amount: "0.002" }), "720p", 5, false)?.amount, 10);
assert.equal(quote(withRate({ unit_quantity: 2 }), "720p", 5, false), null);
assert.equal(quote(withRate({ reference_video_multiplier: 2 }), "720p", 5, true), null);
const order: Order = { shot: "1", version: "v1", asset: "a", account: "p", model: "m", seconds: 5, resolution: "720p",
    ratio: "16:9", reference: "图", episode: "1", order: "001", evidence: "账单", failed: false, charge: 10000, refund: 0, confirmed: true };
const adopted = new Map([["1", "a"]]);
const retry = { ...order, order: "002", asset: "b", charge: 2000 };
const failed = { ...order, order: "003", failed: true, charge: 5000, refund: 5000 };
const orders = [order, retry, failed];
assert.deepEqual(totals(orders, adopted, true), { net: 12000, failed: 0, refunded: 5000, unused: 2000, pending: 0, matched: 1, average: 12000 });
assert.equal(totals(orders, adopted, false).average, null);
assert.equal(totals(orders, new Map(), true).average, null);
assert.equal(totals(orders, new Map([["1", "c"]]), true).average, null);
assert.equal(totals([...orders, order], adopted, true).net, 12000);
assert.equal(totals([...orders, order], adopted, true).average, null);
assert.equal(totals([order, { ...failed, refund: null }], adopted, true).average, null);
assert.equal(totals([order, { ...failed, confirmed: false }], adopted, true).average, null);
assert.equal(totals([order, { ...retry, asset: "a" }], adopted, true).average, null);
console.log("production cost checks passed");
import { readBill } from "../packages/workbench/src/components/canvas/shots/production-bill.ts";
const id = "job_" + "a".repeat(32);
const other = "job_" + "b".repeat(32);
const bill = [
    "\uFEFFcger 客户对账单",
    "客户账号,测试,统计周期（北京时间）,全部日期",
    "【订单明细】",
    "下单时间（北京时间）,模型,规格 / 用量,状态,订单金额（元）,实际消费（元）,密钥标识,任务编号,备注 / 失败原因,任务耗时（秒）",
    "2026-12-25 00:00:00,model,720p · 视频时长 5 秒,已完成,3.50,3.50,sk-abc…12345," + id + ',"换行\n""内容"",测试",10',
    "2026-12-25 00:00:00,model,720p · 视频时长 5 秒,已退款,4.00,0.00,sk-abc…12345," + other + ",,10",
    "",
    "【资金变动流水】",
    "时间（北京时间）,类型,说明,变动金额（元）,变动后余额（元）,流水 / 任务编号",
    "2026-12-25 00:00:00,失败退款,—,4.00,10.00," + other,
].join("\r\n");
const lines = readBill(bill);
assert.equal(lines.length, 2);
assert.equal(lines[0].reason, "");
assert.equal(lines[0].charge, 3500);
assert.equal(lines[1].refund, 4000);
assert.equal(lines[1].reason, "");
assert.equal(readBill(bill.replace("失败退款", "手动加款"))[1].reason, "退款流水待核");
assert.equal(readBill(bill.replace("已退款", "退款待核对"))[1].reason, "状态待核");
assert.equal(readBill(bill.replace("3.50,3.50", "3.50,0.00"))[0].reason, "消费金额待核");
assert.throws(() => readBill(bill.replace(other, id)));
assert.throws(() => readBill(bill.replace("【订单明细】", "【订单明细】（仅显示最近 5000 笔）")));
assert.throws(() => readBill(bill.replace("【资金变动流水】", "无")));
assert.throws(() => readBill(bill + '"'));
console.log("production bill checks passed");
import { parseSettlementIds, parseSettlements, readSettlements } from "../packages/workbench/src/components/canvas/shots/production-settlements.ts";
assert.deepEqual(parseSettlementIds(id + "，" + other), [id, other]);
assert.equal(parseSettlementIds(id + " " + id), null);
assert.equal(parseSettlementIds(""), null);
const settled = { id, status: "settled", charged: "1.50", refunded: "0.00", spent: "1.50", model: "model", seconds: 5, resolution: "720p" };
const payload = { object: "list", currency: "CNY", data: [settled, { id: other, status: "refund_pending" }] };
const verified = parseSettlements(payload, [id, other]);
assert.equal(verified[0].charge, 1500);
assert.equal(verified[1].charge, null);
assert.equal(verified[1].reason, "退款待核");
assert.throws(() => parseSettlements(payload, [other, id]));
assert.throws(() => parseSettlements({ ...payload, currency: "USD" }, [id, other]));
assert.throws(() => parseSettlements({ ...payload, data: [{ ...settled, spent: "0.00" }] }, [id]));
assert.throws(() => parseSettlements({ ...payload, data: [{ ...settled, status: "refunded" }] }, [id]));
assert.equal(parseSettlements({ ...payload, data: [{ ...settled, resolution: "" }] }, [id])[0].reason, "规格缺失，请核对原单");
const realFetch = globalThis.fetch;
try {
    for (const [status, msg] of [[401, /密钥无效/], [403, /权限/], [404, /CSV/]] as const) {
        globalThis.fetch = async () => new Response(null, { status });
        await assert.rejects(readSettlements("synthetic", [id], new AbortController().signal), msg);
    }
    globalThis.fetch = async (url, opt) => {
        assert.equal(new URL(String(url)).pathname, "/v1/video-settlements");
        assert.equal(opt?.method, "POST");
        assert.equal(opt?.redirect, "error");
        assert.equal(opt?.credentials, "omit");
        assert.deepEqual(JSON.parse(String(opt?.body)), { ids: [id, other] });
        return Response.json(payload);
    };
    assert.deepEqual(await readSettlements("synthetic", [id, other], new AbortController().signal), verified);
} finally {
    globalThis.fetch = realFetch;
}
console.log("production settlement checks passed");

import { bindingProof } from "../packages/workbench/src/components/canvas/shots/production-cost-data.ts";
const proof = bindingProof(order, ["16:9", "720p", "video"]);
for (const change of [{ asset: "new" }, { model: "other" }, { shot: "2" }, { version: "v2" }, { account: "new" }, { seconds: 6 }]) {
    assert.notEqual(bindingProof({ ...order, ...change }, ["16:9", "720p", "video"]), proof);
}
assert.notEqual(bindingProof(order, ["9:16", "720p", "video"]), proof);
assert.equal(bindingProof({ ...order }, ["16:9", "720p", "video"]), proof);
console.log("production binding checks passed");
