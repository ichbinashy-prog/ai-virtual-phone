/**
 * 语音通话的 TTS 播放队列。
 *
 * LLM 每吐出一句，调用方就 enqueue 一句；这里负责：
 * - 立刻开始合成（最多同时 2 句在飞），边合成边等前一句播完；
 * - 严格按句子顺序播放，避免抢话；
 * - stop() 时清空队列、掐掉正在播的音频、丢弃迟到的合成结果。
 *
 * 只负责"一句一段音频"的客户端流水线；真正的 PCM 流式合成是下一步。
 */

import { synthesizeSpeech } from "@/lib/tts-service";
import type { VoiceApiConfig } from "@/lib/settings-types";

export type SpeechPlayback = {
    promise: Promise<void>;
    abort: () => void;
};

export type SpeechQueueOptions = {
    voiceConfig: VoiceApiConfig;
    play: (blob: Blob) => SpeechPlayback;
    /** 第一段音频真正开始播放时触发（用于把状态切到"对方正在说话"）；参数是这句 TTS 的耗时。 */
    onFirstAudio?: (ttsMs: number) => void;
    onError?: (error: unknown, text: string) => void;
    /** 同时合成上限，默认 2：首句优先，后面最多再预取一句。 */
    maxInFlight?: number;
    /** 测试/替换用；默认走 tts-service.synthesizeSpeech。 */
    synthesize?: (text: string, voiceConfig: VoiceApiConfig, context?: SpeechSynthesisContext) => Promise<Blob | null>;
};

export type SpeechSynthesisContext = {
    previousText?: string;
    nextText?: string;
    previousRequestIds?: string[];
    onRequestId?: (requestId: string) => void;
};

export type SpeechQueue = {
    enqueue: (text: string) => void;
    stop: () => void;
    /** 等队列播完（含已在合成中的句子）。stop 后立即 resolve。 */
    drain: () => Promise<void>;
    /** 是否已经有过音频开始播放。 */
    hasPlayed: () => boolean;
};

type QueueItem = {
    text: string;
    promise?: Promise<Blob | null>;
    synthMs?: number;
    requestId?: string;
};

export function createSpeechQueue(options: SpeechQueueOptions): SpeechQueue {
    const { voiceConfig, play, onFirstAudio, onError } = options;
    const synthesize = options.synthesize ?? synthesizeSpeech;
    const maxInFlight = Math.max(1, options.maxInFlight ?? 2);

    const items: QueueItem[] = [];
    let head = 0;
    let started = 0;
    let inFlight = 0;
    let playing = false;
    let stopped = false;
    let pumping = false;
    let playedAny = false;
    let currentAbort: (() => void) | null = null;
    const idleWaiters: (() => void)[] = [];

    const isIdle = () => head >= items.length && !playing;

    const settleIdle = () => {
        if (!isIdle() || pumping) return;
        for (const resolve of idleWaiters.splice(0)) resolve();
    };

    const startSynthesis = () => {
        while (
            !stopped
            && started < items.length
            && started - head < maxInFlight
            && inFlight < maxInFlight
        ) {
            const index = started;
            const item = items[started++];
            const startedAt = performance.now();
            const previousText = index > 0 ? items[index - 1]?.text : undefined;
            const nextText = items[index + 1]?.text;
            const previousRequestIds = items
                .slice(0, index)
                .map(prev => prev.requestId)
                .filter((id): id is string => !!id)
                .slice(-3);
            inFlight++;
            item.promise = synthesize(item.text, voiceConfig, {
                previousText,
                nextText,
                previousRequestIds,
                onRequestId: requestId => { item.requestId = requestId; },
            })
                .then(blob => {
                    item.synthMs = performance.now() - startedAt;
                    return blob;
                })
                .catch(error => {
                    onError?.(error, item.text);
                    return null;
                })
                .finally(() => {
                    inFlight--;
                });
        }
    };

    const pump = async () => {
        if (pumping || stopped) return;
        pumping = true;
        try {
            while (!stopped && head < items.length) {
                const item = items[head];
                startSynthesis();

                let blob: Blob | null = null;
                try {
                    blob = item.promise ? await item.promise : null;
                } catch (error) {
                    onError?.(error, item.text);
                }
                if (stopped) return;

                head++;
                // 上一句开始播时立刻预取下一句，别等播完再合成。
                startSynthesis();
                if (blob) {
                    playing = true;
                    if (!playedAny) {
                        playedAny = true;
                        onFirstAudio?.(item.synthMs ?? 0);
                    }
                    try {
                        const playback = play(blob);
                        currentAbort = playback.abort;
                        await playback.promise;
                    } catch (error) {
                        onError?.(error, item.text);
                    } finally {
                        currentAbort = null;
                        playing = false;
                    }
                }
                startSynthesis();
            }
        } finally {
            pumping = false;
            settleIdle();
        }
    };

    return {
        enqueue(text: string) {
            if (stopped) return;
            const trimmed = text.trim();
            if (!trimmed) return;
            items.push({ text: trimmed });
            startSynthesis();
            void pump();
        },
        stop() {
            if (stopped) return;
            stopped = true;
            items.length = 0;
            try { currentAbort?.(); } catch { /* ignore */ }
            currentAbort = null;
            playing = false;
            for (const resolve of idleWaiters.splice(0)) resolve();
        },
        drain() {
            if (stopped || isIdle()) return Promise.resolve();
            return new Promise<void>(resolve => idleWaiters.push(resolve));
        },
        hasPlayed: () => playedAny,
    };
}
