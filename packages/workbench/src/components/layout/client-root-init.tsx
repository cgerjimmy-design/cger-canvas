import { useEffect, type ReactNode } from "react";
import { ensurePluginsLoaded } from "@workbench/lib/plugins/manager";
import { initializeCloudSyncRuntime } from "@workbench/services/cloud-canvas-sync";
import { usePromptSourceScheduler } from "@workbench/hooks/use-prompt-source-scheduler";
import { CloudSyncModal } from "./config-cloud-sync";

export function ClientRootInit({ children }: { children: ReactNode }) {
    usePromptSourceScheduler();
    useEffect(() => {
        void ensurePluginsLoaded().catch((error) => console.error("[plugins] startup failed", error));
        void initializeCloudSyncRuntime();
    }, []);

    return <>
        {children}
        <CloudSyncModal />
    </>;
}
