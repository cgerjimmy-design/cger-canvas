import { useEffect, useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import {
    ArrowUpRight,
    Bot,
    Check,
    Circle,
    Crop,
    Eraser,
    Grid2X2,
    PenLine,
    Redo2,
    Square,
    Trash2,
    Type,
    Undo2,
    ZoomIn,
    ZoomOut,
} from "lucide-react";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { canvasThemes } from "@workbench/lib/canvas-theme";
import { isEditableEventTarget, isImeComposing, resolveHistoryShortcut } from "@workbench/lib/keyboard-event";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import { readImageBlob } from "@workbench/services/image-storage";
import { hostActions } from "@workbench/lib/canvas/host-actions";
import { CanvasDialog } from "./canvas-dialog";
import { useImageEditorViewport } from "./use-image-editor-viewport";
import { drawMark, bounds, renderCopy, mosaicSource, type Mark, type Tool } from "./image-marks";
import { addToAgent } from "../agent/canvas-attachments";
import type { ImageNodeEditorProps } from "./use-image-node-edits";

const tools = [
    ["pen", "画笔", PenLine],
    ["arrow", "箭头", ArrowUpRight],
    ["rectangle", "矩形", Square],
    ["ellipse", "椭圆", Circle],
    ["text", "文字", Type],
    ["mosaic", "马赛克", Grid2X2],
    ["erase", "橡皮擦", Eraser],
    ["crop", "裁剪", Crop],
] as const;
const colors = ["#ff3e40", "#ff942d", "#ffda36", "#32bf68", "#369aff", "#a27aff", "#ffffff", "#18181b"];
const sizes = [
    ["细", 0.003],
    ["中", 0.006],
    ["粗", 0.011],
    ["特粗", 0.019],
] as const;
type Source = { image: HTMLImageElement; pixel: HTMLCanvasElement; width: number; height: number };
type Props = ImageNodeEditorProps & { storageKey?: string; sourceUrl?: string; project: string };
export function CanvasNodeMarkDialog({ nodeId, scope, storageKey, sourceUrl, onClose, project }: Props) {
    const theme = canvasThemes[useThemeStore((s) => s.theme)];
    const [source, setSource] = useState<Source | null>(null);
    const [error, warn] = useState("");
    const [busy, lock] = useState(false);
    const [tool, choose] = useState<Tool>("pen");
    const [color, ink] = useState(colors[0]);
    const [weight, size] = useState(1);
    const [steps, setSteps] = useState<Mark[][]>([[]]);
    const [cursor, seek] = useState(0);
    const [live, preview] = useState<Mark | null>(null);
    const paint = useRef<HTMLCanvasElement>(null);
    const drag = useRef<{ mark: Mark; pointer: number } | null>(null);
    const textBox = useRef<HTMLInputElement>(null);
    const viewport = useImageEditorViewport(source, true);
    const marks = steps[cursor];
    const caption = live?.tool === "text" ? live : null;
    const region = live?.tool === "crop" ? live : marks.findLast((m) => m.tool === "crop");
    const box = region ? bounds(region) : null;
    const done = !!(marks.length || caption?.text?.trim());
    const muted = theme.node.muted;
    useEffect(() => {
        let url = "",
            alive = true;
        const abort = new AbortController();
        const signal = AbortSignal.any([scope.signal, abort.signal]);
        void (async () => {
            const file = await readImageBlob(storageKey, sourceUrl, { signal });
            signal.throwIfAborted();
            const image = new Image();
            image.src = url = URL.createObjectURL(file);
            await image.decode();
            if (alive) setSource({ image, pixel: mosaicSource(image), width: image.naturalWidth, height: image.naturalHeight });
        })().catch(() => {
            if (alive) warn("无法读取原图，请检查素材是否仍可访问。");
        });
        return () => {
            alive = false;
            abort.abort();
            if (url) URL.revokeObjectURL(url);
        };
    }, [scope, storageKey, sourceUrl]);
    useLayoutEffect(() => {
        const ctx = paint.current?.getContext("2d");
        if (!source) return;
        if (!ctx) {
            warn("无法创建原尺寸画布，请检查可用内存。");
            return;
        }
        ctx.clearRect(0, 0, source.width, source.height);
        ctx.drawImage(source.image, 0, 0);
        for (const op of marks) drawMark(ctx, op, source.image, source.pixel);
        if (live) drawMark(ctx, live, source.image, source.pixel);
    }, [source, marks, live]);
    function push(next: Mark[]) {
        setSteps([...steps.slice(0, cursor + 1), next]);
        seek(cursor + 1);
        preview(null);
        warn("");
    }
    function finishText() {
        if (caption?.text?.trim()) push([...marks, caption]);
        else preview(null);
    }
    function undo() {
        drag.current = null;
        if (live) preview(null);
        else seek(Math.max(0, cursor - 1));
    }
    function redo() {
        if (!live) seek(Math.min(steps.length - 1, cursor + 1));
    }
    function close() {
        if (!busy && (!done || confirm("放弃这次标注？原图会保留。"))) onClose();
    }
    function point(event: PointerEvent<HTMLCanvasElement>) {
        const el = event.currentTarget,
            r = el.getBoundingClientRect();
        const at = (p: number, n: number) => Math.max(0, Math.min(n, p * n));
        return { x: at((event.clientX - r.left) / r.width, el.width), y: at((event.clientY - r.top) / r.height, el.height) };
    }
    function start(event: PointerEvent<HTMLCanvasElement>) {
        if (!source || busy || drag.current || event.button !== 0 || viewport.spacePressed || !event.isPrimary) return;
        event.preventDefault();
        if (caption) finishText();
        const width = Math.max(1, Math.max(source.width, source.height) * sizes[weight][1]);
        const mark = { points: [point(event)], width, tool, color };
        if (tool === "text") {
            preview({ ...mark, text: "" });
            requestAnimationFrame(() => textBox.current?.focus());
            return;
        }
        event.currentTarget.focus({ preventScroll: true });
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { mark, pointer: event.pointerId };
        preview(mark);
    }
    function move(event: PointerEvent<HTMLCanvasElement>, end = false) {
        if (!drag.current || drag.current.pointer !== event.pointerId) return;
        const { mark } = drag.current;
        const stroke = ["pen", "mosaic", "erase"].includes(mark.tool);
        const next = { ...mark, points: [...(stroke ? mark.points : [mark.points[0]]), point(event)] };
        if (!end) {
            drag.current.mark = next;
            preview(next);
            return;
        }
        drag.current = null;
        const { w, h } = bounds(next);
        if (!stroke && (mark.tool === "arrow" ? !w && !h : !w || !h)) {
            preview(null);
            return;
        }
        push([...(mark.tool === "crop" ? marks.filter((m) => m.tool !== "crop") : marks), next]);
    }
    async function save(agent: boolean) {
        if (!paint.current || !done || busy) return;
        lock(true);
        warn("");
        try {
            const blob = await renderCopy(paint.current, region);
            scope.signal.throwIfAborted();
            if (agent) {
                const ok = await addToAgent(project, new File([blob], "标注参考.png", { type: "image/png" }));
                if (!ok) {
                    warn("Agent 暂时无法添加附件，请稍后重试。");
                    return;
                }
            } else await hostActions.nodeSaveMarks({ nodeId, blob }, scope.signal);
            onClose();
        } catch {
            if (!scope.signal.aborted) warn("标注未能保存，请检查可用空间后重试。");
        } finally {
            lock(false);
        }
    }
    return (
        <CanvasDialog open title="标注图片" width={1080} onClose={close}>
            <fieldset
                disabled={busy}
                className="flex min-w-0 flex-col gap-2 text-xs"
                onKeyDown={(e) => {
                    if (isImeComposing(e) || e.target === textBox.current || isEditableEventTarget(e)) return;
                    const historyAction = resolveHistoryShortcut(e);
                    if (historyAction) {
                        e.preventDefault();
                        historyAction === "redo" ? redo() : undo();
                    }
                }}
            >
                <div className="flex flex-wrap items-center gap-1">
                    {tools.map(([id, label, Icon]) => (
                        <Button
                            variant="ghost"
                            size="sm"
                            key={id}
                            aria-pressed={tool === id}
                            onClick={() => {
                                finishText();
                                choose(id);
                            }}
                            style={tool === id ? { background: theme.toolbar.activeBg } : undefined}
                        >
                            <Icon className="size-4" />
                            {label}
                        </Button>
                    ))}
                    <span className="flex-1" />
                    <Button
                        size="icon-sm"
                        variant="ghost"
                        title="撤销"
                        aria-label="撤销标注"
                        disabled={!cursor && !live}
                        onClick={undo}
                    >
                        <Undo2 />
                    </Button>
                    <Button
                        size="icon-sm"
                        variant="ghost"
                        title="重做"
                        aria-label="重做标注"
                        disabled={!!live || cursor === steps.length - 1}
                        onClick={redo}
                    >
                        <Redo2 />
                    </Button>
                    <Button
                        size="icon-sm"
                        variant="ghost"
                        title="清空标注"
                        aria-label="清空标注"
                        disabled={!done}
                        onClick={() => push([])}
                    >
                        <Trash2 />
                    </Button>
                </div>
                <div className="flex min-h-9 flex-wrap items-center gap-2">
                    {!["erase", "mosaic", "crop"].includes(tool) && (
                        <>
                            {colors.map((c) => (
                                <button
                                    type="button"
                                    key={c}
                                    title={c}
                                    aria-label={"颜色 " + c}
                                    aria-pressed={color === c}
                                    className="grid size-5 place-content-center rounded-full border border-current/20"
                                    style={{ background: c }}
                                    onClick={() => {
                                        ink(c);
                                        if (caption) preview({ ...caption, color: c });
                                    }}
                                >
                                    {color === c && <Check className="size-3.5" color={c === "#18181b" ? "#ffffff" : "#18181b"} />}
                                </button>
                            ))}
                            <input
                                type="color"
                                value={color}
                                className="size-6 cursor-pointer rounded bg-transparent"
                                aria-label="自选颜色"
                                onChange={(e) => {
                                    ink(e.target.value);
                                    if (caption) preview({ ...caption, color: e.target.value });
                                }}
                            />
                        </>
                    )}
                    {tool !== "crop" && (
                        <div className="flex gap-1">
                            {sizes.map(([label, ratio], i) => (
                                <button
                                    type="button"
                                    key={i}
                                    aria-pressed={weight === i}
                                    className="rounded px-2 py-1 hover:bg-muted"
                                    style={weight === i ? { background: theme.toolbar.activeBg } : undefined}
                                    onClick={() => {
                                        size(i);
                                        if (caption && source)
                                            preview({
                                                ...caption,
                                                width: Math.max(1, Math.max(source.width, source.height) * ratio),
                                            });
                                    }}
                                >
                                    {label}
                                </button>
                            ))}
                        </div>
                    )}
                    {caption ? (
                        <>
                            <input
                                ref={textBox}
                                className="h-8 min-w-28 flex-1 rounded border px-2"
                                aria-label="标注文字"
                                placeholder="输入标注，回车确定"
                                value={caption.text}
                                onChange={(e) => preview({ ...caption, text: e.target.value })}
                                onKeyDown={(e) => {
                                    if (e.key === "Enter" && !isImeComposing(e)) {
                                        e.preventDefault();
                                        finishText();
                                    }
                                }}
                            />
                            <Button size="sm" variant="ghost" onClick={finishText}>
                                确定文字
                            </Button>
                        </>
                    ) : (
                        <span className="ml-auto" style={{ color: muted }}>
                            {tool === "text"
                                ? "点击图片放置文字"
                                : tool === "crop"
                                  ? "拖出保留区域，保存时裁剪"
                                  : tool === "erase"
                                    ? "涂抹恢复原图"
                                    : "滚轮缩放 · 按住空格拖动"}
                        </span>
                    )}
                </div>
                <div
                    ref={viewport.viewportRef}
                    {...viewport.panHandlers}
                    style={{ background: theme.toolbar.activeBg }}
                    className={"relative h-[min(60vh,630px)] min-h-44 rounded-lg " + viewport.scrollClassName}
                >
                    {source ? (
                        <div className="relative" style={viewport.contentStyle}>
                            <div
                                ref={viewport.stageRef}
                                className="absolute isolate overflow-hidden select-none"
                                style={viewport.stageStyle}
                            >
                                <canvas
                                    ref={paint}
                                    aria-label="标注画布"
                                    tabIndex={0}
                                    width={source.width}
                                    height={source.height}
                                    className="block size-full touch-none outline-none"
                                    style={{
                                        cursor: viewport.isPanning
                                            ? "grabbing"
                                            : viewport.spacePressed
                                              ? "grab"
                                              : tool === "text"
                                                ? "text"
                                                : "crosshair",
                                    }}
                                    onPointerDown={start}
                                    onPointerMove={(e) => move(e)}
                                    onPointerUp={(e) => move(e, true)}
                                    onLostPointerCapture={(e) => {
                                        if (drag.current?.pointer === e.pointerId) {
                                            drag.current = null;
                                            preview(null);
                                        }
                                    }}
                                />
                                {box && (
                                    <div
                                        className="pointer-events-none absolute border border-dashed"
                                        style={{
                                            left: (box.x / source.width) * 100 + "%",
                                            top: (box.y / source.height) * 100 + "%",
                                            width: (box.w / source.width) * 100 + "%",
                                            height: (box.h / source.height) * 100 + "%",
                                            boxShadow: "0 0 0 200vmax rgb(0 0 0 / 55%)",
                                            borderColor: "#fff",
                                        }}
                                    />
                                )}
                            </div>
                        </div>
                    ) : (
                        <p className="grid h-full place-content-center">{error || "正在读取原图…"}</p>
                    )}
                </div>
                {source && error && <p role="alert">{error}</p>}
                <div className="flex flex-wrap items-center gap-2">
                    <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label="缩小"
                        disabled={!viewport.canZoomOut}
                        onClick={viewport.zoomOut}
                    >
                        <ZoomOut />
                    </Button>
                    <button onClick={viewport.resetZoom} title="适应窗口">
                        {Math.round(viewport.zoom * 100)}%
                    </button>
                    <Button
                        size="icon-sm"
                        variant="ghost"
                        aria-label="放大"
                        disabled={!viewport.canZoomIn}
                        onClick={viewport.zoomIn}
                    >
                        <ZoomIn />
                    </Button>
                    <span style={{ color: muted }}>
                        {source &&
                            (box
                                ? Math.ceil(box.x + box.w) -
                                  Math.floor(box.x) +
                                  " × " +
                                  (Math.ceil(box.y + box.h) - Math.floor(box.y))
                                : source.width + " × " + source.height)}{" "}
                        · 保留原图
                    </span>
                    <span className="flex-1" />
                    <Button variant="ghost" size="sm" onClick={close}>
                        取消
                    </Button>
                    <Button variant="outline" size="sm" disabled={!done} onClick={() => void save(false)}>
                        另存为新节点
                    </Button>
                    <Button
                        size="sm"
                        title="仅把标注后的图片加入草稿，不会自动发送"
                        disabled={!done}
                        onClick={() => void save(true)}
                    >
                        <Bot />
                        标注图加入 Agent
                    </Button>
                </div>
            </fieldset>
        </CanvasDialog>
    );
}
