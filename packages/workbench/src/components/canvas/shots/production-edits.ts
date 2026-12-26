import { proposalSchema } from "@infinite-canvas/shared/canvas/tools/personal";
import { parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import type { CanvasNodeData } from "@infinite-canvas/shared/canvas/schema/canvas";
import type { CanvasDocumentOp } from "@infinite-canvas/shared/canvas/ops/apply";
import type { CanvasSession, CanvasSessionSnapshot } from "@workbench/lib/canvas/canvas-session";
import { storage } from "@workbench/services/storage/runtime";
import { lockedIds } from "./production-lock";
import { uncertain } from "./production-data";

export type Edit = {id:string;field:"title"|"prompt"|"content";before:string;after:string};
export type Draft = {project:string;id:string;time:number;changes:Edit[];source:"AI"|"本机"};
export const draftEvent = "cger:production-edits";
const draftKey=(project:string)=>"cger:edit-review:"+project;
const writing=new Set<string>();
export const editValue=(n:CanvasNodeData,f:Edit["field"])=>f==="title"?n.title:f==="content"?(n.metadata?.content??""):(n.metadata?.composerContent??n.metadata?.prompt??"");
function tokens(s:string){
    return JSON.stringify(parseComposerTokens(s).flatMap(t=>t.type==="reference"?[t.nodeId]:[]));
}
export function editOps(graph:CanvasSessionSnapshot, input:Edit[]):CanvasDocumentOp[] {
    const {changes}=proposalSchema.parse({changes:input});
    const locked=lockedIds(graph);
    const nodes=new Map(graph.nodes.map(n=>[n.id,n]));
    const fields=new Set<string>();
    return changes.map(edit=>{
        const {id,field,before,after}=edit;
        const n=nodes.get(id);
        if(!n)throw Error("NODE_NOT_FOUND");
        if(locked.has(id))throw Error("SHOT_LOCKED");
        if(uncertain(n))throw Error("TASK_PENDING");
        if(field==="content"&&n.type!=="text")throw Error("CONTENT_TEXT_ONLY");
        if(field==="prompt"&&!["video","image","audio","text"].includes(n.type))throw Error("INVALID_ARGUMENTS");
        if(field==="title"&&after.length>160)throw Error("TITLE_TOO_LONG");
        if(!after.trim()||before===after||fields.has(field+":"+id))throw Error("INVALID_ARGUMENTS");
        fields.add(field+":"+id);
        if(editValue(n,field)!==before)throw Error("STALE_VIEW");
        if(field==="prompt" && tokens(before)!==tokens(after))throw Error("REFERENCE_CHANGED");
        if(field==="title")return {type:"update_node",id,patch:{title:after}};
        if(field==="content") {
            if(n.metadata?.texts?.length)throw Error("MULTIPLE_TEXTS");
            return {type:"update_node",id,metadata:{content:after}};
        }
        return {type:"update_node",id,metadata:{prompt:after,composerContent:after}};
    });
}

export async function readDraft(project:string):Promise<Draft|null>{
    const saved=await storage.preferences.getItem<Draft>(draftKey(project));
    if(!saved)return null;
    if(saved.project!==project||typeof saved.id!=="string"||!proposalSchema.safeParse({changes:saved.changes}).success)
        throw Error("INVALID_DRAFT");
    return saved;
}
export async function storeDraft(session:CanvasSession,changes:Edit[],id:string,source:Draft["source"],guard:()=>void=()=>{}){
    const project=session.projectId;
    if(writing.has(project))throw Error("DRAFT_BUSY");
    writing.add(project);
    try{
        const prior=await readDraft(project);
        session.signal.throwIfAborted();
        guard();
        if(prior){
            if(prior.id===id && JSON.stringify(prior.changes)===JSON.stringify(changes))return prior;
            throw Error("DRAFT_PENDING");
        }
        if(session.hasActivePreview())throw Error("CANVAS_BUSY");
        editOps(session.getSnapshot(),changes);
        if(JSON.stringify(changes).length>1200000)throw Error("DRAFT_TOO_LARGE");
        const entry={id,project,time:Date.now(),changes,source};
        await storage.preferences.setItem(draftKey(project),entry);
        if(typeof window!=="undefined" && typeof CustomEvent!=="undefined")window.dispatchEvent(new CustomEvent(draftEvent,{detail:project}));
        return entry;
    }finally{writing.delete(project);}
}
export async function decideDraft(session:CanvasSession,draft:Draft,chosen:Edit[],revision:number){
    const project=session.projectId;
    if(writing.has(project))throw Error("DRAFT_BUSY");
    writing.add(project);
    try{
        const prior=await readDraft(project);
        if(!prior || draft.project!==project || prior.id!==draft.id || prior.time!==draft.time ||
            JSON.stringify(prior.changes)!==JSON.stringify(draft.changes))throw Error("DRAFT_CHANGED");
        session.signal.throwIfAborted();
        let committed: number | undefined;
        if(chosen.length){
            const snap=session.getSnapshot();
            if(session.hasActivePreview()||snap.revision!==revision)throw Error("STALE_VIEW");
            const offered=new Set(draft.changes.map(c=>JSON.stringify(c)));
            if(chosen.some(c=>!offered.has(JSON.stringify(c))))throw Error("DRAFT_CHANGED");
            committed=session.transact(editOps(snap,chosen),{source:{kind:"ui"}}).revision;
            try{await session.flush();}catch{throw Error("SAVE_FAILED");}
        }
        const live=await readDraft(project);
        if(live?.id===draft.id && live.time===draft.time)await storage.preferences.removeItem(draftKey(project));
        window.dispatchEvent(new CustomEvent(draftEvent,{detail:project}));
        return committed;
    }finally{writing.delete(project);}
}
export const editMessages:Record<string,string>={
    SHOT_LOCKED:"有镜头已锁定，请先解锁或取消勾选该条。",
    TASK_PENDING:"有节点仍在处理或待核单，请先核对原单。",
    STALE_VIEW:"原稿或画布版本已经变化，已阻止覆盖。请重新核对差异。",
    DRAFT_PENDING:"有一份待审草稿，请先处理，避免覆盖。",
    DRAFT_BUSY:"正在保存，请稍候。", DRAFT_CHANGED:"草稿已变化，请重新载入。",
    INVALID_DRAFT:"草稿格式异常，未改动画布。",DRAFT_TOO_LARGE:"内容过长，请分批提交。",
    REFERENCE_CHANGED:"提示词中的节点引用或顺序发生了变化，请在参考面板另建版本。",
    NODE_NOT_FOUND:"相关节点已移除。", CANVAS_BUSY:"请结束当前拖动后再试。",
    TITLE_TOO_LONG:"镜头标题不能超过 160 字。",MULTIPLE_TEXTS:"多版本文字请在原节点单独编辑。",
    SAVE_FAILED:"改动已在内存中，保存失败。请不要关闭画布，先核对本机存储并重试保存。",
    INVALID_ARGUMENTS:"请检查内容、重复项和改动范围。"
};
