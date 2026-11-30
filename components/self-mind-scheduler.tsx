"use client";

import { useEffect } from "react";
import { hydrateChatStorage } from "@/lib/chat-storage";
import { hydrateKvDb } from "@/lib/kv-db";
import { loadSelfMindStore } from "@/lib/self-mind-storage";
import { tickSelfMind } from "@/lib/self-mind-wake";

const TICK_INTERVAL_MS = 60_000;
/** 晚一点再灌聊天缓存：聊天有几万条消息，抢在首屏前面会卡 */
const FIRST_TICK_DELAY_MS = 20_000;

/**
 * self-mind 的全局计时器：App 开着的时候每分钟看一次「该不该醒」。
 * 只做判断和唤醒，不做别的；关掉总开关就什么都不发生。
 * 没做服务端兜底，页面全关就不醒。
 */
export function SelfMindScheduler() {
    useEffect(() => {
        let cancelled = false;
        let running = false;

        const tick = async () => {
            if (cancelled || running) return;
            // 诊断页不走这套，别让它们替整个 App 灌一遍聊天缓存
            if (typeof window !== "undefined" && window.location.pathname.startsWith("/self-mind")) return;
            if (!window.document.hasFocus() && document.visibilityState !== "visible") return;
            if (!loadSelfMindStore().config.enabled) return;
            running = true;
            try {
                await Promise.allSettled([hydrateKvDb(), hydrateChatStorage()]);
                await tickSelfMind();
            } catch (error) {
                console.warn("[SelfMind] 定时检查失败", error);
            } finally {
                running = false;
            }
        };

        const first = window.setTimeout(() => void tick(), FIRST_TICK_DELAY_MS);
        const timer = window.setInterval(() => void tick(), TICK_INTERVAL_MS);
        return () => {
            cancelled = true;
            window.clearTimeout(first);
            window.clearInterval(timer);
        };
    }, []);

    return null;
}
