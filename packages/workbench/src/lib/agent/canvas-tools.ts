import { readerFor } from "./canvas-read-index";
import { nanoid } from "nanoid";
import { proposalSchema } from "@infinite-canvas/shared/canvas/tools/personal";
import { tool, zodSchema, type ToolSet } from "ai";
import { useAgentStore } from "@workbench/stores/use-agent-store";
import { buildCanvasToolRequest } from "@infinite-canvas/shared/canvas/tools/operations";
import { compactCanvasState, readCanvasNodes, summarizeCanvasChanges, parseToolInput } from "@infinite-canvas/shared/canvas/tools/tools";
import { toolDescriptions, toolInputSchemas, toolNames, type ToolName } from "@infinite-canvas/shared/canvas/tools/schemas";
import { canvasToolError } from "@infinite-canvas/shared/canvas/tools/errors";
import type { CanvasAgentOp } from "@infinite-canvas/shared/canvas/tools/types";
import { isSiteTool, readViewImage, runSiteTool } from "./agent-site-tools";
import { discoverAgentTools } from "./plugin-tools";
import { pluginProjectBinding } from "@workbench/lib/plugins/runtime";

export async function executeCanvasTool(name: ToolName, input: unknown, projectId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const context = useAgentStore.getState().canvasContext;
    if (context?.snapshot.projectId !== projectId) throw new Error("CANVAS_CHANGED");
    const args = parseToolInput(name, input) as Record<string, unknown>;
    const { snapshot } = context;
    if (name === "canvas_get_state") return compactCanvasState(snapshot, args, readerFor(context.session ?? context, snapshot));
    if (name === "canvas_get_nodes") return readCanvasNodes(snapshot, (args as { ids: string[] }).ids, readerFor(context.session ?? context, snapshot));
    if (isSiteTool(name)) return runSiteTool(name, args, { canvasSnapshot: snapshot, signal });
    const request = buildCanvasToolRequest(name, args, snapshot, nanoid);
    const ops = request.input.ops as CanvasAgentOp[];
    const next = await context.applyOps(ops);
    signal?.throwIfAborted();
    if (useAgentStore.getState().canvasContext?.applyOps !== context.applyOps) throw new Error("CANVAS_CHANGED");
    useAgentStore.getState().setCanvasContext({ ...context, snapshot: next });
    return summarizeCanvasChanges(snapshot, next, ops);
}

export async function createCanvasTools(projectId: string, signal?: AbortSignal): Promise<ToolSet> {
    const builtins = Object.fromEntries(toolNames.map((name) => [name, tool({
        description: toolDescriptions[name],
        inputSchema: zodSchema(toolInputSchemas[name]),
        ...(name === "canvas_view_image" && {
            toModelOutput: async ({ output }: { output: unknown }) => {
                const { ok, result } = output as { ok: boolean; result?: { storageKey: string } };
                if (!ok || !result) return { type: "json" as const, value: output as never };
                const image = await readViewImage(result.storageKey);
                return { type: "content" as const, value: [{ type: "file" as const, mediaType: image.mimeType, data: { type: "data" as const, data: image.data } }] };
            },
        }),
        execute: async (input, { abortSignal }) => {
            try {
                return { ok: true, result: await executeCanvasTool(name, input, projectId, abortSignal) };
            } catch (error) {
                return { ok: false, error: canvasToolError(error) };
            }
        },
    })]));
    const plugins = await discoverAgentTools(pluginProjectBinding?.projectId === projectId ? projectId : undefined, signal);
    const propose = tool({
        description: "用户要求批量改镜头时优先使用。逐项传 id、field、before 原文、after 新文，仅生成待审草稿。用户在分镜表的制作工作单里确认后才修改。禁止用生成工具替代。",
        inputSchema: zodSchema(proposalSchema),
        execute: async ({ changes }, { abortSignal }) => {
            try {
                const session = useAgentStore.getState().canvasContext?.session;
                if (!session || session.projectId !== projectId) throw Error("CANVAS_CHANGED");
                const revision = session.getSnapshot().revision;
                const { storeDraft } = await import("@workbench/components/canvas/shots/production-edits");
                const guard = () => {
                    abortSignal?.throwIfAborted();
                    signal?.throwIfAborted();
                    if (useAgentStore.getState().canvasContext?.session !== session || session.getSnapshot().revision !== revision)
                        throw Error("CANVAS_CHANGED");
                };
                const draft = await storeDraft(session, changes, nanoid(), "AI", guard);
                return { ok: true, result: { status: "draft", count: draft.changes.length, review: "分镜表 → 制作工作单 → AI 批改" } };
            } catch (error) { return { ok: false, error: canvasToolError(error) }; }
        },
    });
    return { ...builtins, canvas_propose_edits: propose, ...Object.fromEntries(plugins.map(({ descriptor, inputSchema, execute }) => [descriptor.name, tool({
        description: descriptor.description, inputSchema: zodSchema(inputSchema),
        execute: async (input, { abortSignal }) => {
            try { return { ok: true, result: await execute(input, abortSignal) }; }
            catch (error) { return { ok: false, error: canvasToolError(error) }; }
        },
    })])) };
}
