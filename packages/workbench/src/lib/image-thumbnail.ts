export const CANVAS_IMAGE_PREVIEW_MAX_EDGE = 768;

export function getThumbnailDimensions(width: number, height: number, maxEdge = CANVAS_IMAGE_PREVIEW_MAX_EDGE) {
    const safeMaxEdge = Number.isFinite(maxEdge) && maxEdge > 0 ? maxEdge : CANVAS_IMAGE_PREVIEW_MAX_EDGE;
    const safeW = Number.isFinite(width) && width > 0 ? width : 1;
    const safeH = Number.isFinite(height) && height > 0 ? height : 1;
    const scale = Math.min(1, safeMaxEdge / Math.max(safeW, safeH));
    return { width: Math.max(1, Math.round(safeW * scale)), height: Math.max(1, Math.round(safeH * scale)) };
}

export async function createImageThumbnail(blob: Blob, maxEdge = CANVAS_IMAGE_PREVIEW_MAX_EDGE) {
    const bitmap = await createImageBitmap(blob);
    let canvas: HTMLCanvasElement;
    try {
        const { width, height } = getThumbnailDimensions(bitmap.width, bitmap.height, maxEdge);
        canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext("2d");
        if (!context) return undefined;
        context.drawImage(bitmap, 0, 0, width, height);
    } finally {
        bitmap.close();
    }
    return new Promise<Blob | undefined>((resolve) => canvas.toBlob((result) => resolve(result || undefined), "image/webp", 0.86));
}
