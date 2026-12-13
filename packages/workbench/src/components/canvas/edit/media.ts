import { readMediaBlob, mediaBlobMetadata } from "@workbench/services/file-storage";

export type Source = { id: string; title: string; kind: "video" | "audio"; storageKey?: string; url?: string };
export type Asset = Source & { blob: Blob; src: string; duration: number; width: number; height: number };
export type Clip = { id: string; asset: string; start: number; end: number; gain: number; offset: number };
export type Piece = Clip & { media: Asset; at: number; length: number };
export const stamp = (t: number) =>
    Math.floor(t / 60)
        .toString()
        .padStart(2, "0") +
    ":" +
    ((Math.floor(t * 1000) % 60000) / 1000).toFixed(3).padStart(6, "0");
export const fresh = (asset: Asset, offset: number): Clip => ({
    id: crypto.randomUUID(),
    asset: asset.id,
    start: 0,
    end: asset.duration,
    gain: 1,
    offset,
});
export function arrange(clips: Clip[], pool: Map<string, Asset>): Piece[] {
    let clock = 0;
    return clips.map((c) => {
        const media = pool.get(c.asset)!;
        const length = c.end - c.start;
        const at = media.kind === "video" ? clock : c.offset;
        if (media.kind === "video") clock += length;
        return { ...c, media, at, length };
    });
}
export async function loadAsset(source: Source, signal: AbortSignal): Promise<Asset> {
    let blob = await readMediaBlob(source.storageKey, source.url, { signal });
    if (!blob.type.startsWith(source.kind)) blob = blob.slice(0, blob.size, source.kind === "video" ? "video/mp4" : "audio/mpeg");
    const meta = await mediaBlobMetadata(blob, signal);
    const duration = (meta.durationMs ?? 0) / 1000;
    if (!Number.isFinite(duration) || duration <= 0) throw Error("无法读取素材时长，请检查文件格式。");
    signal.throwIfAborted();
    return { ...source, blob, duration, width: meta.width || 0, height: meta.height || 0, src: URL.createObjectURL(blob) };
}

export async function decode(media: Asset) {
    const decoder = new OfflineAudioContext(2, 1, 44100);
    return decoder.decodeAudioData(await media.blob.arrayBuffer());
}
export async function mono(piece: Piece) {
    const decoded = await decode(piece.media);
    const start = Math.round(piece.start * 44100);
    if (start >= decoded.length) throw Error("选段中没有音轨。");
    const samples = new Float32Array(Math.min(decoded.length - start, Math.round(piece.length * 44100)));
    for (let i = 0; i < decoded.numberOfChannels; i++) {
        const channel = decoded.getChannelData(i);
        for (let j = 0; j < samples.length; j++) samples[j] += channel[start + j] / decoded.numberOfChannels;
    }
    return samples;
}
export function wav(data: Float32Array) {
    let peak = 0;
    for (const x of data) peak = Math.max(peak, Math.abs(x));
    if (!(peak > 0)) throw Error("未检测到声音，请换一段有对白的素材。");
    const buffer = new ArrayBuffer(44 + data.length * 2);
    const b = new DataView(buffer);
    const text = (at: number, s: string) => {
        for (let i = 0; i < s.length; i++) b.setUint8(at + i, s.charCodeAt(i));
    };
    text(0, "RIFF");
    b.setUint32(4, buffer.byteLength - 8, true);
    text(8, "WAVEfmt ");
    b.setUint32(16, 16, true);
    b.setUint16(20, 1, true);
    b.setUint16(22, 1, true);
    b.setUint32(24, 44100, true);
    b.setUint32(28, 88200, true);
    b.setUint16(32, 2, true);
    b.setUint16(34, 16, true);
    text(36, "data");
    b.setUint32(40, data.length * 2, true);
    const k = 31000 / peak;
    for (let i = 0; i < data.length; i++) b.setInt16(44 + i * 2, Math.round(data[i] * k), true);
    return new Blob([buffer], { type: "audio/wav" });
}
