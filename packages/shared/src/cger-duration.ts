// Legacy bindings and public products have separate duration limits.
export const happyWan45 = ["g7-happywan-flat", "g7-happywan-second", "qz-happywan-second", "nv-happywan", "happywan-01"];

export const extendedVideo = ["happywan", "happywan-q", "happywan-prime", "kling4.5-preview"];
export function validExtendedDuration(model: string, seconds: number) {
    if (!Number.isInteger(seconds)) return false;
    if (model === "muse-video-60s") return seconds === 60;
    if (model === "pixverse-v7") return seconds >= 4 && seconds <= 60;
    return seconds <= 45 && (happyWan45.includes(model) || extendedVideo.includes(model));
}
