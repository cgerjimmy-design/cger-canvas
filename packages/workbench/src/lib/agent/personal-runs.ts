import { expandCatalog } from "../cger-catalog";
import { previewUnits } from "../canvas/video-preview";
import { paymentFor, planSpec } from "../canvas/generation-reservation";
import { quote as verifiedVideoQuote } from "@workbench/components/canvas/shots/production-cost-data";
import { lockedIds } from "@workbench/components/canvas/shots/production-lock";
import { episodeOf, uncertain } from "@workbench/components/canvas/shots/production-data";
import { videoContext } from "@workbench/components/canvas/canvas-node-generation";
import { validExtendedDuration } from "@infinite-canvas/shared/cger-duration";
import { videoRequestPlan } from "@workbench/services/api/video";
import { normalizeVideoResolution } from "@workbench/services/api/video";
import localforage from "localforage";
import { findGroupModel, getModelConfigIssue, useConfigStore } from "@workbench/stores/use-config-store";
import { cgerBase, isCgerUrl } from "../model-utils";
import { useMacBucket } from "@workbench/services/mac-cos";
import { runSiteTool } from "./agent-site-tools";
import { executeCommand } from "../plugins/commands";
import { workspaceBinding } from "../plugins/registry";
import { nodeGenerate, nodeStop } from "@infinite-canvas/plugin-sdk/builtin";
import { buildGenerationConfig, getGenerationCount } from "../canvas/canvas-generation-helpers";
import type { CanvasSession } from "../canvas/canvas-session";
import type { CanvasAgentSnapshot } from "../canvas/canvas-agent-ops";

type Args = Record<string, any>;
type Node = CanvasAgentSnapshot["nodes"][number];
type Mode = "video" | "image" | "text" | "audio";
const settings = () => useConfigStore.getState().config;
const promptOf = (n: Node) => {
    const value = n.metadata?.composerContent ?? n.metadata?.prompt ?? "";
    return n.type === "video" && value.trim() ? value : value.trim();
};
const content = (n: Node) => !!(n.metadata?.storageKey || n.metadata?.content || n.metadata?.images?.some((i) => i.status === "success"));
const modes = ["text", "image", "video", "audio"];

