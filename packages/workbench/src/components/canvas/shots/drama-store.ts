import { useEffect, useState } from "react";
import { toast } from "sonner";
import { storage } from "@workbench/services/storage/runtime";
import { bookSchema, fresh, type Book } from "./drama";

const key = (id: string) => "cger:drama:" + id;
const queue = new Map<string, Promise<void>>();
const unsaved = new Map<string, Book>();
// Serialize writes per project. Only the latest local revision needs to reach disk.
export function useDrama(id: string) {
    const [book, set] = useState<Book>();
    const [status, label] = useState("正在读取");
    const [retry, attempt] = useState(0);
    useEffect(() => {
        let alive = true;
        async function read() {
            await queue.get(id);
            const pending = unsaved.get(id);
            const saved = pending ?? (await storage.preferences.getItem<Book>(key(id)));
            if (alive) {
                set(saved == null ? fresh() : bookSchema.parse(saved));
                label(pending ? "未保存，点击重试" : "已保存在本机");
            }
        }
        void read().catch(() => {
            if (alive) label("读取失败，点击重试");
        });
        return () => {
            alive = false;
        };
    }, [id, retry]);
    function change(next: Book) {
        set(next);
        label("正在保存");
        unsaved.set(id, next);
        const write = async () => {
            if (unsaved.get(id) !== next) return;
            try {
                await storage.preferences.setItem(key(id), next);
                if (unsaved.get(id) === next) {
                    unsaved.delete(id);
                    label("已保存在本机");
                }
            } catch {
                if (unsaved.get(id) === next) {
                    label("未保存，点击重试");
                    toast.error("短剧草稿写入失败。请保留窗口，检查本机存储后重试。");
                }
            }
        };
        const job = (queue.get(id) ?? Promise.resolve()).then(write);
        queue.set(id, job);
        void job.finally(() => {
            if (queue.get(id) === job) queue.delete(id);
        });
    }
    return { book, change, status, reload: () => (book ? change(book) : attempt((x) => x + 1)) };
}
