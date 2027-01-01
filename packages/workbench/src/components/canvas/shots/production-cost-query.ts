import { sha256Hex } from "@infinite-canvas/shared/utils/crypto-hash";
import { videoContext } from "../canvas-node-generation";
import { videoRequestPlan } from "@workbench/services/api/video";
import { buildGenerationConfig } from "@workbench/lib/canvas/canvas-generation-helpers";
import { previewUnits } from "@workbench/lib/canvas/video-preview";
import { mergeCatalog, expandCatalog, sameVideoTerms } from "@workbench/lib/cger-catalog";
import { cgerBase, isCgerUrl } from "@workbench/lib/model-utils";
import { findGroupModel, getModelConfigIssue, type AiConfig } from "@workbench/stores/use-config-store";
import type { CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { uncertain } from "./production-data";
import { lockedIds } from "./production-lock";
import type { BudgetSpec } from "./production-cost-reservation";
import { bindingProof, money, quote, type CostShot, type Run } from "./production-cost-data";

export const digest = (value: string) => sha256Hex(new TextEncoder().encode(value));
type Node = CanvasSessionSnapshot["nodes"][number];
export function assetId(node?: Node) {
    const m = node?.metadata;
    return m?.storageKey ? digest(m.storageKey) : "";
}

export function targets(snapshot: CanvasSessionSnapshot, config: AiConfig, shots: CostShot[]) {
    const locked = lockedIds(snapshot);
    const nodes = new Map(snapshot.nodes.map(node => [node.id, node]));
    const accounts = new Map<string, string>();
    const versions = shots.flatMap(s => s.videoIds);
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const id of versions) {
        if (seen.has(id)) duplicates.add(id);
        seen.add(id);
    }
    return shots.flatMap(shot => shot.videoIds.map((id, index) => {
        const node = nodes.get(id);
        const cfg = buildGenerationConfig(config, node, "video");
        const found = findGroupModel(config, cfg.model);
        const key = found && isCgerUrl(found.channel.baseUrl) ? found.group.apiKey?.trim() : "";
        const account = key ? digest(key) : "";
        if (account && !accounts.has(account)) accounts.set(account, "付款组 " + account.slice(0, 6));
        const name = found?.model?.name;
        const run: Run = {
            shot: shot.id, version: id, asset: assetId(node), account,
            model: name && /^[\w.-]{1,160}$/.test(name) ? name : "",
            seconds: Number(cfg.videoSeconds), resolution: cfg.vquality, ratio: "", reference: "",
        };
        const target = { run, label: shot.label + " · 版本 " + (index + 1), group: accounts.get(account) ?? "未绑定",
            key, found, cfg, node, error: "" };
        if (node?.type !== "video" || duplicates.has(id)) target.error = "节点缺失或镜头归属重复";
        else if (locked.has(id)) target.error = "镜头已锁定，解锁后再预检";
        else if (!key || !run.model || !found?.model || found.model.scriptId !== "cger-video" ||
            getModelConfigIssue(config, cfg.model) || (node.metadata?.model && node.metadata.model !== cfg.model))
            target.error = "模型、线路或密钥不可用";
        else if (uncertain(node)) target.error = "已有任务待核";
        return target;
    }));
}
export type Target = ReturnType<typeof targets>[number];

export function binding(target: Target) {
    const { run, cfg, node } = target;
    return digest(bindingProof(run, [cfg.model, cfg.size, cfg.vquality, cfg.videoSeconds, cfg.videoMode,
        cfg.videoGenerateAudio, cfg.videoWatermark, node?.metadata?.status, node?.metadata?.generationSubmittedAt,
        node?.metadata?.productionResult, node?.metadata?.references, node?.metadata?.composerContent,
        node?.metadata?.prompt, node && uncertain(node)]));
}

async function get(path: string, key: string, parent: AbortSignal) {
    const response = await fetch(cgerBase + path, {
        method: "GET", headers: { Authorization: "Bearer " + key }, credentials: "omit", redirect: "error",
        cache: "no-store", signal: AbortSignal.any([parent, AbortSignal.timeout(10000)]),
    });
    if (response.status === 401) throw Error("密钥失效");
    if (response.status === 403) throw Error("权限不足");
    if (!response.ok) throw Error("查询失败");
    return response.json();
}

