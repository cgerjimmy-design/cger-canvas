import type { CanvasNodeData, CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import type { CostShot } from "./production-cost-data";
import { lockedIds } from "./production-lock";

type Graph = Pick<CanvasSessionSnapshot, "projectId" | "nodes" | "connections">;
type Stage = "queued" | "check" | "download" | "error" | "ready" | "draft" | "adopted" | "missing";
type SheetItem = {
    shot: CostShot; video: CanvasNodeData; image?: CanvasNodeData; text?: CanvasNodeData;
    available: boolean; locked: boolean; adopted: boolean; state: Stage;
};
export const stateText: Record<Stage,string> = {
    queued: "处理中", check: "待核原单", download: "待补下载", error: "待处理",
    ready: "待选用", draft: "待制作", adopted: "已采用", missing: "原件缺失",
};
export function uncertain(n: CanvasNodeData) {
    const m=n.metadata;
    return !!(m?.webVideoTask || m?.webVideoSubmissionId || m?.tasks?.length || m?.status==="loading" ||
        (m?.status==="error" && (m.cgerRecoveryId || /未取得视频任务编号|请先到 CGER 核对订单状态|CGER 视频订单待核对/.test(m.errorDetails??""))));
}
export function episodeOf(n?:CanvasNodeData) {
    const d=n?.metadata?.drama as {episode?:unknown}|undefined;
    return n?.metadata?.productionEpisode?.trim() || (typeof d?.episode==="string" && d.episode.trim()) || "未分集";
}
export function familyId(n:CanvasNodeData) {
    return n.metadata?.versionOf || n.id;
}
function state(n:CanvasNodeData, adopted:boolean, local?:boolean):Stage {
    const m=n.metadata;
    if(m?.status==="loading") return "queued";
    if(uncertain(n)) return m?.webVideoTask && /下载|本机空间|空间不足/.test(m.errorDetails??"") ? "download" : "check";
    if(m?.status==="error") return "error";
    if (m?.storageKey) return local===false?"missing":adopted?"adopted":"ready";
    if (m?.status==="success") return /^https:\/\//.test(m.content??"")?"download":"missing";
    return "draft";
}
export function productionRows(graph:Graph, verified:Map<string,boolean>=new Map()){
    const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
    const incoming=new Map<string,string[]>();
    for(const c of graph.connections){
        const ids=incoming.get(c.toNodeId)??[];
        ids.push(c.fromNodeId); incoming.set(c.toNodeId,ids);
    }
    const locked=lockedIds(graph);
    function source(n:CanvasNodeData, kind:string, explicit?:string) {
        const list=(incoming.get(n.id)??[]).map(id=>nodes.get(id)).filter((x):x is CanvasNodeData=>x?.type===kind);
        return list.find(s=>s.id===explicit) ?? list.find(s=>s.metadata?.groupId && s.metadata.groupId===n.metadata?.groupId) ?? list[0];
    }
    const groups=new Map<string,CostShot>();
    const rows:SheetItem[]=[];
    for(const video of graph.nodes){
        if(video.type!=="video") continue;
        const m=video.metadata;
        const id=familyId(video), original=nodes.get(id);
        const parent=original?.type==="video"?original:video;
        const info=(m?.drama??parent.metadata?.drama) as {text?:string; image?:string}|undefined;
        const image=source(video,"image",info?.image);
        const text=image?source(image,"text",info?.text):source(video,"text",info?.text);
        const group=m?.groupId?nodes.get(m.groupId):undefined;
        const shot:CostShot=groups.get(id)??{id,label:parent.title||group?.title||"未命名镜头",episode:episodeOf(parent),videoIds:[]};
        shot.videoIds.push(video.id);
        const selection=m?.productionAdopted;
        const exists=m?.storageKey?verified.get(m.storageKey):undefined;
        const adopted=!!selection && selection.projectId===graph.projectId && selection.nodeId===video.id &&
            !!m?.storageKey && selection.storageKey===m.storageKey && exists!==false;
        if(adopted) shot.adoptedId=video.id;
        groups.set(id,shot);
        rows.push({shot,video,image,text,adopted,available:!!m?.storageKey&&exists!==false,
                   locked:locked.has(video.id),state:state(video,adopted,exists)});
    }
    return {rows,shots:[...groups.values()]};
}

export function failureAdvice(n:CanvasNodeData) {
    const text=n.metadata?.errorDetails??"";
    if(uncertain(n)) return "原单未核清。只恢复原任务，不另行生成。";
    if(/quota|insufficient|余额|额度|欠费|用尽/i.test(text))return "核对当前令牌可用余额与授权。不要更换令牌查旧单。";
    if(/403|401|auth|授权|密钥|key\b/i.test(text))return "检查密钥所属分组和模型权限。";
    if(/参考|链接|过期|地址|素材|format|格式|size|尺寸/i.test(text))return "核对本机参考原件、顺序、格式及可访问性。";
    if(/型号|模型|时长|秒数|规格|参数|画幅|分辨率|下架/.test(text))return "按当前目录核对模型、时长和规格，改动后重新估价。";
    if(/审核|违规|政策|safety|policy/i.test(text))return "按服务方规则核对输入内容与授权。";
    if(/存储|磁盘|空间|写入/.test(text))return "检查剩余空间和文件夹权限，先补存已有原件。";
    return "核对节点提示与中转站记录，确认计费和原单状态后再操作。";
}

// Only known constants, bounded counts and booleans may leave the project in a support card.
export function diagnosticCard(n:CanvasNodeData, stage:Stage, inputCount:number){
    const m=n.metadata;
    return [
        "CGER 无限画布｜本地诊断",
        "阶段　"+stateText[stage],
        "上游连线　"+inputCount,
        "有任务凭据　"+(m?.webVideoTask || m?.tasks?.length || m?.webVideoSubmissionId || m?.cgerRecoveryId?"是":"否"),
        "有本机原件索引　"+(m?.storageKey?"是":"否"),
        "建议　"+failureAdvice(n),
        "实际收费和退款请以账单为准。",
    ].join("\n");
}

export function setProductionMeta(session:CanvasSession, row:SheetItem, expectedRevision:number) {
    const current=session.getSnapshot();
    if (current.revision!==expectedRevision || session.hasActivePreview()) throw Error("画布正在变化，请重新核对。");
    const ids=new Set(row.shot.videoIds);
    const members=current.nodes.filter(n=>ids.has(n.id)&&n.type==="video");
    const pick=members.find(n=>n.id===row.video.id);
    if(!pick) throw Error("版本已移除。");
    const ops=members.map(n=>{
        const key=pick.metadata?.storageKey;
        if(!row.adopted && (!key || uncertain(pick))) throw Error("请先确认视频已经保存。");
        const metadata:CanvasNodeMetadata={productionAdopted:!row.adopted && n===pick && key?{projectId:current.projectId,nodeId:n.id,storageKey:key}:undefined};
        return {type:"update_node" as const,id:n.id,metadata};
    });
    return session.transact(ops,{source:{kind:"ui"}});
}
