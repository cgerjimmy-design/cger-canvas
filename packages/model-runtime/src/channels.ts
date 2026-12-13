import axios from "axios";
import type { ModelListFormat } from "@infinite-canvas/shared/channels";
import { ModelExecutionError, modelErrorMessages } from "@infinite-canvas/shared/model-http";
import { getModelErrorMessage } from "./error-message.js";
import { buildModelApiUrl } from "./script.js";

export async function fetchChannelModels(baseUrl: string, apiKey: string, format: ModelListFormat, mapUrl: (url: string) => string, signal?: AbortSignal): Promise<string[]> {
    signal?.throwIfAborted();
    const base = baseUrl.trim().replace(/\/+$/, "");
    let address: URL;
    try { address = new URL(base); } catch {
        throw new ModelExecutionError("MODEL_LIST_CONNECTION", "渠道地址无效，请填写完整的 HTTPS 或 HTTP 地址。");
    }
    if (!/^https?:$/.test(address.protocol) || address.username || address.password || address.search || address.hash) {
        throw new ModelExecutionError("MODEL_LIST_CONNECTION", "渠道地址只允许 HTTP 或 HTTPS，请去掉账号、密码、查询参数和片段。");
    }
    if (!apiKey?.trim()) throw new ModelExecutionError("MODEL_LIST_AUTH", "此分组未填写 API Key，请先填写密钥。");
    if (/[\r\n]/.test(apiKey)) throw new ModelExecutionError("MODEL_LIST_AUTH", "密钥包含换行，请检查复制的内容。");
    const root = /\/v1(?:beta)?$/i.test(base) ? base : base + "/v1beta";
    const endpoint = format === "gemini" ? root + "/models" : buildModelApiUrl(base, "/models");
    const url = mapUrl(endpoint);
    try {
        const response = await axios.get(url, {
            headers: format === "gemini" ? { "x-goog-api-key": apiKey, "Content-Type": "application/json" } : { Authorization: "Bearer " + apiKey },
            signal, maxRedirects: 0,
        });
        const data = response.data;
        if (data?.error || data?.success === false || data?.status === "failed" || /^[45]\d\d$/.test(String(data?.code))) throw new axios.AxiosError("Model list failed", undefined, response.config, response.request, response);
        const items: unknown = format === "gemini" ? data?.models : data?.data;
        const invalid = () => {
            const reason = getModelErrorMessage(data, apiKey);
            if (typeof data === "string" && data.trimStart().startsWith("<")) return "收到网页而非模型列表，请检查是否填成了网站首页或登录页。";
            return reason || "响应不是有效的 " + (format === "gemini" ? "Gemini" : "OpenAI") + " 模型列表，请检查接口地址和列表格式。";
        };
        if (!Array.isArray(items)) throw new ModelExecutionError("MODEL_LIST_FAILED", invalid());
        return items.map(item => {
            const id = format === "gemini" ? item?.name : item?.id;
            const name = typeof id === "string" ? id.trim() : "";
            const model = format === "gemini" ? name.replace(/^models\//, "") : name;
            if (!model.trim()) throw new ModelExecutionError("MODEL_LIST_FAILED", invalid());
            return model;
        }).sort((a, b) => a.localeCompare(b));
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ModelExecutionError || axios.isCancel(error)) throw error;
        if (!axios.isAxiosError(error)) throw new ModelExecutionError("MODEL_LIST_CONNECTION");
        const status = error.response?.status;
        const data = error.response?.data;
        const reason = getModelErrorMessage(data, apiKey);
        const prefix = status && status >= 300 ? "HTTP " + status + " · " : "";
        const describe = (hint: string) => prefix + hint + (reason ? " · " + reason : "");
        if (status === 401 || data?.error?.code === "invalid_api_key") throw new ModelExecutionError("MODEL_LIST_AUTH", describe("密钥认证未通过，请检查是否填错、过期或已停用。"));
        if (status === 403) throw new ModelExecutionError("MODEL_LIST_AUTH", describe(/IP denied/i.test(reason ?? "") ? "当前 IP 不在密钥允许范围内。" : "服务拒绝访问模型列表，请核对密钥权限。"));
        if (status === 402) throw new ModelExecutionError("MODEL_LIST_FAILED", describe("服务要求付费，请核对账户额度。"));
        if (status === 404 || status === 405) throw new ModelExecutionError("MODEL_LIST_FAILED", describe("模型列表接口不存在或不支持查询，请核对地址和列表格式。"));
        if (status === 429) throw new ModelExecutionError("MODEL_LIST_LIMITED", describe(modelErrorMessages.MODEL_LIST_LIMITED));
        if (status) throw new ModelExecutionError("MODEL_LIST_FAILED", describe(status >= 500 ? "服务端或网关出错。" : "模型列表查询未成功。"));
        if (typeof navigator !== "undefined" && navigator.onLine === false) throw new ModelExecutionError("MODEL_LIST_CONNECTION", "设备当前离线，请恢复网络后重试。");
        const hints: Record<string, string> = {
            ECONNREFUSED: "目标拒绝连接，请检查端口与服务是否启动。",
            ENOTFOUND: "域名解析失败，请检查服务地址。",
            ECONNABORTED: "模型列表请求超时或中止。",
            ETIMEDOUT: "连接模型服务超时。",
            CERT_HAS_EXPIRED: "服务的 HTTPS 证书已过期。",
        };
        if (error.code && Object.hasOwn(hints, error.code)) throw new ModelExecutionError("MODEL_LIST_CONNECTION", hints[error.code]);
        if (url !== endpoint) throw new ModelExecutionError("MODEL_PROXY");
        throw new ModelExecutionError("MODEL_LIST_CONNECTION", "未收到 HTTP 响应，无法确定原因。请检查网络、域名、证书和跨域访问设置。");
    }
}
