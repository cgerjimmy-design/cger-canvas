type NativeKeyboardEventLike = {
    isComposing?: boolean;
    keyCode?: number;
    which?: number;
};

export type KeyboardEventLike = NativeKeyboardEventLike & {
    key?: string;
    code?: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    metaKey?: boolean;
    altKey?: boolean;
    target?: EventTarget | null;
    composedPath?: () => EventTarget[];
    nativeEvent?: NativeKeyboardEventLike & {
        target?: EventTarget | null;
        composedPath?: () => EventTarget[];
    };
};

let activeImeComposition = false;
let trailingImeEndPending = false;
let trailingImeTimer: ReturnType<typeof setTimeout> | null = null;
let listenersInstalled = false;

function clearTrailingImeEnd() {
    trailingImeEndPending = false;
    if (trailingImeTimer !== null) {
        clearTimeout(trailingImeTimer);
        trailingImeTimer = null;
    }
}

export function resetImeCompositionState() {
    activeImeComposition = false;
    clearTrailingImeEnd();
}

function ensureGlobalImeTracking() {
    if (listenersInstalled || typeof window === "undefined" || typeof window.addEventListener !== "function") return;
    listenersInstalled = true;
    window.addEventListener(
        "compositionstart",
        () => {
            clearTrailingImeEnd();
            activeImeComposition = true;
        },
        true,
    );
    window.addEventListener(
        "compositionend",
        () => {
            const wasComposing = activeImeComposition;
            activeImeComposition = false;
            if (!wasComposing) return;
            // WebKit / WKWebView can fire compositionend right before the terminating keydown in the same turn.
            trailingImeEndPending = true;
            if (trailingImeTimer !== null) clearTimeout(trailingImeTimer);
            trailingImeTimer = setTimeout(() => {
                trailingImeEndPending = false;
                trailingImeTimer = null;
            }, 0);
        },
        true,
    );
    window.addEventListener("blur", resetImeCompositionState);
}

ensureGlobalImeTracking();

const IME_TRAILING_KEYS = new Set([
    "Enter",
    "Escape",
    "Backspace",
    "Delete",
    " ",
    "Spacebar",
    "Shift",
    "0",
    "1",
    "2",
    "3",
    "4",
    "5",
    "6",
    "7",
    "8",
    "9",
]);

export function isImeComposing(event: KeyboardEventLike) {
    ensureGlobalImeTracking();
    const nativeEvent = event.nativeEvent;
    if (
        event.isComposing ||
        nativeEvent?.isComposing ||
        event.keyCode === 229 ||
        event.which === 229 ||
        nativeEvent?.keyCode === 229 ||
        nativeEvent?.which === 229 ||
        event.key === "Process" ||
        event.key === "Dead"
    ) {
        return true;
    }
    if (activeImeComposition) return true;
    if (
        trailingImeEndPending &&
        (IME_TRAILING_KEYS.has(event.key ?? "") || event.code === "Space" || Boolean(event.code && /^Digit\d$/.test(event.code)))
    ) {
        clearTrailingImeEnd();
        return true;
    }
    return false;
}

/**
 * 统一解析跨平台撤销/重做快捷键：
 * - 撤销：Cmd+Z / Ctrl+Z
 * - 重做：Cmd+Shift+Z / Ctrl+Shift+Z，以及 Windows 标准 Ctrl+Y（并兼容 Cmd+Y）
 * 输入法组词期间（含 keyCode === 229 / Process）一律返回 null 绝不误触。
 */
export function resolveHistoryShortcut(event: KeyboardEventLike): "undo" | "redo" | null {
    if (isImeComposing(event)) return null;
    if (!(event.metaKey || event.ctrlKey) || event.altKey) return null;
    const key = (event.key ?? "").toLowerCase();
    if (key === "z" || event.code === "KeyZ") {
        return event.shiftKey ? "redo" : "undo";
    }
    if (!event.shiftKey && (key === "y" || event.code === "KeyY")) {
        return "redo";
    }
    return null;
}