function inspect(snapshot: CanvasSessionSnapshot, target: Target, catalog: unknown) {
    const { run, node, cfg, found } = target;
    const unknown = (error: string) => ({ run, error, price: null, spec: undefined as BudgetSpec | undefined, details: "", warnings: "" });
    if (target.error || !node || !found) return unknown(target.error || "节点不可用");
    if (!(catalog instanceof Array)) return unknown("目录未核");
    const matches = catalog.filter(row => row?.id === (found.model?.catalog?.line?.model ?? run.model));
    if (matches.length > 1) return unknown("目录条目重复");
    const item = matches[0];
    if (!item) return unknown("目录中无此模型或未获授权");
    if (item.pricing?.call_disabled === true) return unknown("模型已停用");
    try {
        const models = mergeCatalog(found.group, [item], true);
        const model = models.find(m => m.name === run.model);
        const limits = model?.catalog;
        const selected = expandCatalog([item], true).find(row => row.id === run.model);
        if (!selected || !limits || !found.model?.catalog || !sameVideoTerms(found.model.catalog, limits))
            return unknown("线路或报价有变化，请刷新目录");
        if (item.kind !== "video" || !limits?.seconds?.length || !limits.ratios?.length ||
            !limits.resolutions?.length || !limits.media || !limits.maxPromptChars || limits.mediaCap == null)
            return unknown("目录限制不完整");
        const channels = cfg.channels.map(c => ({ ...c, groups: c.groups.map(g => g === found.group ? { ...g, models } : g) }));
        const source = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
        const video = videoContext(node, snapshot.nodes, snapshot.connections, source, "render");
        const plan = videoRequestPlan({ ...cfg, channels }, video.prompt, video.referenceImages, video.referenceVideos, video.referenceAudios);
        const { ratio, seconds, resolution } = plan.options;
        const reference = [video.imageCount && "图", video.videoCount && "视频", video.audioCount && "音频"].filter(Boolean).join("+") || "纯文本";
        const resolved = { ...run, ratio, seconds: Number(seconds), resolution, reference };
        const details = [seconds + " 秒", resolution, ratio, reference, "图 " + video.imageCount, "视频 " + video.videoCount,
            "音频 " + video.audioCount].join(" · ");
        const errors = [...video.errors, ...plan.errors];
        const price = errors.length ? null : quote(selected.pricing, resolution, Number(seconds), !!video.videoCount);
        const spec: BudgetSpec = {
            model: plan.name, ...(plan.line && { billing: plan.line.code }), seconds: Number(seconds), resolution, ratio,
            images: plan.frames ? 0 : video.imageCount, videos: video.videoCount, audios: video.audioCount,
            ...(plan.frames ? { start_image: true, end_image: video.imageCount > 1 } : {}),
            ...(plan.audioSwitch ? { [plan.options.fidelity?.audioField ?? "audio"]: plan.options.generateAudio } : {}),
        };
        return { run: resolved, price, spec: errors.length ? undefined : spec, details, error: errors.length ? "参数或素材异常，需检查节点" : price ? "" : "报价条件未知",
            warnings: plan.warnings.join(" ") };
    } catch {
        return unknown("目录或节点数据无法核验");
    }
}

export async function query(snapshot: CanvasSessionSnapshot, selected: Target[], signal: AbortSignal) {
    const grouped = new Map<string, Target[]>();
    for (const target of selected) {
        const list = grouped.get(target.run.account) ?? [];
        list.push(target);
        grouped.set(target.run.account, list);
    }
    const results = [];
    for (const [account, list] of grouped) {
        signal.throwIfAborted();
        const { key, group } = list[0];
        let catalog: unknown, balance: number | null = null, problem = "";
        if (key && list.some(t => !t.error)) {
            try {
                const data = await get("/models?view=lines", key, signal);
                if (data.object === "list" && !data.error && !data.has_more && data.success !== false) catalog = data.data;
                if (!Array.isArray(catalog)) problem = "目录不可核";
            } catch (error) {
                problem = error instanceof Error && ["密钥失效", "权限不足"].includes(error.message) ? error.message : "目录查询失败";
            }
            if (!problem) {
                try {
                    const data = await get("/balance", key, signal);
                    if (data.currency === "CNY" && !data.error) balance = money(data.available_balance);
                } catch (error) {
                    problem = error instanceof Error && ["密钥失效", "权限不足"].includes(error.message) ? error.message : "余额查询失败";
                }
            }
        }
        const rows = list.map(t => ({ ...inspect(snapshot, t, catalog), label: t.label }));
        // Terms for different reference counts and aspect ratios can differ within a public product.
        const verified = new Map<string, number | null>();
        for (const row of rows) {
            const spec = row.spec;
            if (!spec || !key || !(catalog instanceof Array) || !catalog.find(i => i.id === spec.model)?.pricing?.lines?.find((line: { code: string }) => line.code === spec.billing)?.pricing?.preview) continue;
            const signature = JSON.stringify(spec);
            if (!verified.has(signature)) verified.set(signature, await previewUnits(key,spec,signal).catch(() => null));
            signal.throwIfAborted();
            const total = verified.get(signature);
            row.price = total ? { amount:total, unit:spec.seconds+" 秒 · "+spec.resolution+" · 本单核价" } : null;
            row.error = total ? "" : "当前规格核价失败";
        }
        const amount = rows.reduce((sum, row) => sum + (row.price?.amount ?? 0), 0);
        if (!Number.isSafeInteger(amount)) problem = "金额超出可核范围";
        results.push({ account, group, rows, amount, balance, problem });
    }
    signal.throwIfAborted();
    return results;
}
export type Results = Awaited<ReturnType<typeof query>>;
