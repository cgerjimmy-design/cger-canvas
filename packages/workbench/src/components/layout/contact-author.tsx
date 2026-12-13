import type { CSSProperties } from "react";
import { ArrowUpRight, MessageCircle, X } from "lucide-react";
import { Popover as RadixPopover } from "radix-ui";
import { Popover, PopoverContent, PopoverTrigger } from "@infinite-canvas/plugin-sdk/ui/popover";
import { CGER_SITE } from "@workbench/constant/env";

export function ContactAuthor({ style }: { style?: CSSProperties }) {
    return <Popover>
        <PopoverTrigger asChild>
            <button type="button" aria-label="联系作者" title="联系作者 · CGER 中转站" style={style}
                className="inline-flex h-7 shrink-0 cursor-pointer items-center gap-1.5 rounded-md px-1.5 text-xs font-medium text-foreground hover:bg-muted">
                <MessageCircle className="size-4" /><span className="hidden lg:inline">联系作者</span>
            </button>
        </PopoverTrigger>
        <PopoverContent align="end" sideOffset={10} collisionPadding={10} aria-label="联系作者 · CGER 中转站" data-canvas-shortcuts-ignore
            className="max-h-[var(--radix-popover-content-available-height)] w-80 max-w-[calc(100vw-20px)] overflow-y-auto rounded-2xl p-5 shadow-xl">
            <div className="flex items-center justify-between">
                <h2 className="text-base font-semibold">CGER 中转站</h2>
                <RadixPopover.Close aria-label="关闭联系作者" className="grid size-7 cursor-pointer place-items-center rounded-full hover:bg-muted"><X className="size-4" /></RadixPopover.Close>
            </div>
            <p className="mt-2 text-sm leading-6">从分镜图到成片，先看模型价格，再决定这一镜怎么拍。</p>
            <a href={CGER_SITE + "#models"} target="_blank" rel="noopener noreferrer" className="mt-3 flex items-center justify-center gap-1 rounded-lg bg-primary py-2.5 text-sm font-medium text-primary-foreground hover:opacity-90">
                查看模型与价格 <ArrowUpRight className="size-4" />
            </a>
            <a href={CGER_SITE} target="_blank" rel="noopener noreferrer" className="mt-2 block text-center text-xs text-muted-foreground hover:underline">{CGER_SITE}</a>
            <div className="mt-4 border-t pt-4 text-center">
                <h3 className="text-sm font-semibold">微信扫码联系作者</h3>
                <img src="/icons/cger-contact.png" width="180" height="180" alt="CGER 画布作者微信二维码" className="mx-auto my-2 rounded-xl border" />
                <p className="text-xs leading-5 text-muted-foreground">加好友请备注「画布」和你想做的镜头。<br />请勿发送 API Key 或存储密钥。</p>
            </div>
        </PopoverContent>
    </Popover>;
}
