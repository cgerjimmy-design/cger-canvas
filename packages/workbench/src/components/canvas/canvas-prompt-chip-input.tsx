import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { CSSProperties, KeyboardEvent, MouseEvent, PointerEvent } from "react";
import { activeQuery, bindMentions, filterResourceMentionCandidates } from "@workbench/lib/canvas/linked-media";
import { formatConfigReference, parseComposerTokens } from "@infinite-canvas/shared/canvas/config-references";
import { createPortal } from "react-dom";
import { ImagePreview } from "@workbench/components/ui/image-preview-group";
import { FileText, Image as ImageIcon, Music2, Video } from "lucide-react";

import { canvasThemes } from "@workbench/lib/canvas-theme";
import { isImeComposing, isPlainEnterKey } from "@workbench/lib/keyboard-event";
import { useThemeStore } from "@workbench/stores/use-theme-store";
import type { CanvasResourceReference } from "@workbench/lib/canvas/canvas-resource-references";
import { useImagePreview } from "@workbench/hooks/use-image-preview";
import { getImagePreviewRevision, loadImagePreview, previewUrlFor, subscribeImagePreviews } from "@workbench/services/image-storage";

type Props = {
    value: string;
    references: CanvasResourceReference[];
    onChange: (value: string) => void;
    onSubmit?: () => void;
    className?: string;
    style?: CSSProperties;
    placeholder?: string;
};

type MentionState = {
    query: string;
    rect: DOMRect | null;
};

