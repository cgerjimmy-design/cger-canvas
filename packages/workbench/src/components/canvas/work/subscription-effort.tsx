import { useState } from "react";
import type { Catalog } from "./bridge";

const labels: Record<string, string> = {
    none: "关闭",
    thinking: "开启",
    default: "默认",
    minimal: "最低",
    low: "低",
    medium: "中",
    high: "高",
    xhigh: "超高",
    max: "最高",
    ultra: "Ultra",
    persistent: "持续",
};

export function useSubscriptionEffort(provider: string, model?: Catalog["models"][number]) {
    const [choices, set] = useState<Record<string, string>>({});
    const key = provider + "/" + model?.id;
    const options = model?.efforts || [];
    const current = choices[key];
    const value = options.includes(current)
        ? current
        : model?.defaultEffort && options.includes(model.defaultEffort)
          ? model.defaultEffort
          : options[0];
    const control = options.length ? (
        <label className="inline-flex min-w-0 items-center gap-1 px-1 text-xs">
            <span className="shrink-0 opacity-75">思考强度</span>
            <select
                aria-label="思考强度"
                className="min-w-0 rounded-md bg-transparent px-1 py-1 font-medium hover:bg-muted"
                value={value}
                onChange={(event) => {
                    const next = event.currentTarget.value;
                    set((old) => ({ ...old, [key]: next }));
                }}
            >
                {options.map((level) => (
                    <option key={level} value={level}>
                        {Object.hasOwn(labels, level) ? labels[level] : level}
                    </option>
                ))}
            </select>
        </label>
    ) : null;
    return { value, control };
}