export function isPlainEnterKey(event: KeyboardEventLike) {
    return event.key === "Enter" && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && !isImeComposing(event);
}

export type EditableTargetCheckOptions = {
    includeButtons?: boolean;
    includeCanvasIgnore?: boolean;
    includeDialogs?: boolean;
};

const EDITABLE_ROLES = new Set(["textbox", "searchbox", "combobox", "spinbutton"]);
const BUTTON_ROLES = new Set(["button", "menuitem", "menuitemcheckbox", "menuitemradio", "option", "tab", "switch", "slider"]);
const DIALOG_ROLES = new Set(["dialog", "alertdialog", "menu", "listbox"]);

function isElementLike(value: unknown): value is Element {
    return Boolean(value && typeof value === "object" && "nodeType" in value && (value as Node).nodeType === 1 && typeof (value as Element).tagName === "string");
}

function isContentEditableElement(element: Element): boolean {
    if ("isContentEditable" in element && (element as HTMLElement).isContentEditable === true) return true;
    const attr = element.getAttribute?.("contenteditable");
    if (attr === null || attr === undefined) return false;
    const normalized = attr.trim().toLowerCase();
    return normalized === "" || normalized === "true" || normalized === "plaintext-only";
}

function collectCandidateElements(event: Pick<KeyboardEventLike, "target" | "composedPath" | "nativeEvent">): Element[] {
    const result: Element[] = [];
    const seen = new Set<Element>();
    const pushChain = (start: unknown) => {
        let current: unknown = start;
        while (current) {
            if (isElementLike(current)) {
                if (!seen.has(current)) {
                    seen.add(current);
                    result.push(current);
                }
                const parent = current.parentElement ?? (current.getRootNode?.() as ShadowRoot | undefined)?.host ?? null;
                current = parent;
            } else if (typeof current === "object" && current !== null && "host" in current) {
                current = (current as ShadowRoot).host;
            } else {
                break;
            }
        }
    };

    const path = event.composedPath?.() ?? event.nativeEvent?.composedPath?.();
    if (Array.isArray(path)) {
        for (const item of path) {
            if (isElementLike(item) && !seen.has(item)) {
                seen.add(item);
                result.push(item);
            }
        }
    }
    pushChain(event.target ?? event.nativeEvent?.target);

    if (typeof document !== "undefined" && document.activeElement) {
        let active: Element | null = document.activeElement;
        while (active) {
            pushChain(active);
            const shadow: ShadowRoot | null | undefined = (active as HTMLElement & { shadowRoot?: ShadowRoot | null }).shadowRoot;
            const nextActive: Element | null = shadow?.activeElement ?? null;
            if (!nextActive || nextActive === active) break;
            active = nextActive;
        }
    }
    return result;
}

export function isEditableEventTarget(
    event: Pick<KeyboardEventLike, "target" | "composedPath" | "nativeEvent">,
    options: EditableTargetCheckOptions = {},
): boolean {
    const { includeButtons = false, includeCanvasIgnore = false, includeDialogs = false } = options;
    const elements = collectCandidateElements(event);
    for (const el of elements) {
        const tag = el.tagName.toUpperCase();
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
        if (isContentEditableElement(el)) return true;

        const role = el.getAttribute?.("role")?.trim().toLowerCase();
        if (role && EDITABLE_ROLES.has(role)) return true;

        if (includeButtons) {
            if (tag === "BUTTON" || (tag === "A" && el.hasAttribute?.("href")) || tag === "SUMMARY") return true;
            if (role && BUTTON_ROLES.has(role)) return true;
        }

        if (includeCanvasIgnore) {
            if (el.hasAttribute?.("data-canvas-no-zoom") || el.hasAttribute?.("data-canvas-shortcuts-ignore")) return true;
        }

        if (includeDialogs) {
            if (tag === "DIALOG" && el.hasAttribute?.("open")) return true;
            if (role && DIALOG_ROLES.has(role)) return true;
        }
    }
    return false;
}
