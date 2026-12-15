import Image from "@rc-component/image";
import { useState } from "react";
import { ArrowLeftRight, ArrowUpDown, ChevronLeft, ChevronRight, RefreshCw, RotateCcw, RotateCw, X, ZoomIn, ZoomOut } from "lucide-react";

const icons = {
    close: <X role="img" aria-label="关闭" />,
    prev: <ChevronLeft role="img" aria-label="上一张" />,
    next: <ChevronRight role="img" aria-label="下一张" />,
    flipY: <ArrowUpDown />,
    flipX: <ArrowLeftRight />,
    rotateLeft: <RotateCcw />,
    rotateRight: <RotateCw />,
    zoomOut: <ZoomOut />,
    zoomIn: <ZoomIn />,
};

type ImagePreviewGroupProps = {
    items: { src?: string; alt: string; failed?: boolean; onRetry?: () => void }[];
    current: number;
    open: boolean;
    onChange: (index: number) => void;
    onOpenChange: (open: boolean) => void;
};

export function ImagePreviewGroup({ items, current, open, onChange, onOpenChange }: ImagePreviewGroupProps) {
    const image = items[current];
    return <Image.PreviewGroup items={items} icons={icons} classNames={{ popup: { root: "workbench-image-preview" } }}
        preview={{ current, open, onChange, onOpenChange, alt: image?.alt,
            ...(image && image.src === undefined && {
                imageRender: () => image.failed ? (
                    <div role="alert" className="flex flex-col items-center gap-3 text-sm text-(--preview-ink)">
                        <span>图片加载失败</span>
                        {image.onRetry ? (
                            <button type="button" onClick={image.onRetry} className="inline-flex items-center gap-1.5 rounded-full border border-current/30 px-3 py-1 text-xs">
                                <RefreshCw className="size-3.5" />重新加载
                            </button>
                        ) : null}
                    </div>
                ) : (
                    <span role="status" className="text-sm text-(--preview-ink)">正在读取图片…</span>
                ),
                actionsRender: () => null,
            }),
        }} />;
}

export function ImagePreview({ src, alt, container, onClose }: { src: string; alt: string; container?: HTMLElement; onClose: () => void }) {
    const [open, setOpen] = useState(true);
    return <Image src={src} alt={alt} styles={{ root: { display: "none" } }} classNames={{ popup: { root: "workbench-image-preview" } }}
        preview={{ open, alt, icons, zIndex: container ? 1101 : 1080, getContainer: container, onOpenChange: setOpen, afterOpenChange: (visible) => { if (!visible) onClose(); } }} />;
}
