// Session-only, bounded receipts. Never persist URLs, prompts or auth headers.
type Receipt = { digest: string; job?: string; status: string };
const checks = new Map<string, Receipt>();
const listeners = new Set<() => void>();

export function subscribeVideoCheck(fn: () => void) {
    listeners.add(fn);
    return () => { listeners.delete(fn); };
}

export function videoCheckStatus(id?: string) {
    const entry = id && checks.get(id);
    return entry ? entry.status + " · 请求摘要 " + entry.digest.slice(0, 16) : "";
}

export function recordVideoCheck(submission: string | undefined, job: string | undefined, expected: string | undefined, proof: unknown) {
    const id = submission || (job && Array.from(checks).find(([, value]) => value.job === job)?.[0]);
    if (!id) return;
    const old = checks.get(id);
    const digest = old?.digest || expected;
    if (!digest || !/^[0-9a-f]{64}$/.test(digest)) return;
    const data = proof as { sha256?: string; status?: string } | undefined;
    let status = old?.status || "已完成本地核对，未收到中转证明";
    if (proof === "local") status = "仅本地核对";
    else if (data && (data.sha256 !== digest || data.status === "failed")) status = "核验异常，请核对原单，勿重复提交";
    else if (data?.status === "verified") status = "中转出站参数与提交一致";
    else if (data?.status === "accepted") status = "中转已核对入站，尚未确认出站";
    if (old?.status === status && (!job || job === old.job)) return;
    checks.set(id, { digest, job: job || old?.job, status });
    if (checks.size > 200) checks.delete(checks.keys().next().value!);
    listeners.forEach(fn => fn());
}
