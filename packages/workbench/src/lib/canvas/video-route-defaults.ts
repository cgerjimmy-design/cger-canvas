import { happyWan45 } from "@infinite-canvas/shared/cger-duration";

// Offline fallback for catalogs predating canvas.max_prompt_chars.
// The active channel catalog takes precedence, including for newly registered routes.
export type VideoLimits = {
    low: number; high: number; limit: number; cap: number;
    ratios: string[]; media: Record<string, number>; resolutions: string[]; durations?: number[];
};

export const videoRoutes: Record<string, VideoLimits> = {
    "g7-happywan-flat": {"low":4,"high":45,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":50,"audios":10},"cap":60,"resolutions":["480p","720p","1080p"]},
    "jm-seedance2.5-flash": {"low":4,"high":30,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":10,"videos":5,"audios":5},"cap":20,"resolutions":["720p","1080p"]},
    "g7-seedance2.5": {"low":4,"high":30,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":30,"videos":10,"audios":10},"cap":30,"resolutions":["720p","1080p","2k","4k"]},
    "g7-seedance2.5-full": {"low":5,"high":30,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":30,"videos":10,"audios":10},"cap":30,"resolutions":["720p","1080p","2k","4k"]},
    "bd-seedance2.5": {"low":4,"high":30,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":30,"videos":10,"audios":10},"cap":30,"resolutions":["720p"]},
    "qz-seedance2.5": {"low":4,"high":30,"limit":15000,"ratios":["auto","21:9","16:9","4:3","1:1","3:4","9:16"],"media":{"images":30,"videos":10,"audios":10},"cap":30,"resolutions":["720p","1080p","2k","4k"]},
    "g7-happywan-second": {"low":4,"high":45,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":50,"audios":10},"cap":60,"resolutions":["480p","720p","1080p"]},
    "nv-happywan": {"low":2,"high":45,"limit":12000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","adaptive"],"media":{"images":50,"audios":10},"cap":60,"resolutions":["480p","720p","1080p"]},
    "qz-happywan-second": {"low":4,"high":45,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":50,"audios":10},"cap":60,"resolutions":["480p","720p","1080p"]},
    "qz-seedance2.5-n": {"low":5,"high":30,"limit":15000,"ratios":["16:9","9:16"],"media":{"images":30,"videos":10,"audios":10},"cap":50,"resolutions":["480p","720p","1080p"]},
    "happywan-01": {"low":2,"high":45,"limit":12000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","adaptive"],"media":{"images":50,"audios":10},"cap":60,"resolutions":["480p","720p","1080p"]},
    "qh-seedance2.5": {"low":4,"high":30,"limit":12000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":30,"audios":10},"cap":40,"resolutions":["480p","720p","1080p"]},
    "do-seedance2.0-fast": {"low":4,"high":15,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":9},"cap":9,"resolutions":["720p"]},
    "qz-seedance2.0-fast": {"low":4,"high":15,"limit":10000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":9},"cap":9,"resolutions":["720p"]},
    "flat-seedance2.0-720p-2aaf04b328d1": {"low":4,"high":15,"limit":4000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":9},"cap":9,"durations":[4,5,6,7,8,9,10,11,12,13,14,15],"resolutions":["720p"]},
    "qz-magi2": {"low":4,"high":12,"limit":8000,"ratios":["auto","21:9","16:9","4:3","1:1","3:4","9:16"],"media":{"images":10,"videos":3,"audios":3},"cap":16,"resolutions":["1080p"]},
    "jm-wan3": {"low":4,"high":30,"limit":45000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","auto"],"media":{"images":10,"videos":5,"audios":5},"cap":20,"resolutions":["720p","1080p"]},
    "minimax-h3-01": {"low":2,"high":15,"limit":7000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9","adaptive"],"media":{"images":9},"cap":9,"resolutions":["768P"]},
    "sec-minimax-h3-768p-b10aaf78fa8e": {"low":5,"high":28,"limit":7000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":9,"videos":3,"audios":3},"cap":15,"durations":[5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28],"resolutions":["768p"]},
    "nv-wan3.0": {"low":4,"high":30,"limit":12000,"ratios":["16:9","9:16","1:1","4:3","3:4","adaptive"],"media":{"images":10,"videos":5,"audios":5},"cap":20,"resolutions":["480p","720p","1080p"]},
    "sec-wan3.0-480p-864d9b42ded6": {"low":4,"high":30,"limit":7000,"ratios":["16:9","9:16"],"media":{},"cap":0,"durations":[4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30],"resolutions":["480p"]},
    "sec-wan3.0-720p-58cb8e993357": {"low":4,"high":30,"limit":7000,"ratios":["16:9","9:16"],"media":{},"cap":0,"durations":[4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30],"resolutions":["720p"]},
    "nv-kling4.0": {"low":3,"high":30,"limit":12000,"ratios":["16:9","9:16","1:1","21:9"],"media":{"images":10,"videos":5},"cap":15,"resolutions":["720p","1080p"]},
    "nv-kling4.0-flash": {"low":3,"high":20,"limit":12000,"ratios":["16:9","9:16","1:1","21:9"],"media":{"images":10,"videos":5},"cap":15,"resolutions":["720p"]},
    "sec-wan3.0-1080p-d9e14f78be2c": {"low":4,"high":30,"limit":7000,"ratios":["16:9","9:16"],"media":{},"cap":0,"durations":[4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20,21,22,23,24,25,26,27,28,29,30],"resolutions":["1080p"]},
    "magi2-01": {"low":4,"high":30,"limit":15000,"ratios":["16:9","9:16","1:1","4:3","3:4","21:9"],"media":{"images":9},"cap":9,"resolutions":["1080p"]},
};

export function videoDurations(name: string, catalog?: number[]) {
    if (!happyWan45.includes(name)) return catalog;
    const { low, high } = videoRoutes[name];
    return catalog?.length ? catalog.filter(s => s >= low && s <= high)
        : Array.from({ length: high - low + 1 }, (_, i) => low + i);
}