async function get(path: string, key: string) {
    const response = await fetch(cgerBase + path, {
        headers: { Authorization: "Bearer " + key.trim() },
        credentials: "omit",
        redirect: "error",
        cache: "no-store",
        signal: AbortSignal.timeout(7000),
    });
    if (!response.ok) throw Error(response.status === 401 ? "INVALID_KEY" : "CGER_QUERY_FAILED");
    return response.json();
}
type Price = { meter: string; amount: number; unit_quantity: number };
type Spec = { resolution: string; condition: string; prices: Price[] };
async function pricing(id: string) {
    const found = findGroupModel(settings(), id);
    if (!found?.model || !found.group.apiKey || !isCgerUrl(found.channel.baseUrl)) return null;
    try {
        const info = found.model.catalog?.line
            ? expandCatalog((await get("/models?view=lines", found.group.apiKey)).data, true).find(m => m.id === found.model?.name && m.line?.code === found.model?.catalog?.line?.code)
            : await get("/models/" + encodeURIComponent(found.model.name), found.group.apiKey);
        const p = info.pricing;
        if (info.id !== found.model.name || p?.currency !== "CNY" || p.groups?.length !== 1) return null;
        const specs: Spec[] = p.groups[0].specifications.map((row: Args) => ({
            resolution: String(row.parameters?.resolution || "*"),
            condition: String(row.condition),
            prices: row.prices.map((q: Args) => ({ meter: String(q.meter), amount: Number(q.amount), unit_quantity: Number(q.unit_quantity) })),
        }));
        return { currency: "CNY", disabled: !!p.call_disabled, specs, preview: p.preview ? (spec: ReturnType<typeof planSpec>) => previewUnits(found.group.apiKey, spec, AbortSignal.timeout(10000)) : undefined, videoQuote: (resolution: string, seconds: number, reference: boolean) => verifiedVideoQuote(p, resolution, seconds, reference) };
    } catch {
        return null;
    }
}
export async function models(name: string, a: Args) {
    if (name === "canvas_account") {
        const groups = settings()
            .channels.filter((c) => isCgerUrl(c.baseUrl))
            .flatMap((c) => c.groups)
            .filter((g) => g.apiKey?.trim() && (!a.groupId || a.groupId === g.id));
        if (groups.length !== 1)
            return { status: groups.length ? "choose_group" : "key_required", groups: groups.map((g) => ({ id: g.id, name: g.name })) };
        const data = await get("/balance", groups[0].apiKey);
        if (data.currency !== "CNY" || !/^\d+(\.\d+)?$/.test(String(data.available_balance))) throw Error("BALANCE_UNAVAILABLE");
        return { currency: "CNY", available_balance: data.available_balance, groupId: groups[0].id };
    }
    if (name === "canvas_model_get") {
        const f = findGroupModel(settings(), a.id);
        if (!f?.model) throw Error("MODEL_NOT_FOUND");
        return {
            id: a.id,
            model: f.model.catalog?.line?.model ?? f.model.name,
            ...(f.model.catalog?.line && { billing: f.model.catalog.line.code, limits: f.model.catalog }),
            groupId: f.group.id,
            capability: f.model.capability,
            ready: !getModelConfigIssue(settings(), a.id),
            pricing: await pricing(a.id).then(value=>value && {currency:value.currency,disabled:value.disabled,specs:value.specs}),
        };
    }
    const data = (await runSiteTool("canvas_list_models", a)) as { models: { id: string }[] };
    return { models: data.models.map((m) => {
        const catalog = findGroupModel(settings(), m.id)?.model?.catalog;
        return { ...m, ready: !getModelConfigIssue(settings(), m.id), ...(catalog?.line && { billing: catalog.line.code, summary: catalog.summary, fee: catalog.fee }) };
    }) };
}
// Build only for this operation. Group expansion follows document order and
// incoming references retain connection order, including repeated references.
function order(b: CanvasAgentSnapshot, targets: string[]) {
    const nodesById = new Map<string, Node>();
    const members = new Map<string, Node[]>();
    const incoming = new Map<string, Node[]>();
    const connected = new Set<string>();
    const wanted = new Set(targets);
    function append(map: Map<string, Node[]>, id: string, node: Node) {
        const list = map.get(id);
        if (list) list.push(node);
        else map.set(id, [node]);
    }
    for (const node of b.nodes) {
        nodesById.set(node.id, node);
        if (node.metadata?.groupId !== undefined) append(members, node.metadata.groupId, node);
    }
    for (const {fromNodeId, toNodeId} of b.connections) {
        connected.add(fromNodeId);
        connected.add(toNodeId);
        const from = nodesById.get(fromNodeId);
        if (from) append(incoming, toNodeId, from);
    }
    function* references(id: string): Generator<Node> {
        for (const from of incoming.get(id) ?? []) {
            if (from.type === "group") yield* members.get(from.id) ?? [];
            else yield from;
        }
    }

    // Iterative postorder traversal also works for a long chain of linked shots.
    const visited = new Set<string>(), path = new Set<string>(), cycles = new Set<string>();
    const out: Node[] = [];
    const stack: { node: Node; inputs: Generator<Node> }[] = [];
    const push = (node: Node) => {
        if (path.has(node.id)) cycles.add(node.id);
        else if (!visited.has(node.id)) {
            path.add(node.id);
            stack.push({ node, inputs: references(node.id) });
        }
    };
    for (const id of targets) {
        const root = nodesById.get(id);
        if (!root) throw Error("NODE_NOT_FOUND");
        push(root);
        while (stack.length) {
            const frame = stack[stack.length - 1];
            const next = frame.inputs.next();
            if (!next.done) {
                push(next.value);
                continue;
            }
            stack.pop();
            path.delete(frame.node.id);
            visited.add(frame.node.id);
            if (wanted.has(frame.node.id)) out.push(frame.node);
        }
    }
    return { nodes: out, cycles: [...cycles], references, connected, wanted };
}

