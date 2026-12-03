"use client";

import { useEffect } from "react";
import { hydrateKvDb } from "@/lib/kv-db";
import { loadSelfMindStore } from "@/lib/self-mind-storage";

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
                // 聊天缓存动辄几万条消息，动态加载：独立页面不该为它付首屏。
                const { hydrateChatStorage } = await import("@/lib/chat-storage");
                await Promise.allSettled([hydrateKvDb(), hydrateChatStorage()]);
                // 动态加载：唤醒逻辑牵着整条聊天引擎，别让每一页首屏都付这个钱。
                const { tickSelfMind } = await import("@/lib/self-mind-wake");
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
