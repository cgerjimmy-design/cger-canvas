import type { VideoLine } from "@infinite-canvas/shared/channels";
import type { ReferenceAudio, ReferenceVideo } from "@workbench/types/media";
import type { ReferenceImage } from "@workbench/types/image";

type Reference = ReferenceVideo | ReferenceAudio | ReferenceImage;

export function validateLineMedia(line: VideoLine, images: ReferenceImage[], videos: ReferenceVideo[], audios: ReferenceAudio[], seconds: number, ratio: string, frames: boolean) {
    const errors: string[] = [];
    const warnings: string[] = [];
    const rules = line.constraints;
    const inputs: Record<string, Reference[]> = { images, videos, audios, start_image: frames ? images.slice(0, 1) : [], end_image: frames ? images.slice(1, 2) : [] };
    if (frames && images.length > 1 && !rules.frames?.includes("end_image")) errors.push("此线路仅支持首帧。");
    if (rules.adaptive_requires_image && ratio === "adaptive" && !images.length) errors.push("自适应画幅需要图片。");
    if (audios.length && rules.audio_requires?.length && !rules.audio_requires.some(field => inputs[field]?.length))
        errors.push("此线路的声音参考需要配合图像或视频。");
    if (rules.mixed_min_seconds && seconds < rules.mixed_min_seconds &&
        (videos.length || audios.length || (rules.mixed_images_over != null && images.length > rules.mixed_images_over)))
        errors.push("当前素材组合至少需要 " + rules.mixed_min_seconds + " 秒。");
    for (const row of line.limits?.rows ?? []) {
        const refs = inputs[row.field];
        if (!refs?.length) continue;
        const limit = row.max_bytes;
        if (limit && refs.some(ref => ref.bytes != null && (row.exclusive ? ref.bytes >= limit : ref.bytes > limit)))
            errors.push(row.label + (row.exclusive ? "单份必须小于 " : "单份不能超过 ") + limit + " 字节。");
        if (!limit && (row.upload_mib || row.upload_mb) && row.size) warnings.push(row.label + " · " + row.size);
        if (row.min_width && images.some(ref => ref.width != null && ref.width < row.min_width!))
            errors.push("图片宽度至少 " + row.min_width + " 像素。");
        if (row.min_height && images.some(ref => ref.height != null && ref.height < row.min_height!))
            errors.push("图片高度至少 " + row.min_height + " 像素。");
        if (row.field === "audios" && row.formats?.length) {
            const formats = row.formats.map(v => v.toUpperCase());
            const unsupported = audios.some(ref => {
                const mime = ref.type.toLowerCase().split(";")[0];
                if (!mime.startsWith("audio/")) return false;
                const type = mime.slice(6).replace(/^x-/, "").replace("mpeg", "mp3").replace("wave", "wav");
                return !formats.includes(type.toUpperCase());
            });
            if (unsupported) errors.push("音频仅支持 " + formats.join(" / ") + "。");
        }
        if (!row.min_seconds && !row.max_seconds && !row.total_seconds) continue;
        const times = refs.map(ref => "durationMs" in ref ? ref.durationMs : undefined);
        if (times.some(ms => ms == null || !Number.isFinite(ms))) warnings.push(row.label + "时长未知，请核对原素材。");
        if (row.min_seconds && times.some(ms => ms != null && ms < row.min_seconds! * 1000)) errors.push(row.label + "单份至少 " + row.min_seconds + " 秒。");
        if (row.max_seconds && times.some(ms => ms != null && ms > row.max_seconds! * 1000)) errors.push(row.label + "单份最多 " + row.max_seconds + " 秒。");
        if (row.total_seconds && times.reduce<number>((total, ms) => total + (ms ?? 0), 0) > row.total_seconds * 1000)
            errors.push(row.label + "合计最多 " + row.total_seconds + " 秒。");
    }
    const av = [...videos, ...audios].reduce((total, ref) => total + (ref.durationMs ?? 0), 0);
    if (rules.combined_av_seconds && av > rules.combined_av_seconds * 1000)
        errors.push("音视频合计最多 " + rules.combined_av_seconds + " 秒。");
    return { errors, warnings };
}
