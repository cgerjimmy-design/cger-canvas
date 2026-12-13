// Only inspect documented error fields. Never print an entire provider response or request.
const reasons = ["error", "errors", "failure", "fail_reason", "failure_reason", "failReason", "failureReason", "error_message", "error_msg", "errorMessage", "error_description", "task_status_msg", "reason", "detail", "details", "blockReason", "cause", "message", "msg", "status_msg"];
const envelopes = ["data", "output", "base_resp", "promptFeedback", "response"];
const generic = /^(?:(?:task|request|generation|model|video|image) )?(?:success(?:ful)?|succeed(?:ed)?|completed|ok|error|failed|failure|成功|失败|生成失败|任务失败|请求失败|处理失败|请求成功)[.!。！]?$/i;

function safeMessage(value: string, key?: string) {
    let text = value.trim();
    if (!text || text.startsWith("<") || /^(?:\{|\[\{)|<html\b|<script\b|traceback \(most recent/i.test(text)) return;
    if (key?.trim()) text = text.replaceAll(key.trim(), "[密钥已隐藏]");
    text = text.split(/\n\s*(?:at |File ")/)[0]
        .replace(/(?:https?|file|data|blob):[^\s"'<>，。]+/gi, "[链接已隐藏]")
        .replace(/(?:[a-z]:\\|\/(?:Users|home|private|var|tmp|root|opt|etc)\/)[^\s"']+/gi, "[路径已隐藏]")
        .replace(/\b(?:bearer|basic)\s+[a-z\d._~+\/=-]+/gi, "[认证已隐藏]")
        .replace(/\b(?:api[_-]?key|authorization|secret|password|access[_-]?token|token|signature)\s*["']?\s*[:=]\s*["']?[^"'\s,;]+/gi, "[密钥已隐藏]")
        .replace(/\b(?:sk-|AIza|AKIA|eyJ)[a-z\d._-]+/gi, "[密钥已隐藏]")
        .replace(/\b[a-z\d_-]{40,}\b/gi, "[已隐藏]")
        .replace(/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]+/g, " ").trim();
    return text && !generic.test(text) ? text.slice(0, 600) : undefined;
}

export function getModelErrorMessage(data: unknown, key?: string): string | undefined {
    let code: string | undefined;
    const seen = new Set<object>();
    function read(value: unknown, depth: number, allowText: boolean): string | undefined {
        if (depth > 6) return;
        if (typeof value === "string") return allowText ? safeMessage(value, key) : undefined;
        if (!value || typeof value !== "object" || seen.has(value) || seen.size >= 40) return;
        seen.add(value);
        if (Array.isArray(value)) {
            for (const entry of value.slice(0, 10)) {
                const text = read(entry, depth + 1, allowText);
                if (text) return text;
            }
            return;
        }
        const obj = value as Record<string, unknown>;
        for (const name of reasons) {
            const text = read(obj[name], depth + 1, true);
            if (text) return text;
        }
        for (const name of envelopes) {
            const text = read(obj[name], depth + 1, false);
            if (text) return text;
        }
        const id = obj.error_code ?? obj.code ?? obj.status_code;
        if (!code && (typeof id === "string" || typeof id === "number") && !/^(?:0|200|ok|success)$/i.test(String(id))) code = safeMessage(String(id), key);
    }
    return read(data, 0, true) ?? (code ? "服务错误码 " + code : undefined);
}
