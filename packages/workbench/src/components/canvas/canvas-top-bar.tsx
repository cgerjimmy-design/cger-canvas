import { LocalResults } from "./work/local-results";
import { CanvasLiveTasksPill } from "./canvas-live-tasks-pill";
import type { CanvasSession } from "@workbench/lib/canvas/canvas-session";
import { ArrowUpRight } from "lucide-react";
import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { UserStatusActions } from "@workbench/components/layout/user-status-actions";
import { CGER_SITE } from "@workbench/constant/env";
import "./canvas-top-bar.css";

const relayHost = new URL(CGER_SITE).host;

export function CanvasTopBar({ canvasScope, session }: { canvasScope: ScopeBinding; session: CanvasSession }) {
    return <div className="canvas-top-bar pointer-events-none absolute left-0 right-0 top-0 z-50 flex h-16 items-center justify-between pl-1 pr-4">
        <div className="pointer-events-auto flex min-w-0 items-center gap-2">
            <UserStatusActions variant="canvas" region="canvas-leading" canvasScope={canvasScope} />
            {location.protocol === "file:" && <LocalResults key={session.projectId} session={session} />}
        </div>
        <div className="canvas-top-tools pointer-events-auto flex shrink-0 items-center gap-1.5">
            <CanvasLiveTasksPill session={session} canvasScope={canvasScope} />
            <a className="canvas-relay inline-flex shrink-0 items-center gap-1 rounded-md px-2 py-1 text-xs font-semibold hover:underline focus-visible:outline"
                href={CGER_SITE} target="_blank" rel="noopener noreferrer" title={"CGER 中转站 · " + CGER_SITE} aria-label={"打开 CGER 中转站 " + relayHost}>
                <span>中转站</span><span>{relayHost}</span><ArrowUpRight className="size-3.5" />
            </a>
            <UserStatusActions variant="canvas" canvasScope={canvasScope} />
        </div>
    </div>;
}