export function CanvasPromptChipInput({ value, references, onChange, onSubmit, className, style, placeholder }: Props) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const editorRef = useRef<HTMLDivElement>(null);
    const composingRef = useRef(false);
    const blurTimerRef = useRef<number | null>(null);
    const rafSetRef = useRef(new Set<number>());
    // Track the last value emitted to the parent. An identical focused value is this component's own echo,
    // so skip rebuilding to preserve the caret and IME. Rebuild external changes even while focused.
    const lastEmittedRef = useRef(value);
    const [mention, setMention] = useState<MentionState | null>(null);
    const [activeIndex, setActiveIndex] = useState(0);

    const scheduleFrame = useCallback((fn: () => void) => {
        const id = requestAnimationFrame(() => {
            rafSetRef.current.delete(id);
            fn();
        });
        rafSetRef.current.add(id);
    }, []);

    useEffect(
        () => () => {
            if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
            for (const id of rafSetRef.current) cancelAnimationFrame(id);
            rafSetRef.current.clear();
        },
        [],
    );
    const { preview: imagePreview, openImage } = useImagePreview();
    const previewRevision = useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision);
    const currentReferences = useRef(references);
    useLayoutEffect(() => { currentReferences.current = references; }, [references]);
    const openReferenceImage = useCallback((reference: CanvasResourceReference) => {
        if (!currentReferences.current.some((item) => item.active && item.id === reference.id && item.storageKey === reference.storageKey && item.sourceUrl === reference.sourceUrl && item.signal === reference.signal)) return;
        void openImage({ id: reference.id, storageKey: reference.storageKey, url: reference.sourceUrl, signal: reference.signal });
    }, [openImage]);
    useEffect(() => { for (const reference of references) if (reference.kind === "image") void loadImagePreview(reference.storageKey); }, [references]);
    useLayoutEffect(() => {
        if (imagePreview && !references.some((reference) => reference.active && reference.id === imagePreview.source.id && reference.storageKey === imagePreview.source.storageKey && reference.sourceUrl === imagePreview.source.url && reference.signal === imagePreview.source.signal)) imagePreview.close();
    }, [references, imagePreview]);

    const activeReferences = useMemo(() => references.filter((item) => item.active), [references]);
    const tokens = useMemo(() => parseComposerTokens(bindMentions(value, activeReferences)), [value, activeReferences]);
    const linkState = activeReferences.map(r => r.nodeId + ":" + r.label).join(";");
    const lastLinks = useRef(linkState);
    const candidates = useMemo(() => {
        if (!mention) return [];
        return filterResourceMentionCandidates(activeReferences, mention.query);
    }, [mention, activeReferences]);

    const rebuildEditorDom = useCallback((nextTokens: ReturnType<typeof parseComposerTokens>) => {
        const editor = editorRef.current;
        if (!editor) return;
        editor.textContent = "";
        nextTokens.forEach((token) => {
            if (token.type === "text") {
                editor.append(document.createTextNode(token.value));
                return;
            }
            const reference = activeReferences.find(r => r.nodeId === token.nodeId);
            if (reference) editor.append(createReferenceChip(reference, theme, openReferenceImage));
            else {
                const missing = document.createElement("span");
                missing.dataset.refLabel = token.value;
                missing.contentEditable = "false";
                missing.className = "mx-1 rounded border border-destructive px-1 text-xs text-destructive";
                missing.textContent = "@引用已断开";
                editor.append(missing);
            }
        });
    }, [activeReferences, openReferenceImage, theme]);

    // Rebuild the DOM from value when unfocused, or when a focused value is an external change rather than an emitted echo.
    useEffect(() => {
        const editor = editorRef.current;
        if (!editor || composingRef.current) return;
        if (editor.contains(document.activeElement) && value === lastEmittedRef.current && lastLinks.current === linkState) return;
        lastLinks.current = linkState;
        rebuildEditorDom(tokens);
        lastEmittedRef.current = value;
    }, [tokens, linkState, value, previewRevision, rebuildEditorDom]);

    const emit = (rawNext: string, immediate = false) => {
        const bound = bindMentions(rawNext, activeReferences, { preserveTrailingPartialNumber: !immediate });
        lastEmittedRef.current = bound;
        onChange(bound);
        // 粘贴或输入完成把纯文本 @图 1 / @音频 1 / @视频 1 自动转成了 @[node:...] 芯片时，立即同步刷新 DOM 芯片并将光标置于末尾
        if (bound !== rawNext && editorRef.current) {
            const hadFocus = editorRef.current.contains(document.activeElement) || document.activeElement === editorRef.current;
            rebuildEditorDom(parseComposerTokens(bound));
            if (hadFocus) placeCaretAtEnd(editorRef.current);
        }
    };

    const syncFromEditor = (immediate = false) => {
        const editor = editorRef.current;
        if (!editor) return;
        emit(serializeEditor(editor), immediate);
        if (immediate) closeMention();
        else syncMention();
    };

    const syncMention = () => {
        const text = textBeforeCaret();
        const match = activeQuery.exec(text);
        if (!match || !activeReferences.length) {
            closeMention();
            return;
        }
        setMention({ query: match[1] || "", rect: caretRect() });
        setActiveIndex(0);
    };

    const closeMention = () => {
        setMention(null);
        setActiveIndex(0);
    };

    const insertReference = (reference: CanvasResourceReference) => {
        const editor = editorRef.current;
        if (!editor) return;
        removeActiveMention();
        const chip = createReferenceChip(reference, theme, openReferenceImage);
        const space = document.createTextNode(" ");
        const selection = window.getSelection();
        const range = selection?.rangeCount ? selection.getRangeAt(0) : null;
        if (range) {
            range.insertNode(space);
            range.insertNode(chip);
            range.setStartAfter(space);
            range.collapse(true);
            selection?.removeAllRanges();
            selection?.addRange(range);
        } else {
            editor.append(chip, space);
            placeCaretAtEnd(editor);
        }
        closeMention();
        emit(serializeEditor(editor), true);
    };

    const showPlaceholder = !value.trim();

    return (
        <div className="relative w-full">
            {showPlaceholder && placeholder ? (
                <div className="pointer-events-none absolute left-3 top-2 text-sm leading-5" style={{ color: theme.node.placeholder }}>
                    {placeholder}
                </div>
            ) : null}
            <div
                ref={editorRef}
                contentEditable
                suppressContentEditableWarning
                role="textbox"
                aria-multiline="true"
                className={`${className || ""} overflow-y-auto whitespace-pre-wrap break-words outline-none`}
                style={{ ...style, cursor: "text" }}
                onPaste={event => {
                    // Paste prompt text only. External HTML must never supply node IDs.
                    const plain = event.clipboardData.getData("text/plain");
                    if (!plain) return;
                    event.preventDefault();
                    event.stopPropagation();
                    document.execCommand("insertText", false, normalizePastedPromptText(plain));
                    // 粘贴包含 @图 1 / @视频 1 / @音频 1（含 Windows \r\n 多行文本）的剧本提示词时，立即完成全量引用芯片转换！
                    syncFromEditor(true);
                }}
                onInput={() => {
                    if (!composingRef.current) syncFromEditor();
                }}
                onCompositionStart={() => {
                    composingRef.current = true;
                }}
                onCompositionEnd={() => {
                    composingRef.current = false;
                    syncFromEditor();
                }}
                onKeyDown={(event: KeyboardEvent<HTMLDivElement>) => {
                    event.stopPropagation();
                    if (composingRef.current || isImeComposing(event)) return;
                    if (mention && candidates.length) {
                        if (event.key === "ArrowDown") {
                            event.preventDefault();
                            setActiveIndex((index) => (index + 1) % candidates.length);
                            return;
                        }
                        if (event.key === "ArrowUp") {
                            event.preventDefault();
                            setActiveIndex((index) => (index - 1 + candidates.length) % candidates.length);
                            return;
                        }
                        if (event.key === "Enter") {
                            event.preventDefault();
                            insertReference(candidates[Math.min(activeIndex, candidates.length - 1)]);
                            return;
                        }
                        if (event.key === "Escape") {
                            event.preventDefault();
                            closeMention();
                            return;
                        }
                    }
                    if ((event.key === "Backspace" || event.key === "Delete") && deleteAdjacentReference(event.key)) {
                        event.preventDefault();
                        scheduleFrame(syncFromEditor);
                        return;
                    }
                    if (isPlainEnterKey(event) && onSubmit) {
                        event.preventDefault();
                        syncFromEditor(true);
                        onSubmit();
                        return;
                    }
                    scheduleFrame(syncMention);
                }}
                onBlur={() => {
                    composingRef.current = false;
                    if (editorRef.current) {
                        const raw = serializeEditor(editorRef.current);
                        const bound = bindMentions(raw, activeReferences, { preserveTrailingPartialNumber: false });
                        if (bound !== lastEmittedRef.current) {
                            lastEmittedRef.current = bound;
                            onChange(bound);
                            rebuildEditorDom(parseComposerTokens(bound));
                        }
                    }
                    if (blurTimerRef.current !== null) window.clearTimeout(blurTimerRef.current);
                    blurTimerRef.current = window.setTimeout(() => {
                        blurTimerRef.current = null;
                        closeMention();
                    }, 120);
                }}
            />
            {mention && candidates.length ? (
                <MentionMenu container={editorRef.current?.closest<HTMLElement>('[role="dialog"]') ?? document.body} rect={mention.rect} references={candidates} activeIndex={Math.min(activeIndex, candidates.length - 1)} theme={theme} onSelect={insertReference} />
            ) : null}
            {imagePreview?.url ? <ImagePreview key={imagePreview.url} src={imagePreview.url} alt="引用图片预览" container={editorRef.current?.closest<HTMLElement>('[role="dialog"]') ?? undefined} onClose={imagePreview.close} /> : null}
        </div>
    );
}

