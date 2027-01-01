import { cgerBase } from "../model-utils";
import type { BudgetSpec } from "@workbench/components/canvas/shots/production-cost-reservation";

// A preview returns a price only. Never send a prompt, an asset URL or local media.
export async function previewUnits(key: string, input: BudgetSpec, signal: AbortSignal) {
    const { model, billing, seconds, resolution, ratio, images, videos, audios, start_image, end_image, audio, generate_audio } = input;
    const spec = { model, ...(billing && { billing }), seconds, resolution, ratio, images, videos, audios, start_image, end_image, audio, generate_audio };
    const response = await fetch(cgerBase + "/video-budgets", {
        method: "POST", headers: { Authorization: "Bearer " + key, "Content-Type": "application/json" },
        credentials: "omit", redirect: "error", cache: "no-store", body: JSON.stringify({ action: "preview", spec }),
        signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
    });
    if (!response.ok) throw Error("价格暂不可用");
    const row = await response.json();
    if (row?.currency !== "CNY" || !Number.isSafeInteger(row.units) || row.units <= 0 || !row.spec ||
        Object.entries(spec).some(([k,v]) => row.spec[k] !== v)) throw Error("报价与当前规格不符");
    return row.units as number;
}
