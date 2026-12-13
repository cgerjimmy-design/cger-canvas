import { bucketFetch } from "./bucket-transport";
import { network } from "@workbench/services/network/runtime";
import { macUpload, useMacBucket } from "./mac-cos";
import { isPublicMediaUrl, uploadPublicMedia } from "@infinite-canvas/model-runtime/object-storage";
import { useWorkspaceConfigStore, workspaceConfigWrites } from "@workbench/stores/use-workspace-config-store";

export async function toPublicMediaUrl(source: string | Blob, signal?: AbortSignal) {
    await workspaceConfigWrites.flush();
    const toBlob = async (source: string | Blob) => {
        if (source instanceof Blob) return source;
        const response = await fetch(network.url(source), { signal });
        if (!response.ok) throw new Error("SCRIPT_REFERENCE_READ_FAILED");
        return response.blob();
    };
    if (useMacBucket()) {
        if (typeof source === "string" && isPublicMediaUrl(source)) return source;
        return macUpload(await toBlob(source), signal);
    }
    return uploadPublicMedia(source, useWorkspaceConfigStore.getState().objectStorage, toBlob, network.url, signal, bucketFetch);
}