function MentionMenu({ container, rect, references, activeIndex, theme, onSelect }: { container: HTMLElement; rect: DOMRect | null; references: CanvasResourceReference[]; activeIndex: number; theme: (typeof canvasThemes)[keyof typeof canvasThemes]; onSelect: (reference: CanvasResourceReference) => void }) {
    const selectedRef = useRef(false);
    const activeItemRef = useRef<HTMLButtonElement | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const [menuHeight, setMenuHeight] = useState(0);

    // 首次显示和筛选后按实际高度定位，避免少量候选项向上展开时远离光标。
    useLayoutEffect(() => {
        setMenuHeight(menuRef.current!.getBoundingClientRect().height);
    }, [references]);

    useEffect(() => {
        activeItemRef.current?.scrollIntoView({ block: "nearest" });
    }, [activeIndex, references]);

    const selectReference = (reference: CanvasResourceReference) => {
        if (selectedRef.current) return;
        selectedRef.current = true;
        onSelect(reference);
    };

    const stopCanvasInteraction = (event: PointerEvent | MouseEvent) => event.stopPropagation();

    const menuWidth = 256;
    const gap = 6;
    const anchor = rect || new DOMRect(16, 16, 0, 0);
    const left = clamp(anchor.left, 8, window.innerWidth - menuWidth - 8);
    const showAbove = anchor.bottom + gap + menuHeight > window.innerHeight && anchor.top - gap - menuHeight >= 0;
    const top = clamp(showAbove ? anchor.top - gap - menuHeight : anchor.bottom + gap, 8, window.innerHeight - menuHeight - 8);

    return createPortal(
        <div
            ref={menuRef}
            data-canvas-resource-mention-menu="true"
            data-canvas-no-zoom
            data-canvas-shortcuts-ignore
            className="fixed z-[1100] max-h-56 w-64 overflow-y-auto rounded-xl border p-1 shadow-2xl backdrop-blur-md"
            style={{ left, top, background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.node.text }}
            onPointerDown={stopCanvasInteraction}
            onMouseDown={stopCanvasInteraction}
            onClick={(event) => event.stopPropagation()}
        >
            {references.map((reference, index) => (
                <button
                    key={reference.id}
                    ref={index === activeIndex ? activeItemRef : undefined}
                    type="button"
                    className="flex w-full min-w-0 items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition"
                    style={{ background: index === activeIndex ? theme.toolbar.activeBg : "transparent", color: index === activeIndex ? theme.toolbar.activeText : theme.node.text }}
                    onPointerDown={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        selectReference(reference);
                    }}
                    onClick={(event) => {
                        event.preventDefault();
                        event.stopPropagation();
                        selectReference(reference);
                    }}
                >
                    <ReferencePreview reference={reference} />
                    <span className="min-w-0 flex-1">
                        <span className="block font-medium">{reference.label}</span>
                        <span className="block truncate opacity-65">{reference.text || reference.title}</span>
                    </span>
                </button>
            ))}
        </div>,
        container,
    );
}

