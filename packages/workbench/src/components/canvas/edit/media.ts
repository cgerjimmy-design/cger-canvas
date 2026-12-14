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
    return mixMono(decoded, start, Math.round(piece.length * decoded.sampleRate));
}
export function mixMono(decoded: AudioBuffer, start: number, length: number) {
    if (start >= decoded.length) throw Error("选段中没有音轨。");
    const samples = new Float32Array(Math.min(decoded.length - start, length));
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
    return pcmWav([data], 44100, 31000 / peak);
}
function header(bytes: number, rate: number, count: number) {
    if (!bytes) throw Error("选段为空，请调整剪切位置。");
    if (bytes + 36 > 0xffffffff) throw Error("音频超过 WAV 格式可表示的长度，请分段保存。");
    const buffer = new ArrayBuffer(44);
    const b = new DataView(buffer);
    const text = (at: number, s: string) => {
        for (let i = 0; i < s.length; i++) b.setUint8(at + i, s.charCodeAt(i));
    };
    text(0, "RIFF");
    b.setUint32(4, bytes + 36, true);
    text(8, "WAVEfmt ");
    b.setUint32(16, 16, true);
    b.setUint16(20, 1, true);
    b.setUint16(22, count, true);
    b.setUint32(24, rate, true);
    b.setUint32(28, rate * count * 2, true);
    b.setUint16(32, count * 2, true);
    b.setUint16(34, 16, true);
    text(36, "data");
    b.setUint32(40, bytes, true);
    return new Uint8Array(buffer);
}
// Recognize only the exact 16-bit layout produced below. Preserve its original samples on repeated edits.
export async function pcmSlice(file: Blob, audio: AudioBuffer) {
    const stride = audio.numberOfChannels * 2;
    if (file.size !== 44 + audio.length * stride) return;
    const make = (frames: number) => header(frames * stride, audio.sampleRate, audio.numberOfChannels);
    const first = new Uint8Array(await file.slice(0, 44).arrayBuffer());
    if (!make(audio.length).every((v, i) => first[i] === v)) return;
    return (start: number, end: number) =>
        new Blob([make(end - start), file.slice(44 + start * stride, 44 + end * stride)], { type: "audio/wav" });
}
export function pcmWav(channels: Float32Array[], rate: number, gain = 32768) {
    const count = channels.length;
    const bytes = channels[0].length * count * 2;
    const head = header(bytes, rate, count);
    const buffer = new ArrayBuffer(bytes);
    const b = new DataView(buffer);
    let offset = 0;
    for (let i = 0; i < channels[0].length; i++) {
        for (const channel of channels) {
            b.setInt16(offset, Math.max(-32768, Math.min(32767, Math.round(channel[i] * gain))), true);
            offset += 2;
        }
    }
    return new Blob([head, buffer], { type: "audio/wav" });
}
