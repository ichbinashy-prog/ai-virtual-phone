import { NextResponse } from "next/server";
import { proxyFetch } from "@/lib/proxy-fetch";

export const runtime = "nodejs";
export const maxDuration = 60;

const DEFAULT_BASE_URL = "https://api.elevenlabs.io";
const MAX_AUDIO_BYTES = 20 * 1024 * 1024;

function normalizeBaseUrl(value: unknown): string {
    const raw = typeof value === "string" && value.trim() ? value.trim() : DEFAULT_BASE_URL;
    const url = new URL(raw);
    if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
        throw new Error("ElevenLabs 接口地址须为不含账号、查询参数的 HTTPS 地址");
    }
    const host = url.hostname.toLowerCase();
    if (host === "localhost" || host === "::1" || /^(127\.|10\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(host)) {
        throw new Error("ElevenLabs 接口地址不能指向内网");
    }
    return url.href.replace(/\/+$/, "").replace(/\/v[12]$/, "");
}

function errorMessage(status: number, payload: unknown): string {
    const detail = (payload as { detail?: unknown } | null)?.detail;
    const detailStatus = (detail as { status?: string } | undefined)?.status;
    if (detailStatus === "quota_exceeded") return "额度不足，请检查 ElevenLabs 账户余额";
    if (status === 401) return "密钥无效或已过期";
    if (status === 403) return "密钥缺少权限，或当前套餐无法使用 Scribe";
    if (status === 429) return "请求过于频繁或额度受限，请稍后重试";
    if (status === 422) {
        const message = (detail as { message?: string } | undefined)?.message;
        return message ? `音频无法转写：${message.slice(0, 200)}` : "音频格式或参数不被 Scribe 接受";
    }
    return `转写失败（${status}），请检查模型、密钥和网络`;
}

export async function POST(request: Request) {
    try {
        const form = await request.formData().catch(() => null);
        const file = form?.get("file");
        if (!(file instanceof Blob) || file.size === 0) {
            return NextResponse.json({ error: "缺少录音文件" }, { status: 400 });
        }
        if (file.size > MAX_AUDIO_BYTES) {
            return NextResponse.json({ error: "录音文件过大（上限 20MB）" }, { status: 413 });
        }

        const apiKey = typeof form?.get("apiKey") === "string" ? String(form.get("apiKey")).trim() : "";
        if (!apiKey) return NextResponse.json({ error: "缺少 ElevenLabs API Key" }, { status: 400 });

        const rawModel = typeof form?.get("model") === "string" ? String(form.get("model")).trim() : "";
        const model = rawModel && /^scribe_/i.test(rawModel) ? rawModel : "scribe_v2";
        const languageCode = typeof form?.get("languageCode") === "string" ? String(form.get("languageCode")).trim() : "";

        const base = normalizeBaseUrl(form?.get("baseUrl"));
        const target = new URL(base + "/v1/speech-to-text");

        const upstreamForm = new FormData();
        upstreamForm.set("file", file, file instanceof File && file.name ? file.name : "speech.webm");
        upstreamForm.set("model_id", model);
        upstreamForm.set("tag_audio_events", "false");
        if (/^[a-z]{2,3}$/i.test(languageCode)) upstreamForm.set("language_code", languageCode);

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 50_000);
        try {
            const upstream = await proxyFetch(target.href, {
                method: "POST",
                headers: { "xi-api-key": apiKey },
                body: upstreamForm,
                signal: controller.signal,
                cache: "no-store",
            });

            const payload = await upstream.json().catch(() => null) as { text?: unknown; detail?: unknown } | null;
            if (!upstream.ok) {
                return NextResponse.json(
                    { error: errorMessage(upstream.status, payload), detail: payload?.detail },
                    { status: upstream.status },
                );
            }

            const text = typeof payload?.text === "string" ? payload.text.trim() : "";
            return NextResponse.json({ text });
        } catch (error) {
            if (controller.signal.aborted) {
                return NextResponse.json({ error: "转写超时（50 秒）" }, { status: 504 });
            }
            throw error;
        } finally {
            clearTimeout(timer);
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return NextResponse.json({ error: message }, { status: 500 });
    }
}
