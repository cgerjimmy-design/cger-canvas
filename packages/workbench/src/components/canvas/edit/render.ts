import {
    ALL_FORMATS,
    AudioBufferSource,
    BlobSource,
    BufferTarget,
    CanvasSource,
    Input,
    Mp4OutputFormat,
    Output,
    VideoSampleSink,
    canEncodeAudio,
} from "mediabunny";
import { decode, type Piece } from "./media";

async function mix(pieces: Piece[], duration: number, signal: AbortSignal) {
    const context = new OfflineAudioContext(2, Math.ceil(duration * 44100), 44100);
    const decoded = new Map<string, AudioBuffer>();
    for (const p of pieces) {
        signal.throwIfAborted();
        if (!p.gain) continue;
        if (!decoded.has(p.asset)) {
            const input = new Input({ source: new BlobSource(p.media.blob), formats: ALL_FORMATS });
            try {
                if (!(await input.getPrimaryAudioTrack())) continue;
                decoded.set(p.asset, await decode(p.media));
            } finally {
                input.dispose();
            }
        }
        const sound = context.createBufferSource(),
            gain = context.createGain();
        sound.buffer = decoded.get(p.asset)!;
        gain.gain.value = p.gain;
        sound.connect(gain).connect(context.destination);
        sound.start(p.at, p.start, p.length);
    }
    return decoded.size ? context.startRendering() : null;
}

// Decode in presentation order instead of recording a playing preview in real time.
export async function renderTimeline(pieces: Piece[], signal: AbortSignal, progress: (n: number) => void) {
    const videos = pieces.filter((p) => p.media.kind === "video");
    if (!videos.length) throw Error("请先加入视频。");
    if (typeof VideoEncoder === "undefined") throw Error("当前浏览器没有视频编码器，可直接送剪映，或使用新版 Chrome。");
    const duration = Math.max(...pieces.map((p) => p.at + p.length));
    const audio = await mix(pieces, duration, signal);
    if (audio && !(await canEncodeAudio("aac", { sampleRate: 44100, numberOfChannels: 2 })))
        throw Error("当前系统不支持 AAC 编码，请用新版 Chrome，或送剪映导出。");
    const canvas = document.createElement("canvas");
    const first = videos[0].media;
    canvas.width = Math.max(2, first.width & ~1);
    canvas.height = Math.max(2, first.height & ~1);
    const ctx = canvas.getContext("2d", { alpha: false })!;
    const output = new Output({ format: new Mp4OutputFormat(), target: new BufferTarget() });
    const fps = 30;
    const source = new CanvasSource(canvas, {
        codec: "avc",
        bitrate: Math.min(40000000, Math.max(3000000, canvas.width * canvas.height * 5)),
        keyFrameInterval: 2,
    });
    output.addVideoTrack(source, { frameRate: fps });
    const sound = audio && new AudioBufferSource({ codec: "aac", bitrate: 192000 });
    if (sound) output.addAudioTrack(sound);
    await output.start();
    try {
        if (sound && audio) {
            await sound.add(audio);
            sound.close();
        }
        let frame = 0;
        for (const p of videos) {
            signal.throwIfAborted();
            const input = new Input({ source: new BlobSource(p.media.blob), formats: ALL_FORMATS });
            try {
                const track = await input.getPrimaryVideoTrack();
                if (!track || !(await track.canDecode())) throw Error("无法解码 " + p.media.title + "，可直接送剪映。");
                const start = Math.max(0, await track.getFirstTimestamp());
                const until = Math.ceil((p.at + p.length) * fps - 0.00001);
                const times = Array.from(
                    { length: Math.max(0, until - frame) },
                    (_, i) => start + p.start + Math.max(0, (i + frame) / fps - p.at),
                );
                let drawn = false;
                for await (const sample of new VideoSampleSink(track).samplesAtTimestamps(times)) {
                    try {
                        signal.throwIfAborted();
                        if (sample) {
                            ctx.fillStyle = "black";
                            ctx.fillRect(0, 0, canvas.width, canvas.height);
                            sample.drawWithFit(ctx, { fit: "contain" });
                            drawn = true;
                        }
                        if (!drawn) throw Error("未能读取片段首帧，请调整入点。");
                        await source.add(frame / fps, 1 / fps);
                        if (++frame % 6 === 0) progress(frame / fps / duration);
                    } finally {
                        sample?.close();
                    }
                }
            } finally {
                input.dispose();
            }
        }
        if (frame / fps < duration - 0.001) {
            ctx.fillStyle = "black";
            ctx.fillRect(0, 0, canvas.width, canvas.height);
            while (frame / fps < duration - 0.001) {
                signal.throwIfAborted();
                await source.add(frame++ / fps, 1 / fps);
            }
        }
        source.close();
        await output.finalize();
        return new Blob([output.target.buffer!], { type: "video/mp4" });
    } catch (e) {
        await output.cancel().catch(() => {});
        throw e;
    }
}
