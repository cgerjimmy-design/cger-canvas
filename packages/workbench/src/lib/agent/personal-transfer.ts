import { mediaTypes } from "@infinite-canvas/shared/canvas/tools/personal";
import { blobToDataUrl } from "@workbench/services/image-storage";

type Request = { mime: string; bytes: number; modified: number };
type Bridge = { postMessage: (r: Record<string, unknown>) => Promise<unknown> };
const chunk = 1024 * 1024;
function unpack(data: string) {
    const binary = atob(data);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
}
export function mediaTransfer(
    native: Bridge | undefined,
    dir: FileSystemDirectoryHandle | undefined,
    instance: string,
    id: string,
    info: Request | undefined,
    check: () => void,
) {
    const send = (op: string, fields: object = {}) => native!.postMessage({ op, instance, id, ...fields });
    const abort = () => send("mediaAbort").catch(() => {});
    return {
        id,
        info,
        async read(filename: string) {
            if (
                !info ||
                !Number.isSafeInteger(info.bytes) ||
                info.bytes <= 0 ||
                !filename ||
                filename.startsWith(".") ||
                /[\\/:\x00-\x1f]/.test(filename) ||
                mediaTypes.get(filename.split(".").pop()!.toLowerCase()) !== info.mime
            )
                throw Error("INVALID_MEDIA");
            const { bytes, mime, modified } = info;
            check();
            let stream: ReadableStream<Uint8Array>;
            if (native) {
                await send("mediaRead", { filename, bytes, modified });
                let n = 0;
                stream = new ReadableStream<Uint8Array>({
                    async pull(controller) {
                        check();
                        const data = unpack((await send("mediaNext")) as string);
                        n += data.length;
                        if (!data.length || n > bytes) throw Error("FILE_CHANGED");
                        controller.enqueue(data);
                        if (n === bytes) controller.close();
                    },
                    cancel: async () => {
                        await abort();
                    },
                });
            } else {
                const box = await dir!.getDirectoryHandle("inbox");
                const file = await (await box.getFileHandle(filename)).getFile();
                if (file.size !== bytes || Math.abs(file.lastModified - modified) > 2) throw Error("FILE_CHANGED");
                stream = file.stream();
            }
            try {
                const blob = await new Response(stream, { headers: { "Content-Type": mime } }).blob();
                if (blob.size !== bytes) throw Error("FILE_CHANGED");
                check();
                if (native) await send("mediaEnd");
                return blob;
            } catch (e) {
                if (native) await abort();
                throw e;
            }
        },
        async save(blob: Blob) {
            const raw = blob.type.split(";")[0].toLowerCase();
            const mime =
                ({ "audio/x-wav": "audio/wav", "audio/x-m4a": "audio/mp4", "image/jpg": "image/jpeg" } as Record<string, string>)[raw] || raw;
            const ext = [...mediaTypes].find(([, value]) => value === mime)?.[0];
            if (!ext || !blob.size) throw Error("INVALID_MEDIA");
            const filename = id + "." + ext;
            check();
            if (native) {
                await send("mediaWrite", { ext, bytes: blob.size });
                try {
                    for (let pos = 0; pos < blob.size; pos += chunk) {
                        check();
                        const data = (await blobToDataUrl(blob.slice(pos, pos + chunk))).split(",")[1];
                        await send("mediaPut", { data });
                    }
                    check();
                    await send("mediaEnd");
                } catch (e) {
                    await abort();
                    throw e;
                }
            } else {
                const box = await dir!.getDirectoryHandle("outbox", { create: true });
                try {
                    await box.getFileHandle(filename);
                    throw Error("FILE_EXISTS");
                } catch (e) {
                    if ((e as Error).name !== "NotFoundError") throw e;
                }
                const target = await box.getFileHandle(filename, { create: true });
                const writer = await target.createWritable();
                try {
                    for (let pos = 0; pos < blob.size; pos += chunk) {
                        check();
                        await writer.write(blob.slice(pos, pos + chunk));
                    }
                    check();
                    await writer.close();
                } catch (e) {
                    await writer.abort().catch(() => {});
                    await box.removeEntry(filename).catch(() => {});
                    throw e;
                }
            }
            return filename;
        },
    };
}
export type MediaTransfer = ReturnType<typeof mediaTransfer>;
