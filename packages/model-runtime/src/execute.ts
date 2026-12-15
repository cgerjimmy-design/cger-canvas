import { getModelErrorMessage } from "./error-message.js";
export { getModelErrorMessage } from "./error-message.js";
import axios from "axios";
import { ModelExecutionError, modelErrorMessages, type ModelErrorCode } from "@infinite-canvas/shared/model-http";
import type { CallScript, ModelCapability } from "@infinite-canvas/shared/models";
import type { ModelExecutionConfig } from "@infinite-canvas/shared/model-execution";
import { builtinCallScripts } from "./call-scripts/builtin.js";
import { normalizePluginImages, runScript, type ScriptArgs, type ScriptHost } from "./script.js";
import { audioPluginBlob, videoPluginResult, type VideoScriptResult } from "./media.js";

export type ModelAction = "image" | "audio" | "text" | "video" | "video-query";
export type SavedCallScripts = { scripts: CallScript[]; removedBuiltinIds: string[]; pluginScripts: CallScript[] };
export type ModelInputs = Pick<ScriptArgs, "images" | "videos" | "audios" | "messages">;
export type ModelRun = Pick<ScriptArgs, "prompt" | "options" | "signal" | "onDelta" | "onUpstream"> & {
    action: ModelAction;
    call: { scriptId: string; script: string };
    config: ModelExecutionConfig;
    /** 提交生成时校验调用方式仍可用；查询原任务继续使用提交时的源码。 */
    scripts: SavedCallScripts;
    /** 远端视频任务标识，仅查询时使用。 */
    taskId?: string;
    /** 校验通过后再读取参考素材。 */
    inputs?: (signal?: AbortSignal) => Promise<ModelInputs>;
};
export type ModelResults = {
    image: string[];
    audio: Blob;
    text: string;
    video: { id: string } | { result: VideoScriptResult };
    "video-query": { status: "pending" } | { status: "completed"; result: VideoScriptResult } | { status: "failed"; message?: string };
};

function isAbort(error: unknown) {
    return axios.isCancel(error) || (error instanceof DOMException && error.name === "AbortError") || (error instanceof Error && (error.name === "AbortError" || (error as { code?: string }).code === "ABORT_ERR"));
}

