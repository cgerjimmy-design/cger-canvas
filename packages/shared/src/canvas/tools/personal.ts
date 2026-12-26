import { z } from "zod";
import { toolInputSchemas as original } from "./schemas.js";

export const mediaTypes = new Map(
    Object.entries({
        png: "image/png",
        jpg: "image/jpeg",
        jpeg: "image/jpeg",
        webp: "image/webp",
        gif: "image/gif",
        mp4: "video/mp4",
        mov: "video/quicktime",
        webm: "video/webm",
        mp3: "audio/mpeg",
        wav: "audio/wav",
        m4a: "audio/mp4",
        ogg: "audio/ogg",
        aac: "audio/aac",
        flac: "audio/flac",
    }),
);

const id = z.string().trim().min(1).max(160);
const token = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);
const project = { projectId: id };
const change = { ...project, commandId: token, expectedViewVersion: id.optional() };
const edit = { ...change, preview: z.boolean().optional() };
const title = z.string().trim().min(1).max(160);
const point = z.object({ x: z.number().finite(), y: z.number().finite() }).strict();
const mode = z.enum(["text", "image", "video", "audio"]);
const kind = z.enum(["text", "image", "video", "audio", "group"]);
const list = z.array(id).min(1).max(100);
const prompt = z.string().max(60000);
const metadata = z
    .object({
        content: prompt.optional(),
        prompt: prompt.optional(),
        model: id.optional(),
        size: id.optional(),
        count: z.number().int().min(1).max(15).optional(),
        textCount: z.number().int().min(1).max(15).optional(),
        seconds: z
            .string()
            .regex(/^([4-9]|[1-3][0-9]|4[0-5])$/)
            .optional(),
        quality: id.optional(),
        vquality: id.optional(),
        generateAudio: z.enum(["true", "false"]).optional(),
        watermark: z.enum(["true", "false"]).optional(),
        videoPromptPolicy: z.enum(["locked", "linked", "selected", "saved"]).optional(),
        videoMode: z.enum(["frames", "reference"]).optional(),
        audioVoice: id.optional(),
        audioFormat: id.optional(),
        audioSpeed: id.optional(),
        audioInstructions: prompt.optional(),
        background: id.optional(),
    })
    .strict();
const attrs = {
    title: title.optional(),
    position: point.optional(),
    width: z.number().positive().max(50000).optional(),
    height: z.number().positive().max(50000).optional(),
    metadata: metadata.optional(),
};
const node = { nodeType: kind, id: token.optional(), ...attrs };
const update = { id, patch: z.object(attrs).strict() };
const edge = { id: token.optional(), fromNodeId: id, toNodeId: id };
const group = { ids: list, id: token.optional(), title: title.optional() };
const move = {
    items: z
        .array(z.object({ id, dx: z.number().optional(), dy: z.number().optional(), x: z.number().optional(), y: z.number().optional() }).strict())
        .min(1)
        .max(200),
};
const ops = z
    .array(
        z.discriminatedUnion("type", [
            z.object({ type: z.literal("add_node"), ...node }).strict(),
            z.object({ type: z.literal("update_node"), ...update }).strict(),
            z.object({ type: z.literal("delete_node"), ids: list }).strict(),
            z.object({ type: z.literal("connect_nodes"), ...edge }).strict(),
            z.object({ type: z.literal("delete_connections"), ids: list }).strict(),
            z.object({ type: z.literal("group_nodes"), ...group }).strict(),
            z.object({ type: z.literal("ungroup_nodes"), ids: list }).strict(),
            z.object({ type: z.literal("set_group_members"), groupId: id, nodeIds: z.array(id).max(100) }).strict(),
            z.object({ type: z.literal("move_nodes"), ...move }).strict(),
            z.object({ type: z.literal("select_nodes"), ids: z.array(id).max(200) }).strict(),
            z.object({ type: z.literal("set_viewport"), viewport: point.extend({ k: z.number().min(0.05).max(8) }) }).strict(),
        ]),
    )
    .min(1)
    .max(200);
const target = { nodeIds: list.optional(), groupId: id.optional() };
const run = { ...project, runRequestId: token, expectedViewVersion: id };
const options = { keyword: z.string().optional(), offset: z.number().int().min(0).optional(), limit: z.number().int().min(1).max(200).optional() };
const shot = z
    .object({
        title: title.optional(),
        text: prompt.min(1),
        imagePrompt: prompt.optional(),
        videoPrompt: prompt.optional(),
        seconds: z.number().int().min(4).max(45).optional(),
        references: z.array(id).max(30).optional(),
    })
    .strict();