export function checkGraph(b: CanvasAgentSnapshot) {
    const { cycles, references, connected } = order(b, b.nodes.map(n => n.id));
    // Resolve a repeated model once within one synchronous audit only.
    const config = settings();
    const issuesByType = new Map<string, Map<string | undefined, boolean>>();
    function modelUnavailable(node: Node) {
        let models = issuesByType.get(node.type);
        if (!models) {
            models = new Map();
            issuesByType.set(node.type, models);
        }
        const id = node.metadata?.model;
        if (!models.has(id)) {
            const model = buildGenerationConfig(config, node, node.type as Mode).model;
            models.set(id, !!getModelConfigIssue(config, model));
        }
        return models.get(id);
    }
    const issues: { id: string; reason: string }[] = [];
    const seen = new Set<string>();
    for (const n of b.nodes) {
        if (n.type === "group") {
            if (seen.has(n.title)) issues.push({ id: n.id, reason: "DUPLICATE_SHOT_TITLE" });
            seen.add(n.title);
            continue;
        }
        if (!connected.has(n.id)) issues.push({ id: n.id, reason: "ISOLATED" });
        if (!promptOf(n) && !content(n)) issues.push({ id: n.id, reason: "EMPTY_INPUT" });
        if (promptOf(n) && modes.includes(n.type) && modelUnavailable(n))
            issues.push({ id: n.id, reason: "MODEL_NOT_READY" });
        for (const ref of references(n.id)) if (!content(ref)) issues.push({ id: ref.id, reason: "EMPTY_REFERENCE" });
    }
    return { cycles, issues };
}
async function estimate(b: CanvasAgentSnapshot, a: Args) {
    if (a.groupId && a.nodeIds) throw Error("AMBIGUOUS_TARGET");
    const ids: string[] = a.groupId
        ? b.nodes.filter((n) => n.metadata?.groupId === a.groupId && promptOf(n) && n.metadata?.status !== "success").map((n) => n.id)
        : a.nodeId
          ? [a.nodeId]
          : (a.nodeIds ?? b.selectedNodeIds);
    if (!ids.length) throw Error("NO_PENDING_TARGETS");
    const { nodes, cycles, references, wanted } = order(b, ids);
    if (cycles.length) throw Error("CYCLIC_REFERENCE");
    const locked = lockedIds(b);
    const cache = new Map<string, ReturnType<typeof pricing>>();
    const rows = await Promise.all(
        nodes.map(async (n) => {
            if (!modes.includes(n.type)) throw Error("NOT_GENERATOR");
            const mode = n.type as Mode;
            const c = buildGenerationConfig(settings(), n, mode);
            const model = c.model;
            const count =
                mode === "image" ? getGenerationCount(c.count) : mode === "text" ? getGenerationCount(String(n.metadata?.textCount || 1)) : 1;
            const video = mode === "video" ? videoContext(n, b.nodes, b.connections, promptOf(n), "render") : undefined;
            const plan = video && videoRequestPlan(c, video.prompt, video.referenceImages, video.referenceVideos, video.referenceAudios);
            const seconds = plan ? Number(plan.options.seconds) : undefined;
            const blocked: string[] = [];
            if (plan && Number(c.videoSeconds) > 30 && (!plan.cger || (!plan.line && !validExtendedDuration(plan.name, Number(c.videoSeconds))) || (plan.durations?.length && !plan.durations.includes(Number(c.videoSeconds)))))
                blocked.push("VIDEO_DURATION_OUT_OF_RANGE");
            if (uncertain(n)) blocked.push("TASK_PENDING");
            if (locked.has(n.id)) blocked.push("SHOT_LOCKED");
            if (!promptOf(n)) blocked.push("NO_PROMPT");
            if (getModelConfigIssue(settings(), model) || (n.metadata?.model && n.metadata.model !== model)) blocked.push("MODEL_NOT_READY");
            let upstreamTarget = false, missing = false;
            for (const ref of references(n.id)) {
                if (wanted.has(ref.id)) {
                    upstreamTarget = true;
                    // A new upstream video can change downstream reference-video pricing.
                    // The consumer needs a new estimate after that asset has been accepted.
                    if (video && ref.type === "video" && !blocked.includes("REQUOTE_AFTER_UPSTREAM_VIDEO"))
                        blocked.push("REQUOTE_AFTER_UPSTREAM_VIDEO");
                }
                else if (!content(ref)) missing = true;
            }
            if (missing) blocked.push("MISSING_REFERENCE");
            if (!cache.has(model)) cache.set(model, pricing(model));
            const price = await cache.get(model);
            if (price?.disabled) blocked.push("MODEL_DISABLED");
            const res = (mode === "video" ? normalizeVideoResolution(c.vquality) : c.quality).toLowerCase();
            const matches = price?.specs.filter(
                (r) =>
                    r.condition === "true" &&
                    (r.resolution === "*" || r.resolution.toLowerCase() === res),
            );
            const line = matches?.length === 1 && matches[0].prices.length === 1 ? matches[0].prices[0] : null;
            const qty = line?.meter === "videos" ? 1 : line?.meter === "image_count" ? count : line?.meter === "seconds" ? seconds : null;
            let videoCost = video && plan && seconds && price
                ? price.videoQuote(plan.options.resolution, seconds, video.referenceVideos.length > 0) : null;
            let reservation: string | undefined;
            let reservedCost: number | undefined;
            if (plan) {
                try {
                    const payment = paymentFor(b.projectId, n.id, c, plan);
                    if (payment) {
                        reservedCost = payment.hold.amountMilli / 1000;
                        reservation = payment.hold.itemId;
                    }
                } catch { blocked.push("CGER_RESERVATION_INVALID"); }
            }
            if (price?.preview && video && plan?.cger && !upstreamTarget && reservedCost === undefined && !plan.errors.length) {
                const total = await price.preview(planSpec(plan)).catch(() => null);
                videoCost = total ? { amount:total, unit:"本单核价" } : null;
                if (!total) blocked.push("CGER_BUDGET_UNKNOWN");
            }
            const amount = mode === "video" ? reservedCost ?? (videoCost ? videoCost.amount / 1000 : null) :
                line && qty && line.unit_quantity > 0 && Number.isFinite(line.amount) && line.amount >= 0
                    ? Number(((qty * line.amount) / line.unit_quantity).toFixed(6))
                    : null;
            if (video && plan && !upstreamTarget) blocked.push(...video.errors, ...plan.errors);
            const videoPreview = video && plan && { prompt: video.prompt, references: video.rows, options: plan.options, warnings: plan.warnings };
            return { nodeId: n.id, mode, model, count, seconds, amount, blocked, ...(reservation && { reservation }), ...(videoPreview && {videoPreview}) };
        }),
    );
    return {
        rows,
        currency: "CNY",
        total: rows.some((r) => r.amount === null) ? null : Number(rows.reduce((sum, r) => sum + (r.amount ?? 0), 0).toFixed(6)),
        ready: rows.every((r) => !r.blocked.length),
    };
}
type Job = {
    runRequestId: string;
    projectId: string;
    fingerprint: string;
    status: string;
    remaining: string[];
    done: string[];
    attempted?: string;
    updated: number;
    resumedBy?: string;
};
const jobs = localforage.createInstance({ name: "cger-personal-runs", storeName: "runs", driver: localforage.INDEXEDDB });
const live = new Map<string, Job>();
async function save(j: Job) {
    j.updated = Date.now();
    await jobs.setItem(j.runRequestId, { ...j });
}
function describe(j: Job) {
    const { fingerprint, ...visible } = j;
    const interrupted = !live.has(j.runRequestId) && ["running", "confirm", "stopping"].includes(j.status);
    return { ...visible, status: interrupted ? "unknown" : j.status };
}
const context = (s: CanvasSession) => ({
    scope: Object.freeze({ ...workspaceBinding, kind: "project" as const, projectId: s.projectId, signal: s.signal }),
    session: s,
    signal: s.signal,
    source: { kind: "agent" as const },
});
async function budgetIssue(b:CanvasAgentSnapshot,plan:Awaited<ReturnType<typeof estimate>>) {
    const byId = new Map(b.nodes.map(n=>[n.id,n]));
    const sums = new Map<string,number|null>();
    for (const row of plan.rows) {
        const n = byId.get(row.nodeId);
        const ep = episodeOf(n?.metadata?.versionOf ? byId.get(n.metadata.versionOf) ?? n : n);
        const subtotal=sums.get(ep);
        sums.set(ep, subtotal===null||row.amount===null?null:(subtotal??0)+Math.ceil(row.amount*1000-1e-8));
    }
    const {checkEpisodeBudget} = await import("@workbench/components/canvas/shots/production-pricing");
    for (const [ep,amount] of sums) {
        const reason=await checkEpisodeBudget(b.projectId,ep,amount);
        if(reason)return reason;
    }
    return null;
}