/** 尽量展示上游原始报错：服务错误说明 > 纯文本响应 > 请求失败原因；都拿不到时才用错误码的固定文案。 */
export function toModelError(error: unknown, proxied?: ScriptHost["proxied"], apiKey?: string, lastReason?: string) {
    if (error instanceof ModelExecutionError || isAbort(error)) return error;
    if (axios.isAxiosError(error) && !error.response && error.code === "ERR_NETWORK" && error.config?.url && proxied?.(error.config.url)) return new ModelExecutionError("MODEL_PROXY");
    const response = axios.isAxiosError(error) ? error.response : error instanceof Error ? error.cause as { status?: number; data?: unknown } | undefined : undefined;
    const status = response?.status;
    const networkCode = axios.isAxiosError(error) ? error.code : undefined;
    console.warn("Model call failed", { status, code: networkCode, name: error instanceof Error ? error.name : "Error" });
    const message = error instanceof Error ? error.message : "";
    let code: ModelErrorCode = "MODEL_FAILED";
    if (Object.hasOwn(modelErrorMessages, message)) code = message as ModelErrorCode;
    else if (axios.isAxiosError(error) && error.response?.data?.error?.code === "invalid_api_key") code = "MODEL_INVALID_KEY";
    else if (status === 401 || status === 403) code = "MODEL_AUTH";
    else if (status === 429) code = "MODEL_LIMITED";
    else if (status === 404) code = "MODEL_NOT_FOUND";
    else if (status === 502 || (status !== undefined && status >= 520 && status <= 523)) code = "MODEL_BAD_GATEWAY";
    else if (status === 503) code = "MODEL_BUSY";
    else if (status === 408 || status === 504 || status === 524 || ["ECONNABORTED", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT", "UND_ERR_BODY_TIMEOUT"].includes(networkCode ?? "")) code = "MODEL_TIMEOUT";
    else if ((axios.isAxiosError(error) && !error.response) || ["ERR_NETWORK", "ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET"].includes(networkCode ?? "")) code = "MODEL_NETWORK";
    const reason = getModelErrorMessage(response?.data, apiKey);
    if (status === 402 && reason && /^Insufficient (account balance|key balance|credits)$/i.test(reason)) {
        return new ModelExecutionError("MODEL_FAILED", "CGER 可用余额不足，生成已拒绝。请检查账户余额和当前 Key 的限额。");
    }
    if (!reason && message === "TEXT_NETWORK_FAILED") code = "MODEL_NETWORK";
    if (!reason && message === "TEXT_PROXY_FAILED") code = "MODEL_PROXY";
    const fallback = !response && !axios.isAxiosError(error) && (code === "MODEL_FAILED" || code === "MODEL_RESULT_MISSING") ? lastReason : undefined;
    const http = status && status >= 400 && !reason ? "HTTP " + status + " · " + modelErrorMessages[code] : undefined;
    return new ModelExecutionError(code, reason ?? fallback ?? http);
}

export function assertCallScript(saved: SavedCallScripts, call: ModelRun["call"], capability: ModelCapability) {
    const custom = saved.scripts.find((item) => item.id === call.scriptId) ?? saved.pluginScripts.find((item) => item.id === call.scriptId);
    const script = custom ?? (saved.removedBuiltinIds.includes(call.scriptId) ? undefined : builtinCallScripts.find((item) => item.id === call.scriptId));
    if (!script || script.capability !== capability || script.source !== call.script) throw new ModelExecutionError("MODEL_CONFIG_MISSING");
}

/** 浏览器与本地服务共用的执行入口：校验调用方式、运行脚本、整理返回结果并映射错误码。 */
export async function executeModel<A extends ModelAction>(run: ModelRun & { action: A }, host: ScriptHost): Promise<ModelResults[A]> {
    const { action, signal } = run;
    const capability = (action === "video-query" ? "video" : action) as ModelCapability;
    signal?.throwIfAborted();
    if (action !== "video-query") assertCallScript(run.scripts, run.call, capability);
    const inputs = await run.inputs?.(signal);
    signal?.throwIfAborted();
    const onDelta = run.onDelta && ((text: string) => { signal?.throwIfAborted(); run.onDelta!(text); });
    let result: unknown;
    // Scripts may discard the provider's failure reason when normalizing the response.
    // Keep only a safe explanation for this call, never the model output or full response.
    let lastReason: string | undefined;
    try {
        result = await runScript({
            ...inputs,
            capability,
            script: run.call.script,
            // A lost POST response can cause a receipt GET before regular polling starts.
            cgerQuery: (capability === "video" && run.call.scriptId === "cger-video") ||
                (action === "image" && run.call.scriptId === "cger-image"),
            statusQuery: action === "video-query",
            config: run.config,
            prompt: run.prompt,
            options: run.options,
            signal,
            onDelta,
            onUpstream: run.onUpstream,
            onResponse(data) {
                lastReason = data && typeof data === "object" && !Array.isArray(data) ? getModelErrorMessage(data, run.config.apiKey) : undefined;
            },
            taskId: action === "video-query" ? run.taskId : undefined,
        }, host);
    } catch (error) {
        if (action === "video-query" && axios.isAxiosError(error) && error.response?.status === 200 && error.response.data?.error) {
            if (error.response.data.review_required) throw new ModelExecutionError("CGER_REVIEW_REQUIRED");
            return { status: "failed", message: getModelErrorMessage(error.response.data, run.config.apiKey) } as ModelResults[A];
        }
        throw toModelError(error, host.proxied, run.config.apiKey, lastReason);
    }
    signal?.throwIfAborted();
    try {
        return await normalizeResult(action, result, run, host, lastReason) as ModelResults[A];
    } catch (error) {
        if (error instanceof ModelExecutionError && error.code === "MODEL_RESULT_MISSING" && lastReason) throw new ModelExecutionError(error.code, lastReason);
        throw error;
    }
}

async function normalizeResult(action: ModelAction, result: unknown, run: ModelRun, host: ScriptHost, lastReason?: string): Promise<ModelResults[ModelAction]> {
    if (action === "image") return normalizePluginImages(result);
    if (action === "text") {
        if (typeof result !== "string" || !result) throw new ModelExecutionError("MODEL_RESULT_MISSING");
        run.onDelta?.(result);
        return result;
    }
    if (action === "audio") {
        try {
            return await audioPluginBlob(result, run.options!.format as string, host.toBlob);
        } catch (error) {
            run.signal?.throwIfAborted();
            throw error instanceof ModelExecutionError || isAbort(error) ? error : new ModelExecutionError("MODEL_RESULT_MISSING");
        }
    }
    if (action === "video") {
        if (result && typeof result === "object" && "id" in result) {
            if (typeof result.id !== "string" || !result.id) throw new ModelExecutionError("MODEL_RESULT_MISSING");
            return { id: result.id };
        }
        return { result: videoPluginResult(result) };
    }
    const state = result as { status?: string; result?: unknown };
    if (state?.status === "pending") return { status: "pending" };
    if (state?.status === "failed") return { status: "failed", message: getModelErrorMessage(state, run.config.apiKey) ?? lastReason };
    if (state?.status === "completed") return { status: "completed", result: videoPluginResult(state.result) };
    throw new ModelExecutionError("MODEL_RESULT_MISSING");
}
