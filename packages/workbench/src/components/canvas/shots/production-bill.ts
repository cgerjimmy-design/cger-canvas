import { money } from "./production-cost-data";

const orderHeader = ["下单时间（北京时间）", "模型", "规格 / 用量", "状态", "订单金额（元）", "实际消费（元）", "密钥标识", "任务编号", "备注 / 失败原因", "任务耗时（秒）"];
const flowHeader = ["时间（北京时间）", "类型", "说明", "变动金额（元）", "变动后余额（元）", "流水 / 任务编号"];
const invalid = () => { throw Error("账单格式无效"); };

// CSV fields can include quoted line breaks, commas or doubled quotation marks.
function csv(input: string) {
    const rows: string[][] = [];
    let row: string[] = [], value = "", quoted = false, closed = false;
    const field = () => {
        row.push(value);
        value = "";
        closed = false;
    };
    for (let i = 0; i < input.length; i++) {
        const c = input[i];
        if (quoted) {
            if (c !== '"') value += c;
            else if (input[i + 1] === '"') {
                value += '"';
                i++;
            } else {
                quoted = false;
                closed = true;
            }
        } else if (c === "," || c === "\r" || c === "\n") {
            field();
            if (c !== ",") {
                if (c === "\r" && input[i + 1] === "\n") i++;
                rows.push(row);
                row = [];
            }
        } else if (closed) invalid();
        else if (c === '"') {
            if (value) invalid();
            quoted = true;
        } else value += c;
    }
    if (quoted) invalid();
    if (value || closed || row.length) {
        field();
        rows.push(row);
    }
    return rows;
}

function section(rows: string[][], title: string, header: string[]) {
    const positions = rows.flatMap((row, i) => row.length === 1 && row[0].startsWith(title) ? [i] : []);
    const start = positions[0];
    if (positions.length !== 1 || rows[start][0] !== title || JSON.stringify(rows[start + 1]) !== JSON.stringify(header)) invalid();
    const result = [];
    for (const row of rows.slice(start + 2)) {
        if (row.length === 1 && !row[0]) break;
        if (row.length !== header.length) invalid();
        result.push(row);
    }
    return result;
}

export function readBill(input: string) {
    const rows = csv(input.replace(/^\uFEFF/, ""));
    if (rows[0]?.length !== 1 || rows[0][0] !== "cger 客户对账单") invalid();
    const orders = section(rows, "【订单明细】", orderHeader);
    const flows = section(rows, "【资金变动流水】", flowHeader);
    const refunds = new Map<string, (number | null)[]>();
    for (const row of flows) {
        if (row[1] !== "失败退款") continue;
        refunds.set(row[5], [...(refunds.get(row[5]) ?? []), money(row[3])]);
    }
    const ids = new Set<string>();
    return orders.map(row => {
        const [, model, spec, status, amount, spent, mask, id] = row;
        if (ids.has(id)) invalid();
        ids.add(id);
        const params = /^(\d{3,4}p|[1248]k) · 视频时长 (\d+) 秒$/i.exec(spec);
        const charge = money(amount);
        const paid = money(spent);
        const entries = refunds.get(id) ?? [];
        const failed = status === "已退款";
        let reason = "";
        if (!/^job_[a-f0-9]{32}$/.test(id) || !/^[\w.-]{1,160}$/.test(model) || !params || !Number.isSafeInteger(Number(params[2])) || Number(params[2]) < 1)
            reason = "非视频订单或规格不全";
        else if (status !== "已完成" && !failed) reason = "状态待核";
        else if (charge === null || paid === null || (failed ? paid !== 0 : paid !== charge)) reason = "消费金额待核";
        else if (failed ? entries.length !== 1 || entries[0] !== charge : entries.length !== 0) reason = "退款流水待核";
        return { id, model, mask, failed, charge, refund: failed ? entries[0] : 0,
            resolution: params?.[1] ?? "", seconds: Number(params?.[2]), reason };
    });
}
