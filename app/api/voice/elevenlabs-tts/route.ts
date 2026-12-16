import { NextResponse } from "next/server";
import { proxyFetch } from "@/lib/proxy-fetch";

export const runtime = "nodejs";
export const maxDuration = 60;

const DEFAULT_BASE_URL = "https://api.elevenlabs.io";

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

function errorHint(status: number, payload: unknown): string {
    const detail = (payload as { detail?: { status?: string } } | null)?.detail;
    const detailStatus = detail?.status;
    if (detailStatus === "quota_exceeded") return "额度不足，请检查账户余额";
    if (status === 401) return "密钥无效或已过期";
    if (status === 403) return "密钥缺少权限，或当前套餐无法使用此音色／模型";
    if (status === 404) return "音色或模型不存在，请重新同步或检查 ID";
    if (status === 429) return "请求过于频繁或额度受限，请稍后重试";
    return "请检查模型、音色和参数，或稍后重试";
}

export async function POST(request: Request) {
    try {
        const body = await request.json().catch(() => null);
        const apiKey = typeof body?.apiKey === "string" ? body.apiKey.trim() : "";
        const path = typeof body?.path === "string" ? body.path : "";
        const payload = body?.payload;
        if (!apiKey) return NextResponse.json({ error: "缺少 ElevenLabs API Key" }, { status: 400 });
        if (!path.startsWith("/v1/text-to-speech/") || path.includes("..")) {
            return NextResponse.json({ error: "非法的 ElevenLabs 语音路径" }, { status: 400 });
        }
        if (!payload || typeof payload !== "object") {
            return NextResponse.json({ error: "缺少语音请求体" }, { status: 400 });
        }

        const base = normalizeBaseUrl(body?.baseUrl);
        const target = new URL(base + path);
        if (target.origin !== new URL(base).origin) {
            return NextResponse.json({ error: "非法的 ElevenLabs 语音地址" }, { status: 400 });
        }

        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 45_000);
        try {
            const upstream = await proxyFetch(target.href, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Accept: "audio/mpeg",
                    "xi-api-key": apiKey,
                },
                body: JSON.stringify(payload),
                signal: controller.signal,
                cache: "no-store",
            });

            if (!upstream.ok) {
                const text = await upstream.text().catch(() => "");
                let parsed: unknown = null;
                try { parsed = text ? JSON.parse(text) : null; } catch { /* upstream may return plain text */ }
                const message = errorHint(upstream.status, parsed);
                return NextResponse.json({ error: `ElevenLabs (${upstream.status})：${message}`, detail: parsed }, { status: upstream.status });
            }

            const audio = await upstream.arrayBuffer();
            if (!audio.byteLength) {
                return NextResponse.json({ error: "ElevenLabs 返回了空音频" }, { status: 502 });
            }
            const requestId = upstream.headers.get("request-id") || upstream.headers.get("x-request-id") || "";
            return new NextResponse(audio, {
                status: 200,
                headers: {
                    "Content-Type": upstream.headers.get("content-type") || "audio/mpeg",
                    "Cache-Control": "no-store",
                    ...(requestId ? { "X-ElevenLabs-Request-Id": requestId } : {}),
                },
            });
        } catch (error) {
            if (controller.signal.aborted) {
                return NextResponse.json({ error: "ElevenLabs 请求超时（45 秒）" }, { status: 504 });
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
