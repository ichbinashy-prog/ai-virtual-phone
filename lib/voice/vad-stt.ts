"use client";

// lib/voice/vad-stt.ts — VAD 自动断句录音 + ElevenLabs Scribe 转写
//
// 替代 iOS 上的 Web Speech：开麦后持续看音量，检测到说话才开始录，静音约
// 750ms 自动收尾，把整段音频交给 Scribe。这样不再调用 SpeechRecognition，
// 绕开 WebKit 317741/321436（播放后 start() 静默挂死）。
//
// 一次会话只处理一句话；说完、转写、交给上层之后由上层决定何时再开麦。

import type { STTCallbacks, STTSession } from "@/lib/stt-service";
import { transcribeElevenLabs, type ElevenLabsSttConfig } from "./elevenlabs-stt";

const SILENCE_MS = 750;
const MIN_SPEECH_MS = 200;
const MAX_UTTERANCE_MS = 20_000;
const NO_SPEECH_TIMEOUT_MS = 18_000;
const CALIBRATION_MS = 250;
const TICK_MS = 50;

export function isVadSttSupported(): boolean {
    return typeof window !== "undefined"
        && !!navigator.mediaDevices?.getUserMedia
        && typeof MediaRecorder !== "undefined"
        && typeof AudioContext !== "undefined";
}

function pickMimeType(): string | undefined {
    const candidates = [
        "audio/webm;codecs=opus",
        "audio/mp4",
        "audio/webm",
        "audio/ogg;codecs=opus",
    ];
    return candidates.find(type => {
        try {
            return MediaRecorder.isTypeSupported(type);
        } catch {
            return false;
        }
    });
}

function errorText(error: unknown): string {
    if (error instanceof DOMException && (error.name === "NotAllowedError" || error.name === "SecurityError")) {
        return "麦克风权限被拒绝，请在浏览器设置里允许后重试";
    }
    if (error instanceof DOMException && error.name === "NotFoundError") {
        return "没有找到可用的麦克风";
    }
    return error instanceof Error ? error.message : "录音启动失败";
}

