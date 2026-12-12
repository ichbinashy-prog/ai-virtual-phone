// lib/voice/elevenlabs-stt.ts — ElevenLabs Scribe 整段转写（VAD 录音用）
//
// 不走浏览器 Web Speech：iOS Safari 在音频播放结束后再 start() 会静默挂死
// （WebKit bug 317741 / 321436），所以通话改成 MediaRecorder 录一段、VAD 断句，
// 再把整段音频交给 Scribe。这里只放配置解析和客户端请求。

import { loadBindingConfig, loadVoiceConfigs, resolveBinding } from "@/lib/settings-storage";
import type { VoiceApiConfig } from "@/lib/settings-types";

export type ElevenLabsSttConfig = {
    baseUrl: string;
    apiKey: string;
    model: string;
};

const DEFAULT_SCRIBE_MODEL = "scribe_v2";
const DEFAULT_BASE_URL = "https://api.elevenlabs.io";
const TRANSCRIBE_TIMEOUT_MS = 45_000;

function toSttConfig(config: VoiceApiConfig | undefined | null): ElevenLabsSttConfig | null {
    if (!config || config.provider !== "ElevenLabs") return null;
    const apiKey = config.apiKey?.trim();
    if (!apiKey) return null;
    const model = config.sttModel?.trim();
    return {
        baseUrl: (config.baseUrl?.trim() || DEFAULT_BASE_URL).replace(/\/+$/, ""),
        apiKey,
        // 允许用户在语音方案里手填其它 Scribe 版本；填了非 Scribe 模型则回默认值。
        model: model && /^scribe_/i.test(model) ? model : DEFAULT_SCRIBE_MODEL,
    };
}

/**
 * 解析可用于转写的 ElevenLabs 配置：优先角色绑定的语音方案，否则取第一个
 * 填了 key 的 ElevenLabs 方案。None 表示没有可用配置。
 */
export function resolveElevenLabsSttConfig(characterId?: string): ElevenLabsSttConfig | null {
    const configs = loadVoiceConfigs();
    if (characterId) {
        const slot = resolveBinding(loadBindingConfig(), characterId, "chat");
        const bound = configs.find(c => c.id === slot.voiceConfigId);
        const fromBound = toSttConfig(bound);
        if (fromBound) return fromBound;
    }
    for (const config of configs) {
        const found = toSttConfig(config);
        if (found) return found;
    }
    return null;
}

function fileExtension(type: string): string {
    const lower = (type || "").toLowerCase();
    if (lower.includes("mp4")) return "mp4";
    if (lower.includes("ogg")) return "ogg";
    if (lower.includes("wav")) return "wav";
    if (lower.includes("webm")) return "webm";
    return "webm";
}

/**
 * 把一段录音交给同源代理转写。代理负责带 key 出境，避免手机直连跨境 TLS。
 */
export async function transcribeElevenLabs(
    blob: Blob,
    config: ElevenLabsSttConfig,
): Promise<string> {
    if (!blob.size) return "";

    const form = new FormData();
    form.set("file", blob, `speech.${fileExtension(blob.type)}`);
    form.set("apiKey", config.apiKey);
    form.set("baseUrl", config.baseUrl);
    form.set("model", config.model);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), TRANSCRIBE_TIMEOUT_MS);
    try {
        const response = await fetch("/api/voice/elevenlabs-stt", {
            method: "POST",
            body: form,
            signal: controller.signal,
            cache: "no-store",
        });
        const payload = await response.json().catch(() => null) as {
            text?: unknown;
            error?: unknown;
        } | null;
        if (!response.ok) {
            const message = typeof payload?.error === "string" ? payload.error : `转写失败（${response.status}）`;
            throw new Error(message);
        }
        return typeof payload?.text === "string" ? payload.text.trim() : "";
    } catch (error) {
        if (error instanceof DOMException && error.name === "AbortError") {
            throw new Error("语音转写超时，请检查网络后重试");
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}
