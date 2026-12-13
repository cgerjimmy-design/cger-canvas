// Dedicated worker. Only embedded bytes are used. Audio never leaves this worker.
import separate from "@audio/neural-separate";
import * as ort from "onnxruntime-web/wasm";

self.onmessage = async ({ data: { samples, model, wasm } }) => {
    try {
        ort.env.wasm.numThreads = 1;
        ort.env.wasm.proxy = false;
        ort.env.wasm.wasmBinary = wasm;
        const graph = await ort.InferenceSession.create(model, { executionProviders: ["wasm"] });
        const session = () => ({
            inputs: graph.inputNames.map((name) => ({ name })),
            outputs: graph.outputNames.map((name) => ({ name })),
            run: (feeds) =>
                graph.run(
                    Object.fromEntries(
                        Object.entries(feeds).map(([name, item]) => [name, new ort.Tensor("float32", item.data, item.dims)]),
                    ),
                ),
        });
        const { stems } = await separate([samples], {
            model: "mrx",
            sampleRate: 44100,
            targets: ["dialogue"],
            device: "wasm",
            chunk: 5,
            overlap: 1,
            session,
            progress: ({ chunk, totalChunks }) => postMessage({ progress: chunk / totalChunks }),
        });
        await graph.release();
        const voice = stems.dialogue[0];
        postMessage({ voice }, [voice.buffer]);
    } catch (error) {
        postMessage({ error: String(error?.message ?? error).slice(0, 360) });
    }
};
