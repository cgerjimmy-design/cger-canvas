import type { ReferenceImage } from "@workbench/types/image";

export function imageReferenceLabel(index: number) {
    return `图片${index + 1}`;
}

export function normalizeLooseImageReferenceMentions(prompt: string, maxImages: number): string {
    if (!prompt || maxImages <= 0) return prompt;
    // 将残留的 @图 1 / @图片 01 / @图一 / @图 １ / @img1 等宽松别名统一归一化为模型易理解的「图片N」，且兼容 \r\n 换行与防误伤邮箱
    return prompt.replace(
        /(?<![A-Za-z0-9_])[@＠](图片|图|image|img)[^\S\r\n]*([0-9０-９]+|[一二三四五六七八九]十[一二三四五六七八九]?|十[一二三四五六七八九]?|[零〇]?[一二三四五六七八九两])(?![A-Za-z_])(?!(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,})/giu,
        (match, _kind: string, rawIdx: string) => {
            const asciiIdx = rawIdx.replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0));
            const digits: Record<string, number> = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
            let index = 0;
            if (/^\d+$/.test(asciiIdx)) {
                index = Number.parseInt(asciiIdx, 10);
            } else {
                const cleaned = asciiIdx.replace(/^[零〇]+/, "");
                if (cleaned === "十") index = 10;
                else if (cleaned.includes("十")) {
                    const [t, o] = cleaned.split("十");
                    index = (t ? digits[t] ?? 0 : 1) * 10 + (o ? digits[o] ?? 0 : 0);
                } else {
                    index = digits[cleaned] ?? 0;
                }
            }
            if (index >= 1 && index <= maxImages) return imageReferenceLabel(index - 1);
            return match;
        },
    );
}

export function buildImageReferencePromptText(prompt: string, references: ReferenceImage[]) {
    if (!references.length) return prompt;
    const labels = references.map((_, index) => imageReferenceLabel(index));
    const normalizedPrompt = normalizeLooseImageReferenceMentions(prompt, references.length);
    return `参考图片编号：${labels.join("、")}。请按这些编号理解提示词中的图片引用。\n\n${normalizedPrompt}`;
}
