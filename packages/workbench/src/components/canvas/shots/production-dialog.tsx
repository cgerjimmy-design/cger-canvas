import { useCallback, useState } from "react";
import { CanvasDialog } from "../canvas-dialog";
import type { Ask, Choice } from "./production-generation";

type Prompt = { title: string; finish: (choice: Choice) => void };

export function useProductionDialog() {
    const [prompts, setPrompts] = useState<Prompt[]>([]);
    const ask = useCallback<Ask>((title, signal) => new Promise(resolve => {
        if (signal.aborted) return resolve("cancel");
        const cancel = () => item.finish("cancel");
        const item: Prompt = { title, finish: choice => {
            signal.removeEventListener("abort", cancel);
            setPrompts(current => current.filter(p => p !== item));
            resolve(choice);
        } };
        signal.addEventListener("abort", cancel, { once: true });
        setPrompts(current => [...current, item]);
    }), []);
    const active = prompts[0];
    const productionDialog = active && <CanvasDialog open width={500} title="已有相同输入的成功结果"
        description="本地已核对正文、参考顺序、文件内容、模型、线路和参数。复用会新建版本，保留原片。继续生成可能再次扣费。"
        onClose={() => active.finish("cancel")}>
        <div className="sb-panel mt-4">
            <p className="break-all">{active.title}</p>
            <div className="sb-row mt-4 flex-wrap justify-end">
                <button type="button" data-cancel onClick={() => active.finish("cancel")}>取消</button>
                <button type="button" onClick={() => active.finish("generate")}>仍要生成</button>
                <button type="button" className="primary" onClick={() => active.finish("reuse")}>复用为新版本</button>
            </div>
        </div>
    </CanvasDialog>;
    return { ask, productionDialog };
}
