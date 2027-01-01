import { PluginError } from "@infinite-canvas/shared/plugins";
import { builtinCallScripts } from "@infinite-canvas/model-runtime/call-scripts/builtin";
import { getReservation, invalidateReservation, verifyReservation, type Reservation, type BudgetSpec } from "@workbench/components/canvas/shots/production-cost-reservation";
import { sameSpec } from "@workbench/components/canvas/shots/production-cost-server";
import { episodeOf } from "@workbench/components/canvas/shots/production-data";
import { checkEpisodeBudget } from "@workbench/components/canvas/shots/production-pricing";
import { models } from "@workbench/services/api/models/runtime";
import { videoRequestPlan } from "@workbench/services/api/video";
import { findGroupModel, resolveModelRequestConfig, useConfigStore, type AiConfig } from "@workbench/stores/use-config-store";
import type { CanvasSession } from "./canvas-session";
import { cgerBase, isCgerUrl } from "../model-utils";

type Plan = ReturnType<typeof videoRequestPlan>;
type Inputs = Parameters<typeof videoRequestPlan>;
type Ticket = { hold: Reservation; key: string; projectId: string; nodeId: string };
const invalid = () => new PluginError("CGER_RESERVATION_INVALID");

export function planSpec(plan: Plan): BudgetSpec {
    const [images, videos, audios] = plan.options.fidelity?.counts ?? [0, 0, 0];
    return {
        model: plan.name, ...(plan.line && { billing: plan.line.code }), seconds: Number(plan.options.seconds), resolution: plan.options.resolution,
        ratio: plan.options.ratio, images: plan.frames ? 0 : images, videos, audios,
        ...(plan.frames ? { start_image: true, end_image: images > 1 } : {}),
        ...(plan.audioSwitch ? { [plan.options.fidelity?.audioField ?? "audio"]: plan.options.generateAudio } : {}),
    };
}

// Do not serialize the credential, even in a preview response or a command receipt.
export function paymentFor(projectId: string, nodeId: string, config: AiConfig, plan: Plan): Ticket | undefined {
    const group = findGroupModel(config, config.model);
    const key = group?.group.apiKey?.trim() ?? "";
    let hold: Reservation | undefined;
    try { hold = getReservation(projectId, nodeId, key); }
    catch { throw invalid(); }
    if (!hold) return;
    if (!group?.model || !isCgerUrl(group.channel.baseUrl) || group.model.scriptId !== "cger-video" || !plan.cger || models.tasks)
        throw new PluginError("CGER_RESERVATION_UNSUPPORTED");
    if (!sameSpec(hold.spec, planSpec(plan)) || !Number.isSafeInteger(hold.amountMilli) || hold.amountMilli <= 0 ||
        !/^[a-f0-9]{64}$/.test(hold.token) || plan.errors.length) throw invalid();
    return { hold, projectId, nodeId, key };
}

export async function preparePayment(session: CanvasSession, nodeId: string, signal: AbortSignal, config: AiConfig,
    prompt: string, images: Inputs[2], videos: Inputs[3], audios: Inputs[4]): Promise<Ticket | false | undefined> {
    const { projectId } = session;
    const ticket = paymentFor(projectId, nodeId, config, videoRequestPlan(config, prompt, images, videos, audios));
    if (!ticket) return;
    const { hold, key } = ticket;
    const request = resolveModelRequestConfig(config, config.model);
    if (request.apiKey.trim() !== key || !builtinCallScripts.some(s => s.id === "cger-video" && request.script === s.source))
        throw new PluginError("CGER_RESERVATION_UNSUPPORTED");
    const snap = session.getSnapshot();
    const node = snap.nodes.find(n => n.id === nodeId);
    if (!node) throw invalid();
    const parent = node.metadata?.versionOf && snap.nodes.find(n => n.id === node.metadata?.versionOf);
    const issue = await checkEpisodeBudget(projectId, episodeOf(parent || node), hold.amountMilli);
    if (issue) throw new PluginError("CGER_BUDGET_LIMIT");
    try { await verifyReservation(projectId, nodeId, key, hold.token, signal); }
    catch { signal.throwIfAborted(); throw invalid(); }
    signal.throwIfAborted();
    if (session.getSnapshot().revision !== snap.revision) throw invalid();
    const s = hold.spec;
    if (!window.confirm("使用已预留额度提交「" + node.title + "」？\n" + s.model + " · " + s.seconds + " 秒 · " +
        s.resolution + " · 锁定金额 ¥" + (hold.amountMilli / 1000).toFixed(3) +
        "\n使用该项预留，不另行按现价扣款。确认后会发送素材并生成视频。")) return false;
    return ticket;
}

// The guard runs again on the final HTTP path, after media preparation and
// after the durable submission intent. Only this specific POST can use a hold.
export function spendReserved(ticket: Ticket, submission: string | undefined, signal: AbortSignal,
    session: CanvasSession, model: string) {
    if (!submission) throw new PluginError("CGER_RESERVATION_UNSUPPORTED");
    const { nodeId, projectId, key, hold } = ticket;
    let spent = false;
    return (payload: unknown, id: string | undefined) => {
        signal.throwIfAborted();
        session.signal.throwIfAborted();
        const state = session.getSnapshot();
        const group = findGroupModel(useConfigStore.getState().config, model);
        if (!group || !isCgerUrl(group.channel.baseUrl) || group.group.apiKey?.trim() !== key ||
            group.model?.scriptId !== "cger-video" || spent || id !== submission || session.projectId !== projectId ||
            !state.nodes.some(n => n.id === nodeId && n.metadata?.webVideoSubmissionId === submission)) throw invalid();
        const data = payload as Record<string, unknown>;
        const count = (k: string) => data[k] === undefined ? 0 : Array.isArray(data[k]) ? data[k].length : -1;
        const s = hold.spec;
        if (data.model !== s.model || data.billing !== s.billing || data.seconds !== s.seconds || data.resolution !== s.resolution || data.ratio !== s.ratio ||
            data.audio !== s.audio || data.generate_audio !== s.generate_audio ||
            !!data.start_image !== !!s.start_image || !!data.end_image !== !!s.end_image ||
            count("images") !== s.images || count("videos") !== s.videos || count("audios") !== s.audios) throw invalid();
        try {
            if (getReservation(projectId, nodeId, key)?.token !== hold.token) throw invalid();
            invalidateReservation(projectId, nodeId, hold.token);
        } catch { throw invalid(); }
        spent = true;
        return { url: cgerBase + "/reserved-videos", token: hold.token };
    };
}