function ReferencePreview({ reference }: { reference: CanvasResourceReference }) {
    const [failed, setFailed] = useState<string>();
    const preview = reference.kind === "image" ? previewUrlFor(reference.storageKey) : undefined;
    if (preview && preview !== failed) return <img src={preview} alt="" onError={() => setFailed(preview)} className="size-9 rounded-md object-cover" />;
    const Icon = reference.kind === "audio" ? Music2 : reference.kind === "video" ? Video : reference.kind === "image" ? ImageIcon : FileText;
    return (
        <span className="grid size-9 shrink-0 place-items-center rounded-md bg-black/10">
            <Icon className="size-4" />
        </span>
    );
}

function createReferenceChip(reference: CanvasResourceReference, theme: (typeof canvasThemes)[keyof typeof canvasThemes], onImagePreview: (reference: CanvasResourceReference) => void) {
    const wrapper = document.createElement(reference.kind === "image" ? "button" : "span");
    wrapper.contentEditable = "false";
    wrapper.dataset.refLabel = reference.kind === "text" ? reference.label : formatConfigReference(reference.nodeId);
    wrapper.title = reference.title;
    if (reference.kind === "image") {
        wrapper.setAttribute("type", "button");
        wrapper.setAttribute("aria-label", `预览${reference.label}`);
        wrapper.className = "mx-px inline-flex h-6 cursor-pointer items-center gap-1 rounded border px-1 text-xs align-middle";
        const preview = previewUrlFor(reference.storageKey);
        if (preview) {
            const image = document.createElement("img");
            image.src = preview;
            image.alt = reference.title;
            image.className = "size-6 rounded object-cover";
            image.onerror = () => image.remove();
            wrapper.appendChild(image);
        }
        wrapper.append(document.createTextNode(reference.label));
        wrapper.addEventListener("pointerdown", (event: Event) => {
            if (!(event instanceof window.PointerEvent) || event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            wrapper.closest<HTMLElement>('[contenteditable="true"]')?.focus({ preventScroll: true });
        });
        wrapper.addEventListener("keydown", (event) => {
            if (event instanceof window.KeyboardEvent && (event.key === "Enter" || event.key === " ")) event.stopPropagation();
        });
        wrapper.addEventListener("click", (event) => {
            event.preventDefault();
            event.stopPropagation();
            onImagePreview(reference);
        });
    } else {
        wrapper.className = "mx-px inline-flex h-6 max-w-40 items-center justify-center overflow-hidden rounded-md border px-1 text-xs leading-none align-middle";
        Object.assign(wrapper.style, { background: theme.toolbar.panel, borderColor: theme.node.stroke, color: theme.node.text } as CSSProperties);
        wrapper.title = reference.text || reference.title;
        const text = document.createElement("span");
        text.className = "block truncate";
        text.textContent = reference.kind === "text" ? reference.text || reference.title : reference.label;
        wrapper.appendChild(text);
    }
    return wrapper;
}

export function normalizePastedPromptText(raw: string): string {
    return raw.replace(/\r\n?/g, "\n").replace(/\uFEFF/g, "");
}

type DomNodeLike = {
    nodeType: number;
    textContent?: string | null;
    nodeName?: string;
    tagName?: string;
    dataset?: { refLabel?: string };
    childNodes?: ArrayLike<DomNodeLike>;
};

const BLOCK_LINE_TAGS = new Set(["DIV", "P", "LI", "BLOCKQUOTE", "PRE", "H1", "H2", "H3", "H4", "H5", "H6"]);

export function serializePromptEditorDom(editor: { childNodes: ArrayLike<DomNodeLike> }): string {
    return serializeNodesLike(editor.childNodes).replace(/\uFEFF/g, "");
}

function serializeEditor(editor: HTMLElement) {
    return serializePromptEditorDom(editor as unknown as { childNodes: ArrayLike<DomNodeLike> });
}

function serializeNodesLike(nodes: ArrayLike<DomNodeLike>) {
    let result = "";
    let prevWasBr = false;
    let hasEmittedNode = false;
    for (let idx = 0; idx < nodes.length; idx++) {
        const node = nodes[idx];
        if (!node) continue;
        if (node.nodeType === 3) {
            const text = (node.textContent || "").replace(/\r\n?/g, "\n");
            if (text.length > 0) {
                result += text;
                prevWasBr = text.endsWith("\n");
                hasEmittedNode = true;
            }
            continue;
        }
        if (node.nodeType !== 1) continue;
        const tag = (node.tagName || node.nodeName || "").toUpperCase();
        const label = node.dataset?.refLabel;
        if (label) {
            result += label;
            prevWasBr = false;
            hasEmittedNode = true;
            continue;
        }
        if (tag === "BR") {
            result += "\n";
            prevWasBr = true;
            hasEmittedNode = true;
            continue;
        }
        const children = node.childNodes ?? [];
        const isBlock = BLOCK_LINE_TAGS.has(tag);
        if (isBlock && hasEmittedNode && !prevWasBr) {
            result += "\n";
        }
        // Chromium 在 contentEditable 空行块内会插入单个占位 <br>，该换行已由块级前导 \n 表达，避免空行翻倍
        const isEmptyBlockPlaceholder =
            isBlock &&
            children.length === 1 &&
            ((children[0]?.tagName || children[0]?.nodeName || "").toUpperCase() === "BR");
        if (!isEmptyBlockPlaceholder && children.length > 0) {
            result += serializeNodesLike(children);
        }
        if (isBlock) {
            prevWasBr = false;
            hasEmittedNode = true;
        }
    }
    return result;
}

function removeActiveMention() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return;
    const range = selection.getRangeAt(0);
    const text = textBeforeCaret();
    const match = activeQuery.exec(text);
    if (!match) return;
    range.setStart(range.startContainer, Math.max(0, range.startOffset - (match[1] || "").length - 1));
    range.deleteContents();
}

