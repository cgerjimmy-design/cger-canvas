import { modelCapabilityLabels } from "@workbench/constant/labels";
import { CheckIcon, ChevronDownIcon, Search, X } from "lucide-react";
import { selectedVideoPrice } from "@workbench/lib/canvas/video-price";
import { categories, displayBucket, displayModelName } from "@workbench/lib/cger-catalog";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";

import { ModelFamilyTabs, useModelFamilies } from "./model-families";
import { ModelIcon } from "@workbench/components/model-icon";
import { Input } from "@infinite-canvas/plugin-sdk/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { cn } from "@infinite-canvas/plugin-sdk/ui/utils";
import type { ModelCapability } from "@infinite-canvas/shared/models";
import { encodeGroupModel, findGroupModel, modelOptionLabel, modelOptionName, selectableModelsByCapability, type AiConfig } from "@workbench/stores/use-config-store";

type ModelPickerProps = {
    hasVideoReference?: boolean;
    id?: string;
    groupId?: string;
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    className?: string;
    fullWidth?: boolean;
    placeholder?: string;
    onMissingConfig?: () => void;
};

export function ModelPicker({ hasVideoReference = false, id, groupId, config, value, onChange, capability, className, fullWidth = false, placeholder, onMissingConfig }: ModelPickerProps) {
    const pickerId = useId();
    const triggerRef = useRef<HTMLButtonElement>(null);
    const searchInput = useRef<HTMLInputElement>(null);
    const list = useRef<HTMLDivElement>(null);
    const [open, setOpen] = useState(false);
    const [side, setSide] = useState<"top" | "bottom">("bottom");
    const [align, setAlign] = useState<"start" | "end">("start");
    const [search, setSearch] = useState("");
    const [activeIndex, setActiveIndex] = useState(0);
    const options = useMemo(() => {
        const values = new Set(selectableModelsByCapability(config, capability));
        if (config.channelMode === "local" && !capability && value) values.add(value);
        return [...values].flatMap(id => {
            const found = findGroupModel(config, id);
            if (groupId && found?.group.id !== groupId) return [];
            const provider = found ? `${found.channel.name} · ${found.group.name}` : "";
            const catalog = found?.model?.catalog;
            const name = found?.model ? displayModelName(found.model) : modelOptionName(id);
            return [{ id, name, provider, catalog, groupId: found?.group.id }];
        });
    }, [capability, config, groupId, value]);
    const { visible, tags, counts, family, setFamily } = useModelFamilies(options, search);
    const choice = value && findGroupModel(config, value);
    const current = choice && choice.model?.catalog?.line ? options.find(item => item.id === encodeGroupModel(choice.group.id, choice.model!.name))?.id ?? value : value || "";
    const selected = options.some(item => item.id === current) ? current : "";
    const resetList = () => {
        setActiveIndex(0);
        if (list.current) list.current.scrollTop = 0;
    };
    const pickerPlaceholder = placeholder || "选择模型";

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    const choose = (model: string) => {
        onChange(model);
        setOpen(false);
    };
    const moveActive = (delta: number) => {
        if (!visible.length) return;
        const index = activeIndex < 0 ? visible.findIndex(item => item.id === current) : activeIndex;
        const next = Math.min(Math.max(index + delta, 0), visible.length - 1);
        setActiveIndex(next);
        (list.current?.querySelectorAll('[role="option"]')[next] as HTMLElement | undefined)?.scrollIntoView({ block: "nearest" });
    };

    return (
        <Popover
            open={open}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local") onMissingConfig?.();
                if (nextOpen) {
                    window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId }));
                    setSearch("");
                    setFamily("");
                    setActiveIndex(-1);
                    const rect = triggerRef.current?.getBoundingClientRect();
                    if (rect) {
                        // 打开时确定方向，之后筛选不再触发翻转。
                        const spaceBelow = window.innerHeight - rect.bottom;
                        const width = Math.max(448, rect.width);
                        setSide(spaceBelow >= 450 || spaceBelow >= rect.top ? "bottom" : "top");
                        setAlign(rect.left + width > window.innerWidth - 12 && rect.right - width >= 12 ? "end" : "start");
                    }
                }
                setOpen(nextOpen);
            }}
        >
            <PopoverTrigger asChild>
                <button
                    id={id}
                    aria-label={groupId ? "CGER 模型" : undefined}
                    ref={triggerRef}
                    type="button"
                    className={cn(
                        "flex h-8 max-w-full items-center justify-between gap-2 rounded-md border border-input bg-transparent px-2.5 text-sm font-normal transition-colors outline-none select-none focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-ring/40 data-[state=open]:border-ring data-[state=open]:ring-2 data-[state=open]:ring-ring/20 dark:bg-input/30 dark:hover:bg-input/50 [&_svg]:shrink-0",
                        fullWidth ? "w-full min-w-0" : "w-fit min-w-[9rem]",
                        className,
                    )}
                    onMouseDown={(event) => event.stopPropagation()}
                    onPointerDown={(event) => event.stopPropagation()}
                    title={selected ? modelOptionLabel(config, selected) : pickerPlaceholder}
                >
                    <ModelIcon model={selected} />
                    <span className="min-w-0 flex-1 truncate text-left">{selected ? options.find(item => item.id === selected)?.name : current ? capability === "video" ? "请重新选择线路" : "请先选择模型" : pickerPlaceholder}</span>
                    <ChevronDownIcon className="pointer-events-none size-4 text-muted-foreground" />
                </button>
            </PopoverTrigger>
            <PopoverContent
                data-canvas-no-zoom
                className="z-[1200] flex max-h-[var(--radix-popover-content-available-height)] max-w-[calc(100vw-24px)] flex-col overflow-hidden rounded-xl border bg-popover p-0 shadow-lg"
                style={{ width: "max(28rem, var(--radix-popover-trigger-width))" }}
                align={align}
                side={side}
                sideOffset={6}
                collisionPadding={10}
                onOpenAutoFocus={(event) => {
                    event.preventDefault();
                    searchInput.current?.focus();
                }}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="flex shrink-0 flex-col gap-1 border-b border-border/60 p-2">
                    <div className="flex items-center gap-1 px-2">
                        <Search className="size-4 shrink-0 text-muted-foreground" />
                        <Input
                            ref={searchInput}
                            value={search}
                            onChange={(event) => {
                                setSearch(event.target.value);
                                resetList();
                            }}
                            onKeyDown={(event) => {
                                if (event.nativeEvent.isComposing) return;
                                if (event.key === "ArrowDown") {
                                    event.preventDefault();
                                    moveActive(1);
                                } else if (event.key === "ArrowUp") {
                                    event.preventDefault();
                                    moveActive(-1);
                                } else if (event.key === "Enter" && visible[activeIndex]) {
                                    event.preventDefault();
                                    choose(visible[activeIndex].id);
                                }
                            }}
                            aria-label="搜索模型或渠道"
                            placeholder={capability === "video" ? "搜索模型、线路、按条或按秒" : "搜索模型或渠道"}
                            className="h-8 border-0 bg-transparent px-2 shadow-none focus-visible:ring-0 dark:bg-transparent"
                        />
                        {search && <button type="button" aria-label="清空搜索" className="rounded p-1 text-muted-foreground hover:bg-accent"
                            onClick={() => { setSearch(""); resetList(); searchInput.current?.focus(); }}><X className="size-4" /></button>}
                    </div>
                    <ModelFamilyTabs tags={tags} family={family} onChange={name => {
                        setFamily(name);
                        resetList();
                        searchInput.current?.focus({ preventScroll: true });
                    }} />
                </div>
                <div ref={list} role="listbox" aria-label="模型列表" className="thin-scrollbar min-h-0 max-h-80 overflow-y-auto overscroll-contain p-1">
                    {visible.map(({ id: model, name, provider, catalog: info }, index) => {
                        const bucket = displayBucket(info);
                        const heading = (info || counts.size > 1) && (!index || displayBucket(visible[index-1].catalog) !== bucket);
                        return <Fragment key={model}>
                        {heading && <div className="sticky top-0 z-10 flex items-center gap-2 bg-popover/95 px-2 py-1.5 text-xs font-medium text-muted-foreground backdrop-blur">
                            {categories[bucket]}<span className="tabular-nums">{counts.get(bucket)}</span>
                        </div>}
                        <button
                            type="button"
                            role="option"
                            aria-selected={model === current}
                            title={modelOptionLabel(config, model)}
                            className={cn("flex w-full scroll-mt-8 items-center gap-2 rounded-md px-1.5 py-1.5 text-left text-sm outline-none", (index === activeIndex || (activeIndex < 0 && model === current)) ? "bg-accent text-accent-foreground" : "hover:bg-accent hover:text-accent-foreground")}
                            onMouseMove={event => {
                                // Filtering and keyboard scrolling can put another row
                                // beneath a stationary pointer. Only real motion may take over.
                                if (event.movementX || event.movementY) setActiveIndex(index);
                            }}
                            onClick={() => choose(model)}
                        >
                            <ModelIcon model={model} />
                            <span className="min-w-0 flex-1">
                                <span className="block font-medium [overflow-wrap:anywhere]">{name}</span>
                                {info?.summary && <span className="block whitespace-normal break-words text-xs leading-5 text-muted-foreground">{info.summary}</span>}
                                {info?.warning && <span className="block text-xs text-amber-700 dark:text-amber-400">{info.warning}</span>}
                                {provider && <span className="block truncate text-xs text-muted-foreground">{provider}</span>}
                            </span>
                            {info && <span className="max-w-32 shrink-0 text-right text-xs font-semibold tabular-nums">{selectedVideoPrice(info, config.vquality, Number(config.videoSeconds || info.defaultSeconds), hasVideoReference)}</span>}
                            {model === current ? <CheckIcon className="size-4 shrink-0" /> : null}
                        </button>
                        </Fragment>;
                    })}
                    {visible.length ? null : <div className="px-2 py-3 text-sm text-muted-foreground">{options.length ? "没有匹配的模型" : emptyModelLabel(config, capability)}</div>}
                </div>
            </PopoverContent>
        </Popover>
    );
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability) {
    const label = capability ? modelCapabilityLabels[capability] : "";
    if (capability && config.models.length) return `请先在渠道里为${label}指定模型`;
    return config.models.length ? `暂无匹配的${label}模型` : "请先到配置里添加渠道和模型";
}
