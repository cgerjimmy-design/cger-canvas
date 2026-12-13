export type Point = { x: number; y: number };
export type Tool = "pen" | "arrow" | "rectangle" | "ellipse" | "text" | "mosaic" | "erase" | "crop";
export type Mark = { tool: Tool; points: Point[]; width: number; color: string; text?: string };
export function bounds(m: Mark) {
    const a = m.points[0],
        b = m.points.at(-1)!;
    return { x: Math.min(a.x, b.x), y: Math.min(a.y, b.y), w: Math.abs(a.x - b.x), h: Math.abs(a.y - b.y) };
}
export function mosaicSource(image: HTMLImageElement) {
    const size = Math.max(2, Math.round(Math.max(image.naturalWidth, image.naturalHeight) / 80));
    const c = document.createElement("canvas");
    c.width = Math.ceil(image.naturalWidth / size);
    c.height = Math.ceil(image.naturalHeight / size);
    const ctx = c.getContext("2d");
    if (!ctx) throw Error("无法建立马赛克画布。");
    ctx.drawImage(image, 0, 0, c.width, c.height);
    return c;
}
export function drawMark(ctx: CanvasRenderingContext2D, m: Mark, image: HTMLImageElement, pixel: HTMLCanvasElement) {
    const { points: p, width: d, tool, color } = m;
    const a = p[0],
        b = p.at(-1)!;
    const { x, y, w, h } = bounds(m);
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = d;
    ctx.lineCap = ctx.lineJoin = "round";
    ctx.beginPath();
    if (tool === "text") {
        const size = d * 5;
        ctx.textBaseline = "top";
        ctx.font = "bold " + size + "px system-ui,sans-serif";
        ctx.lineWidth = Math.max(0.6, d * 0.47);
        ctx.strokeStyle = color === "#18181b" ? "#ffffff" : "#18181b";
        m.text?.split("\n").forEach((line, i) => {
            const top = y + size * i * 1.25;
            ctx.strokeText(line, x, top);
            ctx.fillText(line, x, top);
        });
    } else if (tool === "rectangle") {
        ctx.strokeRect(x, y, w, h);
    } else if (tool === "ellipse") {
        ctx.ellipse(x + w / 2, y + h / 2, w / 2, h / 2, 0, 0, Math.PI * 2);
        ctx.stroke();
    } else if (tool === "arrow") {
        ctx.translate(b.x, b.y);
        ctx.rotate(Math.atan2(b.y - a.y, b.x - a.x));
        const len = Math.hypot(b.x - a.x, b.y - a.y),
            head = Math.min(len * 0.55, d * 4.7);
        ctx.moveTo(-len, 0);
        ctx.lineTo(-head * 0.65, -d * 0.7);
        ctx.lineTo(-head, -head * 0.49);
        ctx.lineTo(0, 0);
        ctx.lineTo(-head, head * 0.49);
        ctx.lineTo(-head * 0.65, d * 0.7);
        ctx.closePath();
        ctx.fill();
    } else if (tool === "pen") {
        ctx.moveTo(a.x, a.y);
        if (p.length === 1) ctx.lineTo(a.x + 0.01, a.y);
        for (const q of p.slice(1)) ctx.lineTo(q.x, q.y);
        ctx.stroke();
    } else if (tool === "erase" || tool === "mosaic") {
        const r = d * 3;
        for (let i = 0; i < p.length; i++) {
            const q = p[i],
                prev = p[i - 1];
            ctx.moveTo(q.x + r, q.y);
            ctx.arc(q.x, q.y, r, 0, Math.PI * 2);
            if (prev) {
                const angle = Math.atan2(q.y - prev.y, q.x - prev.x);
                const dx = -Math.sin(angle) * r,
                    dy = Math.cos(angle) * r;
                ctx.moveTo(prev.x - dx, prev.y - dy);
                ctx.lineTo(q.x - dx, q.y - dy);
                ctx.lineTo(q.x + dx, q.y + dy);
                ctx.lineTo(prev.x + dx, prev.y + dy);
                ctx.closePath();
            }
        }
        ctx.clip();
        ctx.clearRect(0, 0, ctx.canvas.width, ctx.canvas.height);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(tool === "erase" ? image : pixel, 0, 0, ctx.canvas.width, ctx.canvas.height);
    }
    ctx.restore();
}
export async function renderCopy(src: HTMLCanvasElement, crop?: Mark) {
    const box = crop ? bounds(crop) : null;
    const target = box ? document.createElement("canvas") : src;
    if (box) {
        target.width = Math.max(1, Math.ceil(box.x + box.w) - Math.floor(box.x));
        target.height = Math.max(1, Math.ceil(box.y + box.h) - Math.floor(box.y));
        const ctx = target.getContext("2d");
        if (!ctx) throw Error("无法裁剪，请缩小选区后重试。");
        ctx.drawImage(src, -Math.floor(box.x), -Math.floor(box.y));
    }
    return new Promise<Blob>((resolve, reject) =>
        target.toBlob((blob) => (blob ? resolve(blob) : reject(Error("图片导出失败，请检查可用内存。"))), "image/png"),
    );
}
