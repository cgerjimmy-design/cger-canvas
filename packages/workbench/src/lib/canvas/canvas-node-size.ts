export function fitNodeSize(width: number, height: number, maxWidth = 640, maxHeight = 640) {
    const safeMaxW = Number.isFinite(maxWidth) && maxWidth > 0 ? maxWidth : 640;
    const safeMaxH = Number.isFinite(maxHeight) && maxHeight > 0 ? maxHeight : 640;
    const w = Number.isFinite(width) && width > 0 ? width : safeMaxW;
    const h = Number.isFinite(height) && height > 0 ? height : safeMaxH;
    const scale = Math.min(1, safeMaxW / w, safeMaxH / h);
    return {
        width: Math.max(1, Math.round(w * scale * 100) / 100),
        height: Math.max(1, Math.round(h * scale * 100) / 100),
    };
}

export function nodeSizeFromRatio(size: string, baseWidth: number, baseHeight: number) {
    const safeBaseW = Number.isFinite(baseWidth) && baseWidth > 0 ? baseWidth : 320;
    const safeBaseH = Number.isFinite(baseHeight) && baseHeight > 0 ? baseHeight : 320;
    const match = String(size || "").trim().match(/^(\d+(?:\.\d+)?)\s*(?:x|×|:|\/)\s*(\d+(?:\.\d+)?)/i);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) {
        return { width: safeBaseW, height: safeBaseH };
    }
    const ratio = width / height;
    if (!Number.isFinite(ratio) || ratio < 0.25 || ratio > 4) return { width: safeBaseW, height: safeBaseH };
    return ratio >= safeBaseW / safeBaseH
        ? { width: safeBaseW, height: Math.max(1, safeBaseW / ratio) }
        : { width: Math.max(1, safeBaseH * ratio), height: safeBaseH };
}