export function createVadSttSession(
    callbacks: STTCallbacks,
    config: ElevenLabsSttConfig,
): STTSession {
    let aborted = false;
    let done = false;
    let stream: MediaStream | null = null;
    let context: AudioContext | null = null;
    let recorder: MediaRecorder | null = null;
    let timer: number | null = null;
    let chunks: Blob[] = [];

    let speechStarted = false;
    let speechStartedAt = 0;
    let lastVoiceAt = 0;
    let voiceFrames = 0;
    let threshold = 0.02;
    let noiseSum = 0;
    let noiseFrames = 0;
    let calibrating = true;
    let stopping = false;

    const clearTimer = () => {
        if (timer !== null) {
            window.clearInterval(timer);
            timer = null;
        }
    };

    const releaseMic = () => {
        clearTimer();
        try { stream?.getTracks().forEach(track => track.stop()); } catch { /* ignore */ }
        stream = null;
        const ctx = context;
        context = null;
        if (ctx) void ctx.close().catch(() => { /* ignore */ });
    };

    const fail = (message: string) => {
        if (aborted || done) return;
        done = true;
        releaseMic();
        callbacks.onError(message);
    };

    const finish = async (blob: Blob) => {
        if (aborted || done) return;
        done = true;
        releaseMic();
        if (!blob.size) {
            callbacks.onNoSpeech();
            return;
        }
        callbacks.onInterim("识别中…");
        try {
            const text = await transcribeElevenLabs(blob, config);
            if (aborted) return;
            if (text) callbacks.onFinal(text);
            else callbacks.onNoSpeech();
        } catch (error) {
            if (!aborted) callbacks.onError(errorText(error));
        }
    };

    const stopRecorder = () => {
        if (stopping) return;
        stopping = true;
        clearTimer();
        try {
            if (recorder && recorder.state !== "inactive") {
                recorder.stop();
                // Safari 偶尔不派发 onstop；兜底避免麦克风一直挂着
                window.setTimeout(() => {
                    if (!done && !aborted) fail("录音收尾超时，请重试");
                }, 2500);
            } else {
                done = true;
                releaseMic();
                callbacks.onEnd();
            }
        } catch {
            done = true;
            releaseMic();
            callbacks.onEnd();
        }
    };

    const stopWithoutSpeech = () => {
        if (done || aborted) return;
        done = true;
        releaseMic();
        callbacks.onNoSpeech();
    };

    const start = () => {
        if (aborted) return;
        void (async () => {
            try {
                const mediaStream = await navigator.mediaDevices.getUserMedia({
                    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
                }).catch(() => navigator.mediaDevices.getUserMedia({ audio: true }));
                stream = mediaStream;
                if (aborted) {
                    releaseMic();
                    return;
                }

                context = new AudioContext();
                await context.resume().catch(() => { /* iOS 可能返回 suspended，分析仍可用 */ });
                const source = context.createMediaStreamSource(mediaStream);
                const analyser = context.createAnalyser();
                analyser.fftSize = 1024;
                analyser.smoothingTimeConstant = 0.2;
                source.connect(analyser);
                const samples = new Float32Array(analyser.fftSize);

                const mime = pickMimeType();
                const mediaRecorder = mime
                    ? new MediaRecorder(mediaStream, { mimeType: mime })
                    : new MediaRecorder(mediaStream);
                recorder = mediaRecorder;
                mediaRecorder.ondataavailable = event => {
                    if (event.data?.size) chunks.push(event.data);
                };
                mediaRecorder.onstop = () => {
                    const type = mediaRecorder.mimeType || mime || "audio/webm";
                    const blob = new Blob(chunks, { type });
                    chunks = [];
                    void finish(blob);
                };
                mediaRecorder.onerror = () => fail("录音失败，请重试");

                const startedAt = performance.now();
                timer = window.setInterval(() => {
                    if (aborted || done) return;
                    analyser.getFloatTimeDomainData(samples);
                    let sum = 0;
                    for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
                    const rms = Math.sqrt(sum / samples.length);
                    const now = performance.now();

                    if (now - startedAt < CALIBRATION_MS) {
                        noiseSum += rms;
                        noiseFrames += 1;
                        return;
                    }
                    if (calibrating) {
                        const floor = noiseFloor(noiseSum, noiseFrames);
                        threshold = Math.min(0.08, Math.max(0.012, floor * 3));
                        calibrating = false;
                    }

                    if (!speechStarted) {
                        if (rms > threshold) {
                            voiceFrames += 1;
                            if (voiceFrames >= 2) {
                                speechStarted = true;
                                speechStartedAt = now;
                                lastVoiceAt = now;
                                try {
                                    mediaRecorder.start(100);
                                } catch {
                                    fail("无法开始录音");
                                    return;
                                }
                                callbacks.onInterim("");
                            }
                        } else {
                            voiceFrames = 0;
                        }
                        if (!speechStarted && now - startedAt >= NO_SPEECH_TIMEOUT_MS) {
                            stopWithoutSpeech();
                        }
                        return;
                    }

                    if (rms > threshold) lastVoiceAt = now;
                    const spokenFor = now - speechStartedAt;
                    if (spokenFor >= MAX_UTTERANCE_MS
                        || (now - lastVoiceAt >= SILENCE_MS && spokenFor >= MIN_SPEECH_MS)) {
                        stopRecorder();
                    }
                }, TICK_MS);
            } catch (error) {
                fail(errorText(error));
            }
        })();
    };

    return {
        start,
        stop: () => {
            if (done || aborted) return;
            if (speechStarted) stopRecorder();
            else {
                done = true;
                releaseMic();
                callbacks.onEnd();
            }
        },
        abort: () => {
            aborted = true;
            done = true;
            clearTimer();
            try {
                if (recorder && recorder.state !== "inactive") recorder.stop();
            } catch { /* ignore */ }
            releaseMic();
        },
        isSupported: isVadSttSupported(),
    };
}

function noiseFloor(sum: number, frames: number): number {
    return frames > 0 ? sum / frames : 0.004;
}
