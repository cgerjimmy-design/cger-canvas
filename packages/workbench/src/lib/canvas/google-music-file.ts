import { PluginError } from "@infinite-canvas/shared/plugins";

// Gemini offers the original MP3 or an MP4 with cover art. Keep audio files byte-for-byte.
export async function prepareMusicFile(file: File, signal: AbortSignal) {
    const video = /\.mp4$/i.test(file.name) || file.type === "video/mp4";
    const audio = /\.(mp3|wav|m4a)$/i.test(file.name);
    if (!file.size || (!audio && !video)) throw new PluginError("CANVAS_MUSIC_FILE");
    try {
        const raw = await file.arrayBuffer();
        signal.throwIfAborted();
        const sound = await new OfflineAudioContext(2, 1, 48000).decodeAudioData(raw);
        signal.throwIfAborted();
        if (!sound.length) throw Error();
        if (!video) {
            const type = /\.wav$/i.test(file.name) ? "audio/wav" : /\.m4a$/i.test(file.name) ? "audio/mp4" : "audio/mpeg";
            return file.type === type ? file : new File([file], file.name, { type });
        }
        const { AudioBufferSource, BufferTarget, Output, WavOutputFormat } = await import("mediabunny");
        const target = new BufferTarget();
        const output = new Output({ format: new WavOutputFormat(), target });
        const track = new AudioBufferSource({ codec: "pcm-s16" });
        output.addAudioTrack(track);
        signal.throwIfAborted();
        await output.start();
        await track.add(sound);
        await output.finalize();
        signal.throwIfAborted();
        if (!target.buffer) throw Error();
        return new File([target.buffer], file.name.replace(/\.mp4$/i, "") + ".wav", { type: "audio/wav" });
    } catch {
        signal.throwIfAborted();
        throw new PluginError("CANVAS_MUSIC_FILE");
    }
}
