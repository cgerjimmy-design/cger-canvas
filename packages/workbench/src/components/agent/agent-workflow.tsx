import { Check, RotateCcw } from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Switch } from "@infinite-canvas/plugin-sdk/ui/switch";
import { builtInStudio, studioSections, type StudioPreferences } from "@workbench/lib/agent/studio-workflow";
import { loadWorkflow, saveWorkflow, useAgentWorkflow } from "@workbench/stores/use-agent-workflow";

export function AgentWorkflow() {
    const { index, saved, draft, state, message } = useAgentWorkflow();
    const { id, title, text } = studioSections[index];
    const current = draft ?? saved;
    const value = current.edits[id] ?? text;
    const changed = Object.keys(current.edits).length;
    const saving = state === "saving";
    function update(next?: StudioPreferences) {
        const dirty = next && (saved.enabled !== next.enabled || studioSections.some(({ id }) => saved.edits[id] !== next.edits[id]));
        useAgentWorkflow.setState({ draft: dirty ? next : undefined, message: "" });
    }
    function edit(content: string) {
        const edits = { ...current.edits };
        if (content === text) delete edits[id];
        else edits[id] = content;
        update({ ...current, edits });
    }
    if (state === "loading") return <p className="p-5 text-sm">正在读取工作流…</p>;
    if (state === "error")
        return (
            <div className="space-y-3 p-5 text-sm">
                <p role="alert">{message}</p>
                <Button size="sm" variant="outline" onClick={() => void loadWorkflow()}>
                    重新读取
                </Button>
            </div>
        );
    return (
        <div className="flex min-h-0 flex-1 flex-col text-sm" data-studio-workflow="">
            <div className="min-h-0 flex-1 space-y-5 overflow-y-auto overscroll-contain p-5">
                <div className="flex items-center justify-between gap-3">
                    <div>
                        <h3 className="text-base font-semibold">ZY Studio</h3>
                        <p className="mt-1 text-xs opacity-70">影视工作流 · {changed ? "已调整 " + changed + " 项" : "作者默认版"}</p>
                    </div>
                    <label className="flex shrink-0 items-center gap-2 text-xs">
                        {current.enabled ? "已开启" : "已关闭"}
                        <Switch
                            aria-label="启用 ZY Studio 工作流"
                            checked={current.enabled}
                            disabled={saving}
                            onCheckedChange={(enabled) => update({ ...current, enabled })}
                        />
                    </label>
                </div>
                <p className="text-xs leading-5 opacity-75">按任务选用 11 个制作环节。可以补充个人习惯，也可以直接修改每个环节的规则。</p>
                <div className="space-y-2">
                    <label htmlFor="studio-section" className="text-xs font-medium">
                        编辑内容
                    </label>
                    <select
                        id="studio-section"
                        value={index}
                        onChange={(e) => useAgentWorkflow.setState({ index: Number(e.target.value) })}
                        className="block h-9 w-full min-w-0 rounded-lg border border-current/20 bg-transparent px-2 text-sm"
                    >
                        {studioSections.map((section, i) => (
                            <option key={section.id} value={i}>
                                {i >= 2 && i <= 12 ? String(i - 1).padStart(2, "0") + "  " : ""}
                                {section.title}
                                {current.edits[section.id] !== undefined ? " · 已修改" : ""}
                            </option>
                        ))}
                    </select>
                    <textarea
                        key={id}
                        aria-label={title + "规则"}
                        value={value}
                        onChange={(e) => edit(e.target.value)}
                        placeholder={id === "personal" ? "写下你希望 Agent 遵守的创作偏好…" : "留空可停用这一项规则"}
                        spellCheck={false}
                        readOnly={saving}
                        className="block min-h-36 w-full resize-y rounded-xl border border-current/20 bg-black/[.035] p-3 text-sm leading-6 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-blue-500 dark:bg-white/[.045]"
                        style={{ height: "clamp(180px, 34dvh, 420px)" }}
                        onKeyDown={(e) => {
                            if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                                e.preventDefault();
                                void saveWorkflow();
                            }
                        }}
                    />
                    <div className="flex items-center justify-between gap-2 text-xs">
                        <span className="opacity-65">{value.length} 字</span>
                        <button
                            type="button"
                            className="inline-flex items-center gap-1 hover:underline disabled:opacity-40"
                            disabled={saving || value === text}
                            onClick={() => edit(text)}
                        >
                            <RotateCcw className="size-3.5" />
                            恢复本项
                        </button>
                    </div>
                </div>
                <div className="space-y-1 text-xs leading-5 opacity-75">
                    <p>修改仅保存在本机，所有画布共用。未改动的内容随版本更新。</p>
                    <p>
                        启用后，规则随 Agent
                        文字和语音对话发送给所选模型，也会复制到桌面转交任务中。按量计费时会增加输入用量，请勿填写密钥。
                    </p>
                    <p>直接生图和视频节点保留原提示词。工作流不授予额外工具或文件权限。</p>
                </div>
            </div>
            <div className="space-y-2 border-t border-current/10 px-4 py-3">
                <p role="status" className="text-xs leading-5 opacity-80">
                    {message ||
                        (saving
                            ? "正在保存…"
                            : draft
                              ? "修改尚未保存，聊天仍使用上次设置。"
                              : saved.enabled
                                ? "已启用 · 按当前规则执行"
                                : "工作流已关闭")}
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                    <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        disabled={saving || (!changed && current.enabled)}
                        onClick={() => {
                            if (draft && changed && !window.confirm("恢复默认会清除未保存的修改。继续吗？")) return;
                            update(builtInStudio);
                        }}
                    >
                        恢复默认
                    </Button>
                    <div className="flex gap-2">
                        {draft && (
                            <Button type="button" size="sm" variant="outline" disabled={saving} onClick={() => update()}>
                                撤销修改
                            </Button>
                        )}
                        <Button type="button" size="sm" disabled={!draft || saving} onClick={() => void saveWorkflow()}>
                            <Check className="size-4" />
                            保存修改
                        </Button>
                    </div>
                </div>
            </div>
        </div>
    );
}