type Description = { description: string; schema: z.AnyZodObject; read: boolean };
export const catalog: Record<string, Description> = Object.create(null);
function tool(name: string, description: string, shape: z.ZodRawShape, read = true) {
    catalog[name] = { description, schema: z.object(shape).strict(), read };
}
tool("canvas_capabilities", "当前工具、版本、已连接画布和转交媒体目录。首次连接先调用。", {});
tool("canvas_project_list", "列出本机个人画布。返回 projectId 和当前项目，不切换。", options);
tool("canvas_project_create", "新建并打开独立画布。同一 commandId 重放只返回原回执。", { commandId: token, title }, false);
tool("canvas_project_use", "打开指定的已有画布，返回实时版本。", project, false);
tool("canvas_project_update", "改名当前画布。", { ...change, title }, false);
tool("canvas_project_unuse", "保存并回到画布库。", project, false);
tool("canvas_query", "按类型、文字、选区或组分页读取画布。后续操作携带 projectId 和 viewVersion。", {
    projectId: id.optional(),
    ...original.canvas_get_state.shape,
});
const batchRead = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("query"), ...original.canvas_get_state.shape,
        ids: z.array(id).max(200).optional(), keyword: z.string().max(1024).optional(),
    }).strict(),
    z.object({ kind: z.literal("nodes"), ids: z.array(id).min(1).max(50) }).strict(),
    z.object({ kind: z.literal("edges"), ...options, keyword: z.string().max(1024).optional(), nodeId: id.optional() }).strict(),
    z.object({ kind: z.literal("group"), groupId: id }).strict(),
]);
export type BatchRead = z.infer<typeof batchRead>;
tool("canvas_read_batch", "在一个项目的同一快照上一次读取 1 至 12 项，按输入顺序返回。query 读概览，nodes 按 ids 读详情，edges 查连线，group 按 groupId 查成员。只读，无模型调用。", {
    ...project, expectedViewVersion: id.optional(), reads: z.array(batchRead).min(1).max(12),
});
tool("canvas_node_list", "分页列出节点。", { ...project, ...original.canvas_get_state.shape });
tool("canvas_node_get", "按 ID 获取节点完整文字、提示词、参数和分组。", { ...project, ids: z.array(id).min(1).max(50) });
tool("canvas_edge_list", "列出输入和输出连线，可指定 nodeId。", { ...project, nodeId: id.optional(), ...options });
tool("canvas_edge_get", "根据 ID 读取指定连线。", { ...project, id });
tool("canvas_group_list", "列出所有组和成员。", { ...project, ...options });
tool("canvas_group_get", "查询指定分组的成员和参数。", { ...project, groupId: id });
export const proposalSchema = z.object({
    changes: z.array(z.object({
        id, field: z.enum(["title","prompt","content"]),
        before: prompt, after: prompt.min(1),
    }).strict()).min(1).max(200),
}).strict();
tool("canvas_propose_edits", "提交镜头改稿草稿，逐项传 id、field、before 原文、after 新文。只送到分镜表的制作工作单，必须由人查看差异并应用，绝不发起生成。", {
    ...project, commandId: token, expectedViewVersion: id, ...proposalSchema.shape,
}, false);
tool("canvas_preview", "预演最多 200 条原子编辑，含实际布局和删除清单。不生成。审阅后用同一 commandId 调 canvas_apply。", { ...change, ops });
tool("canvas_apply", "提交已预演的 commandId，校验画布版本。重复调用返回回执。", { ...project, commandId: token }, false);
tool("canvas_graph_actions", "批量编辑。preview=true 预演；删除或断线自动进入预演。生成须另用 canvas_run。", { ...edit, ops }, false);
tool("canvas_command_get", "查预演、执行或未知结果，失败不自动重放。", { commandId: token });
tool("canvas_node_create", "新建单节点。文本用 metadata.content，生成提示词用 metadata.prompt，模型用查询返回的 ID。", { ...edit, ...node }, false);
tool("canvas_node_update", "更新标题、位置、尺寸或生成参数和提示词。", { ...edit, ...update }, false);
tool("canvas_node_delete", "预演删除，必须用 canvas_apply 单独提交。", { ...change, ids: list }, false);
tool("canvas_edge_connect", "连接两个节点，按连线顺序向目标提供参考。", { ...edit, ...edge }, false);
tool("canvas_edge_disconnect", "预演断开指定连线，随后用 canvas_apply 提交。", { ...change, ids: list }, false);
tool("canvas_group_create", "将节点建为真实组，移动时保持相对位置。", { ...edit, ...group }, false);
tool("canvas_group_update", "替换分组成员、标题。", { ...edit, groupId: id, nodeIds: z.array(id).max(100), title: title.optional() }, false);
tool("canvas_group_move", "绝对定位组，成员随组同步移动。", { ...edit, groupId: id, position: point }, false);
tool("canvas_group_disband", "解散指定组，保留成员。", { ...edit, groupId: id }, false);
tool("canvas_move", "批量移动节点及组。", { ...edit, ...move }, false);
tool("canvas_undo", "撤销当前版本的上一步文档编辑。", { ...change, expectedViewVersion: id }, false);
tool("canvas_redo", "重做当前版本的下一步文档编辑。", { ...change, expectedViewVersion: id }, false);
tool("canvas_audit", "检查循环、空参考、缺少提示词、不可用的生成配置、重复镜名及无连接节点。", project);
tool(
    "canvas_script_content_save",
    "用真实文本节点保存或更新剧本。",
    { ...edit, nodeId: id.optional(), content: prompt.min(1), title: title.optional() },
    false,
);
tool("canvas_script_content_get", "读取指定剧本文本或列出剧本文本节点。", { ...project, nodeId: id.optional() });
tool(
    "canvas_script_storyboard",
    "一次创建分镜，按镜头排版、分组并连线。可复用角色或场景参考。默认预演，不调用模型。",
    {
        ...edit,
        shots: z.array(shot).min(1).max(30),
        ratio: z.enum(["9:16", "16:9", "1:1"]).optional(),
        imageModel: id.optional(),
        videoModel: id.optional(),
        origin: point.optional(),
    },
    false,
);
tool("canvas_model_search", "搜索已配置的模型、可用性和默认路线，不返回密钥。", { capability: mode.optional(), keyword: z.string().optional() });
tool("canvas_model_get", "读取已配置模型的用途和 CGER 当前定价信息，不能确认时标记未知。", { id });
tool("canvas_account", "仅查询指定 CGER 分组的可用余额，多个分组时需指定 groupId。", { groupId: id.optional() });
tool("canvas_estimate", "按节点或组预估，明确区分费用未知项，不提交生成。", { ...project, ...target });
tool("canvas_node_estimate", "检查单节点运行条件和预估费用。", { ...project, nodeId: id });
tool("canvas_group_estimate", "按依赖顺序估算组内待生成节点。", { ...project, groupId: id });
tool(
    "canvas_run",
    "按依赖运行选中节点或组。先估算并获用户授权。在画布内确认才会向模型提交。原请求号查单，禁止自动重发。",
    { ...run, ...target },
    false,
);
tool("canvas_node_run", "单节点生成，须先经用户同意。", { ...run, nodeId: id }, false);
tool("canvas_group_run", "按拓扑顺序执行分组，前序失败时停止。须先经用户同意。", { ...run, groupId: id }, false);
tool("canvas_runs_query", "当前画布的任务记录及状态。", { ...project, ...options });
tool("canvas_run_request_get", "按原始请求号查询执行记录。", { ...project, runRequestId: token });
tool("canvas_task_get", "读取当前画布节点的实际生成状态。", { ...project, nodeIds: list.optional() });
tool("canvas_cancel", "请求停止本机任务及余下步骤，不能保证上游终止或退款。", { ...project, runRequestId: token }, false);
tool("canvas_operation_resume", "只继续已确认从未提交的余下节点。状态未知时不重发，需新 runRequestId。", { ...run, previousRunId: token }, false);
tool("canvas_results", "读取生成结果、媒体标识和状态。", { ...project, ids: z.array(id).min(1).max(50).optional() });
tool("canvas_node_outputs", "列出单节点的输出与下载选项。", { ...project, nodeId: id });
tool(
    "canvas_media_upload",
    "从 inbox 分块导入素材，保持原比例。只接受文件名。返回 transferring 后按 commandId 调 canvas_command_get，等到 applied 再使用新节点。",
    { ...change, filename: id, title: title.optional(), position: point.optional() },
    false,
);
tool(
    "canvas_media_download",
    "分块导出节点原件到 outbox。按返回的 commandId 调 canvas_command_get，直到 applied 取得路径。",
    { ...project, nodeId: id, commandId: token.optional() },
    false,
);
tool("canvas_media_status", "检查节点本机媒体是否可用，不取外部 URL。", { ...project, nodeId: id });
for (const name of ["canvas_view_image", "canvas_list_references", "canvas_insert_media", "assets_list", "prompts_search"] as const) {
    const desc = {
        canvas_view_image: "查看当前画布节点的图片预览。",
        canvas_list_references: "列出当前项目参考图。",
        canvas_insert_media: "将已有资产或聊天参考图插入当前画布。",
        assets_list: "查本机资产库。",
        prompts_search: "查本机提示词库。",
    };
    tool(
        name,
        desc[name],
        {
            ...project,
            ...(name === "canvas_view_image" ? { nodeId: id } : original[name].shape),
            ...(name === "canvas_insert_media" ? { commandId: token } : {}),
        },
        name !== "canvas_insert_media",
    );
}
export function parsePersonal(name: string, args: unknown) {
    if (!catalog[name]) throw Error("UNKNOWN_TOOL");
    return catalog[name].schema.parse(args ?? {});
}
