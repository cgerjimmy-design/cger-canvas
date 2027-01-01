import { z } from "zod";
import { sha256 } from "./utils/sha256.js";
import type { ModelCapability } from "./models.js";
import { modelCapabilities } from "./models.js";
import type { AgentModelSettings } from "./model-execution.js";

export type ModelListFormat = "openai" | "gemini";

type VideoBand = { first: number; last: number; unit: "second" | "count"; units: number };
type VideoAmounts = Record<string, Record<string, number>>;
export type VideoPrices = {
    duration_units: VideoAmounts;
    video_reference_units?: VideoAmounts;
    rate_bands: Record<string, VideoBand[]>;
    video_reference_bands?: Record<string, VideoBand[]>;
    preview?: boolean;
};

export type VideoLine = {
    model: string;
    code: string;
    unit: "count" | "second";
    number: number;
    defaultResolution?: string;
    hint?: string;
    limits?: { rows: { field: string; label: string; size?: string; detail?: string; formats?: string[]; upload_mib?: number; upload_mb?: number; exclusive?: boolean; min_width?: number; min_height?: number; max_bytes?: number | null; min_seconds?: number | null; max_seconds?: number | null; total_seconds?: number | null }[]; note?: string };
    constraints: {
        frames?: string[]; audio_requires?: string[]; adaptive_requires_image?: boolean;
        mixed_min_seconds?: number | null; mixed_images_over?: number | null;
        combined_av_seconds?: number | null; output_audio_field?: string | null;
    };
    stats?: { sample_count: number; timed_count: number; success_rate?: number | null; avg_latency_ms?: number | null };
};

export type ChannelModel = {
    /** CGER directory metadata, with no credentials or request URLs. */
    catalog?: { line?: VideoLine; videoPrices?: VideoPrices; bucket: number; price: number; fee: string; prices?: Record<string, number>;
        referenceVideo?: Record<string, { multiplier: number; step: number }>; summary: string; warning?: string;
        maxPromptChars?: number; maxPromptBytes?: number; mediaCap?: number; fidelity?: boolean; needsImage?: boolean;
        media?: Record<string, number>; seconds?: number[]; defaultSeconds?: number; resolutions?: string[]; ratios?: string[] };
    unavailable?: boolean;
    legacyLineName?: string;
    name: string;
    capability: ModelCapability;
    /**
     * 新增模型时按名称和用途预选脚本；用户可以重新选择。
     */
    scriptId?: string;
    agentSettings?: AgentModelSettings;
};

export type ModelGroup = {
    /**
     * 分组的稳定标识，模型选择与生成记录使用此标识。
     */
    id: string;
    /**
     * 用于区分不同密钥的分组名称。
     */
    name: string;
    /**
     * 本分组拉取模型和生成时使用的密钥。
     */
    apiKey: string;
    /**
     * 本地服务已保存密钥，页面不会收到其原文。
     */
    hasApiKey?: boolean;
    /**
     * 本分组可用的模型及各自的调用脚本。
     */
    models: ChannelModel[];
};

export type ModelChannel = {
    /**
     * 渠道的稳定标识。
     */
    id: string;
    /**
     * 渠道显示名称。
     */
    name: string;
    /**
     * 渠道内所有分组共用的服务地址。
     */
    baseUrl: string;
    /**
     * 按密钥独立管理的模型分组。
     */
    groups: ModelGroup[];
};

export type ChannelSnapshot = { channels: ModelChannel[] };

/** 每笔任务单独加盐，持久记录不需要保存渠道密钥。 */
export function modelConnectionFingerprint(token: string, channel: ModelChannel, group: ModelGroup) {
    return sha256(new TextEncoder().encode(JSON.stringify([token, channel.id, channel.baseUrl, group.id, group.apiKey])).buffer);
}

export const channelsSchema = z.array(z.object({
    id: z.string(), name: z.string(), baseUrl: z.string(),
    groups: z.array(z.object({
        id: z.string(), name: z.string(), apiKey: z.string(), hasApiKey: z.boolean().optional(),
        models: z.array(z.object({
            name: z.string(), capability: z.enum(modelCapabilities), scriptId: z.string().optional(),
            agentSettings: z.object({ contextWindow: z.number().optional(), reasoningEffort: z.enum(["auto", "low", "medium", "high", "xhigh"]).optional(), autoCompact: z.boolean().optional() }).optional(),
        })),
    })),
}));