async function launch(
    j: Job,
    plan: Awaited<ReturnType<typeof estimate>>,
    s: CanvasSession,
    b: CanvasAgentSnapshot,
    current: () => void,
    allowed: () => void,
    cfg: ReturnType<typeof settings>,
) {
    try {
        current();
        if (j.status !== "confirm" || settings() !== cfg) {
            j.status = "cancelled";
            return;
        }
        const revision = s.getSnapshot().revision;
        const amount = plan.total === null ? "费用待定，以实际计费为准" : "预估 ¥" + plan.total;
        const detail = plan.rows.map((r) => r.model + " × " + r.count + (r.reservation ? " · 已预留 ¥" + r.amount : "") + (r.seconds ? " · " + r.seconds + " 秒" : "")).join("\n");
        if (
            !window.confirm(
                "AI 助手申请在「" +
                    b.title +
                    "」生成 " +
                    plan.rows.length +
                    " 个节点\n" +
                    amount +
                    "\n" +
                    detail.slice(0, 700) +
                    "\n素材可能上传至" +
                    (useMacBucket() ? "公开可读的对象存储" : "已配置的存储") +
                    "和模型服务。确认提交？",
            )
        ) {
            j.status = "cancelled";
            return;
        }
        allowed();
        if (j.status !== "confirm" || revision !== s.getSnapshot().revision || s.signal.aborted) {
            j.status = "cancelled";
            return;
        }
        const fresh = await estimate(b, { nodeIds: plan.rows.map(row=>row.nodeId) });
        if (!fresh.ready || JSON.stringify(fresh.rows)!==JSON.stringify(plan.rows) || await budgetIssue(b,fresh)) {
            j.status="stopped";
            return;
        }
        current();
        if(j.status!=="confirm" || cfg!==settings()) {j.status="cancelled";return;}
        j.status = "running";
        for (const row of plan.rows) {
            if (j.status !== "running") break;
            const n = b.nodes.find((n) => n.id === row.nodeId)!;
            const check = () => {
                allowed();
                s.signal.throwIfAborted();
                const latest = s.getSnapshot();
                const node = latest.nodes.find((i) => i.id === n.id);
                if (
                    !node || s.hasActivePreview() || lockedIds(latest).has(n.id) ||
                    JSON.stringify(n.metadata) !== JSON.stringify(node.metadata) ||
                    JSON.stringify(b.connections) !== JSON.stringify(latest.connections) ||
                    settings() !== cfg
                )
                    throw Error("STALE_VIEW");
            };
            check();
            const currentNode = s.getSnapshot().nodes.find(item => item.id === row.nodeId);
            const currentGroup = currentNode && findGroupModel(cfg, row.model);
            if (row.mode === "video" && currentGroup && isCgerUrl(currentGroup.channel.baseUrl)) {
                const checkPlan = await estimate({ ...b, nodes: s.getSnapshot().nodes }, { nodeId: row.nodeId });
                const checked = checkPlan.rows[0];
                if (!checkPlan.ready || !checked || checked.amount === null || checked.amount !== row.amount ||
                    checked.model !== row.model || checked.seconds !== row.seconds || checked.reservation !== row.reservation || await budgetIssue(b, plan)) {
                    j.status = "stopped";
                    break;
                }
                check();
                if(j.status !== "running")break;
            }
            j.attempted = row.nodeId;
            j.remaining.shift();
            await save(j);
            if (j.status !== "running") break;
            check();
            await executeCommand(nodeGenerate, { nodeId: row.nodeId, mode: row.mode, prompt: promptOf(n) }, context(s));
            await s.flush();
            if (s.getSnapshot().nodes.find((n) => n.id === row.nodeId)?.metadata?.status !== "success") throw Error("NO_SUCCESS");
            j.done.push(row.nodeId);
            delete j.attempted;
            await save(j);
        }
        j.status = j.status === "running" ? "completed" : "cancelled";
    } catch {
        j.status = j.status === "stopping" ? "cancelled" : j.attempted ? "unknown" : "stopped";
    } finally {
        try {
            await save(j);
        } finally {
            live.delete(j.runRequestId);
        }
    }
}
export async function handleRun(name: string, a: Args, s: CanvasSession, b: CanvasAgentSnapshot, current: () => void, allowed: () => void) {
    if (name.endsWith("_estimate")) return estimate(b, a);
    const id = a.runRequestId;
    if (name === "canvas_runs_query") {
        const rows: Job[] = [];
        await jobs.iterate<Job, void>((j) => {
            if (j.projectId === b.projectId && (!a.keyword || j.runRequestId.includes(a.keyword))) rows.push(j);
        });
        const start = a.offset ?? 0;
        return {
            total: rows.length,
            items: rows
                .sort((x, y) => y.updated - x.updated)
                .slice(start, start + (a.limit ?? 50))
                .map(describe),
        };
    }
    const old = live.get(id) ?? (await jobs.getItem<Job>(id));
    if (old && old.projectId !== b.projectId) throw Error("RUN_ID_CONFLICT");
    if (name === "canvas_run_request_get") return old ? describe(old) : { status: "not_found" };
    if (name === "canvas_cancel") {
        if (!old) throw Error("JOB_NOT_FOUND");
        if (!live.has(id)) return describe(old);
        old.status = "stopping";
        if (old.attempted) await executeCommand(nodeStop, { nodeId: old.attempted, confirm: false }, context(s)).catch(() => {});
        return describe(old);
    }
    const fingerprint = JSON.stringify([name, a]);
    if (old) {
        if (old.fingerprint !== fingerprint) throw Error("RUN_ID_CONFLICT");
        return describe(old);
    }
    current();
    if (live.size) throw Error("RUN_IN_PROGRESS");
    const prev = a.previousRunId ? await jobs.getItem<Job>(a.previousRunId) : null;
    if (
        name === "canvas_operation_resume" &&
        (!prev || prev.projectId !== s.projectId || prev.resumedBy || !["cancelled", "stopped"].includes(prev.status) || !prev.remaining.length)
    )
        throw Error("UNSAFE_TO_RESUME");
    const initialConfig = settings();
    const plan = await estimate(b, prev ? { nodeIds: prev.remaining } : a);
    if (initialConfig !== settings()) throw Error("STALE_VIEW");
    current();
    if (!plan.ready) return { status: "blocked", ...plan };
    const budgetError = await budgetIssue(b,plan);
    if (budgetError) return { status: "blocked", reason: budgetError, ...plan, ready: false };
    current();
    if (settings() !== initialConfig || live.size) throw Error("STALE_VIEW");
    const j: Job = {
        projectId: b.projectId,
        runRequestId: id,
        fingerprint,
        status: "confirm",
        remaining: plan.rows.map((r) => r.nodeId),
        done: [],
        updated: Date.now(),
    };
    // Reserve the in-process slot before yielding to IndexedDB.
    live.set(id, j);
    try {
        if (prev) {
            prev.resumedBy = id;
            await save(prev);
        }
        await save(j);
    } catch (error) {
        live.delete(id);
        throw error;
    }
    setTimeout(() => void launch(j, plan, s, b, current, allowed, initialConfig).catch(() => {}), 350);
    return { ...describe(j), ...plan };
}
