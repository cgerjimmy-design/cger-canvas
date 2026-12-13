async function bytes(key: string) {
    const data = document.getElementById("voice-" + key)?.textContent;
    if (!data) throw Error("请使用包含离线人声模型的 CGER 正式版。");
    const raw = atob(data);
    const binary = new Uint8Array(raw.length);
    for (let i = 0; i < raw.length; i++) binary[i] = raw.charCodeAt(i);
    return new Uint8Array(
        await new Response(new Blob([binary]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer(),
    );
}

export async function separateVoice(samples: Float32Array, signal: AbortSignal, progress: (n: number) => void) {
    const [script, wasm, model] = await Promise.all(["worker", "wasm", "model"].map(bytes));
    signal.throwIfAborted();
    const url = URL.createObjectURL(new Blob([script], { type: "text/javascript" }));
    const worker = new Worker(url);
    let cancel: () => void = () => {};
    try {
        return await new Promise<Float32Array>((resolve, reject) => {
            cancel = () => reject(signal.reason);
            signal.addEventListener("abort", cancel, { once: true });
            worker.onerror = (event) => reject(Error(event.message || "人声模型加载失败，请更新浏览器。"));
            worker.onmessage = ({ data }) => {
                if (data.error) reject(Error(data.error));
                else if (data.voice) resolve(data.voice);
                else progress(data.progress);
            };
            worker.postMessage({ samples, model, wasm }, [samples.buffer, model.buffer, wasm.buffer]);
        });
    } finally {
        signal.removeEventListener("abort", cancel);
        worker.terminate();
        URL.revokeObjectURL(url);
    }
}