// Chips are atomic contentEditable="false" blocks and are removed as a unit with adjacent Backspace/Delete presses.
function deleteAdjacentReference(key: string) {
    const selection = window.getSelection();
    if (!selection?.rangeCount || !selection.isCollapsed) return false;
    const range = selection.getRangeAt(0);
    const target = adjacentReferenceNode(range, key);
    if (!target) return false;
    const nextCaretNode = document.createTextNode("");
    target.replaceWith(nextCaretNode);
    range.setStart(nextCaretNode, 0);
    range.collapse(true);
    selection.removeAllRanges();
    selection.addRange(range);
    return true;
}

function adjacentReferenceNode(range: Range, key: string) {
    const container = range.startContainer;
    const offset = range.startOffset;
    const previous = key === "Backspace";
    if (container.nodeType === Node.TEXT_NODE) {
        const text = container.textContent || "";
        if ((previous && offset > 0) || (!previous && offset < text.length)) return null;
        return findReferenceSibling(container, previous);
    }
    const children = Array.from(container.childNodes);
    return findReferenceSibling(children[previous ? offset - 1 : offset] || container, previous, true);
}

function findReferenceSibling(node: Node, previous: boolean, includeSelf = false): HTMLElement | null {
    let current: Node | null = includeSelf ? node : previous ? node.previousSibling : node.nextSibling;
    while (current && current.nodeType === Node.TEXT_NODE && !(current.textContent || "").trim()) current = previous ? current.previousSibling : current.nextSibling;
    return current instanceof HTMLElement && current.dataset.refLabel ? current : null;
}

function textBeforeCaret() {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return "";
    const range = selection.getRangeAt(0).cloneRange();
    const editor = closestEditor(range.startContainer);
    if (!editor) return "";
    range.setStart(editor, 0);
    return range.toString();
}

function caretRect(): DOMRect | null {
    const selection = window.getSelection();
    if (!selection?.rangeCount) return null;
    const range = selection.getRangeAt(0).cloneRange();
    range.collapse(true);
    const rect = range.getBoundingClientRect();
    if (rect.width || rect.height || rect.left || rect.top) return rect;
    // Empty lines and editors produce a zero-sized range, so fall back to the editor bounds.
    const editor = closestEditor(range.startContainer);
    return editor ? editor.getBoundingClientRect() : null;
}

function closestEditor(node: Node) {
    const element = node instanceof Element ? node : node.parentElement;
    return element?.closest("[contenteditable='true']") || null;
}

function placeCaretAtEnd(element: HTMLElement) {
    const range = document.createRange();
    range.selectNodeContents(element);
    range.collapse(false);
    const selection = window.getSelection();
    selection?.removeAllRanges();
    selection?.addRange(range);
}

function clamp(value: number, min: number, max: number) {
    if (max < min) return min;
    return Math.min(Math.max(value, min), max);
}
