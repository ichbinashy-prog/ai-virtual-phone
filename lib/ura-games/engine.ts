// lib/ura-games/engine.ts
// Ura 复刻版玩法（诊疗室 · 弹幕求生）的宿主侧运行时：
//  ·  API 走小手机的全局默认接口配置（与角色绑定无关，像独家特调一样是独立世界）
//  ·  两款游戏共用一份桥接，各自有独立的文风设置
//  ·  文风只追加在 system prompt 末尾，不改游戏自身的规则与输出格式要求

import { sendLLMRequest } from "../chat-engine";
import { kvGet, kvSet, registerKvMigration } from "../kv-db";
import type { LLMMessage } from "../llm-prompt-assembler";
import { loadApiConfigs, loadBindingConfig } from "../settings-storage";
import type { ApiConfig, PresetConfig } from "../settings-types";

export type UraGameId = "medical_room" | "danmu_survival";

export const URA_GAMES: Record<UraGameId, { title: string; path: string }> = {
    medical_room: { title: "诊疗室 · 塔医疗部", path: "/ura/medical-room/index.html" },
    danmu_survival: { title: "弹幕求生 · 末日三十天", path: "/ura/danmu-survival/index.html" },
};

export const URA_PROMPT_APP_ID = "ura-games";
const URA_PROMPT_TAGS = ["ura-games"];

/** 每款游戏一份文风文本，键在 kv-db（IndexedDB）里，随备份一起走 */
const STYLE_KEY = "ai_phone_ura_style_v1";
registerKvMigration(STYLE_KEY);

type UraStyleMap = Partial<Record<UraGameId, string>>;

function readStyleMap(): UraStyleMap {
    try {
        const raw = kvGet(STYLE_KEY);
        if (!raw) return {};
        const parsed: unknown = JSON.parse(raw);
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
        return parsed as UraStyleMap;
    } catch {
        return {};
    }
}

export function loadUraStyle(gameId: UraGameId): string {
    const value = readStyleMap()[gameId];
    return typeof value === "string" ? value : "";
}

export function saveUraStyle(gameId: UraGameId, style: string): void {
    const map = readStyleMap();
    const trimmed = style.trim();
    if (trimmed) map[gameId] = trimmed;
    else delete map[gameId];
    kvSet(STYLE_KEY, JSON.stringify(map));
}

/** 对局用的 API 配置：全局默认接口（与角色绑定无关） */
export function resolveUraApiConfig(): ApiConfig | null {
    const binding = loadBindingConfig();
    const configs = loadApiConfigs();
    const id = binding.globalDefaults.apiConfigId;
    if (id) {
        const found = configs.find((c) => c.id === id);
        if (found) return found;
    }
    return configs[0] ?? null;
}

const STYLE_GUARD =
    "下面的要求只改变你输出文字的文风、语气与描写方式，不得改变游戏规则、剧情事实、数值结算或规定的输出格式" +
    "（JSON、<horae>、<memory>、[OPTIONS]、[TRUST] 等标记必须照常输出）。";

export function appendUraStyle(systemPrompt: string, style: string): string {
    const trimmed = style.trim();
    if (!trimmed) return systemPrompt;
    const block = `【文风要求（只影响叙述风格）】\n${STYLE_GUARD}\n${trimmed}`;
    return systemPrompt ? `${systemPrompt}\n\n${block}` : block;
}

function buildUraPreset(maxTokens?: number, temperature?: number): PresetConfig {
    const now = Date.now();
    const safeTemperature =
        typeof temperature === "number" && Number.isFinite(temperature) ? temperature : 0.9;
    const safeMaxTokens =
        typeof maxTokens === "number" && Number.isFinite(maxTokens) && maxTokens > 0
            ? Math.floor(maxTokens)
            : 900;
    return {
        id: "ura-game",
        name: "Ura 玩法",
        createdAt: now,
        updatedAt: now,
        temperature: safeTemperature,
        top_p: 1,
        top_k: 0,
        frequency_penalty: 0,
        presence_penalty: 0,
        repetition_penalty: 1,
        openai_max_tokens: safeMaxTokens,
        openai_max_context: 32000,
        enabled_generation_parameters: ["temperature", "max_tokens"],
        prompts: [],
    };
}

export type UraBridgeRequest = {
    systemPrompt?: string;
    messages?: Array<{ role: string; content: string }>;
    maxTokens?: number;
    temperature?: number;
};

/** 桥接调用：iframe 里的游戏把一轮模型请求交给这里，用全局 API 发出去 */
export async function runUraModel(gameId: UraGameId, request: UraBridgeRequest): Promise<string> {
    const config = resolveUraApiConfig();
    if (!config) {
        throw new Error("还没有可用的 API：先去小手机的「设置 → API」配一个默认接口");
    }
    const style = loadUraStyle(gameId);
    const rawSystem = typeof request.systemPrompt === "string" ? request.systemPrompt : "";
    const systemPrompt = appendUraStyle(rawSystem, style);

    const messages: LLMMessage[] = [];
    if (systemPrompt) messages.push({ role: "system", content: systemPrompt });
    const incoming = Array.isArray(request.messages) ? request.messages : [];
    for (const item of incoming) {
        if (!item || typeof item.content !== "string") continue;
        if (item.role !== "user" && item.role !== "assistant") continue;
        messages.push({ role: item.role, content: item.content });
    }

    return sendLLMRequest(
        config,
        buildUraPreset(request.maxTokens, request.temperature),
        messages,
        [],
        undefined,
        {
            skipOutputRegex: true,
            appId: URA_PROMPT_APP_ID,
            appTags: URA_PROMPT_TAGS,
        },
    );
}
