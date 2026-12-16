"use client";

import { useState, useRef, useEffect, useCallback } from "react";
import { ChatSession, ChatMessage, loadChatMessages, pushChatMessage, getLatestCharacterStateValues } from "@/lib/chat-storage";
import { getStatusRegionConfig, isCustomStatusRegionActive } from "@/lib/chat-status-region";
import type { StateValue } from "@/lib/chat-storage";
import { parseStateValues, mergeStateValues } from "@/lib/state-value-parser";
import { parseAIResponse } from "@/lib/rich-message-parser";
import { buildChatPromptMessages, generateChatCompletion, flattenCompletionResult, trimPromptToTokenBudget, ChatEngineError, type ChatPromptSnapshot } from "@/lib/chat-engine";
import { resolveUserIdentity } from "@/lib/settings-storage";
import { estimateTokens } from "@/lib/token-counter";
import { cancelFollowUp } from "@/lib/follow-up-service";
import { createSTTSession, type STTCallbacks, type STTSession } from "@/lib/stt-service";
import { resolveVoiceConfig, playAudioBlob, playAudioBlobViaMediaElement, setCallAudioSessionActive, suspendTtsAudio } from "@/lib/tts-service";
import { isCallRecordingSupported, resolveCloudSttConfig } from "@/lib/stt-cloud";
import { useHoldToTalk } from "./use-hold-to-talk";
import { suspendKeepAliveForCall, resumeKeepAliveAfterCall } from "@/lib/use-weixin-bridge";
import { BilingualTextBlock } from "./message-bubble";
import type { Character } from "@/lib/character-types";
import { useCallKeyboardOffsetStyle } from "./use-call-keyboard-offset";
import { CallSttWarningDialog, hideCallSttWarningPermanently, isCallSttWarningHidden } from "./call-stt-warning-dialog";
import { isAndroidBrowser, isIOSDevice } from "./voice-input-platform";
import { CallVolumeControl } from "./call-volume-control";
import { startIncomingCallVibration } from "@/lib/call-vibration";
import { createSpeechQueue, type SpeechQueue } from "@/lib/voice/speech-queue";
import { extractSpeechText, StreamingSpeechBuffer } from "@/lib/voice/speech-stream";
import { createVadSttSession, isVadSttSupported } from "@/lib/voice/vad-stt";
import { resolveElevenLabsSttConfig, type ElevenLabsSttConfig } from "@/lib/voice/elevenlabs-stt";

// 通话场景优先实时：v3 / multilingual_v2 单句合成太慢，Flash 又偏薄，
// 折中走 Turbo v2.5（音色不变，延迟比 Flash 多约 100ms）。
const CALL_ELEVENLABS_MODEL = "eleven_turbo_v2_5";
// Turbo 默认语速仍偏快：放慢到 0.85；稳定性拉到 0.95，压住句间的语气漂移。
const CALL_SPEECH_SPEED = 0.85;
const CALL_STABILITY = 0.95;

// ── Types ───────────────────────────────────────────

type CallState =
    | "CONNECTING"
    | "IDLE"
    | "USER_SPEAKING"
    | "PROCESSING"
    | "AI_SPEAKING"
    | "ENDED";

type SubtitleEntry = {
    id: string;
    role: "user" | "assistant";
    text: string;
};

type VoiceCallScreenProps = {
    session: ChatSession;
    character: Character;
    onEnd: () => void;
    onConnect?: () => void;
    initiator?: "user" | "character";
    /** 通话是否处于缩小的悬浮窗状态：暂停麦克风监听/计时/语音播放，仅显示背景+名字 */
    minimized?: boolean;
    /** 点击左上角返回键：请求缩小为悬浮窗（通话逻辑冻结，不挂断） */
    onMinimize?: () => void;
    /** 点击悬浮窗：请求恢复为全屏通话界面 */
    onRestore?: () => void;
};

// ── Component ───────────────────────────────────────

export function VoiceCallScreen({ session, character, onEnd, onConnect, initiator = "user", minimized = false, onMinimize, onRestore }: VoiceCallScreenProps) {
    // iOS 保留 Web Speech 免提 + Web Audio 播放（麦克风会话共存的老方案）；
    // 其余设备改「按住说话 + 云端转写」，播放走媒体元素（音量键可控、无静音拨键坑）。
    // 没配 OpenAI 兼容识别时回落旧行为（安卓=文字输入）。
    const iosDeviceRef = useRef(isIOSDevice());
    const iosDevice = iosDeviceRef.current;
    // iOS 不再用 Web Speech：播放后 start() 会被 WebKit 静默挂死。改用
    // MediaRecorder 录一句 + Scribe 转写；没有 ElevenLabs 配置时仍回落旧逻辑。
    const vadSttConfigRef = useRef<ElevenLabsSttConfig | null | undefined>(undefined);
    if (vadSttConfigRef.current === undefined) {
        // ?stt=legacy 强制回旧 Web Speech，线上出问题时可以不带新代码回退
        const forceLegacy = typeof window !== "undefined"
            && new URLSearchParams(window.location.search).get("stt") === "legacy";
        vadSttConfigRef.current = iosDevice && !forceLegacy && isVadSttSupported()
            ? resolveElevenLabsSttConfig(session.contactId)
            : null;
    }
    const vadSttConfig = vadSttConfigRef.current;
    const holdToTalkRef = useRef(
        !iosDeviceRef.current && isCallRecordingSupported() && resolveCloudSttConfig(session.contactId) !== null,
    );
    const holdToTalk = holdToTalkRef.current;
    const androidTextInputOnlyRef = useRef(isAndroidBrowser() && !holdToTalkRef.current);
    const androidTextInputOnly = androidTextInputOnlyRef.current;
    // 通话内连续多句共用同一个 AudioContext：句间不 suspend，整轮播完再挂起。
    // 否则 iOS 每句都要重新 resume，后面的句子会静音或卡住。
    const playCallAudio = useCallback(
        (blob: Blob) => iosDevice ? playAudioBlob(blob, { suspendAfter: false }) : playAudioBlobViaMediaElement(blob),
        [iosDevice],
    );
    const keyboardOffsetStyle = useCallKeyboardOffsetStyle();
    const [callState, setCallState] = useState<CallState>("CONNECTING");
    const hasConnectedRef = useRef(false);
    const [callDuration, setCallDuration] = useState(0);
    const [subtitles, setSubtitles] = useState<SubtitleEntry[]>([]);
    const [interimText, setInterimText] = useState("");
    const [isMuted, setIsMuted] = useState(false);
    const [inputMode, setInputMode] = useState<"voice" | "text">(() => androidTextInputOnly ? "text" : "voice");
    const [typedText, setTypedText] = useState("");
    const [bgImageResolved, setBgImageResolved] = useState<string | null>(null);
    const [showSttWarning, setShowSttWarning] = useState(false);
    const [debugLine, setDebugLine] = useState("");
    const debugEnabledRef = useRef(typeof window !== "undefined" && new URLSearchParams(window.location.search).has("voiceDebug"));

    const sttRef = useRef<STTSession | null>(null);
    const speechQueueRef = useRef<SpeechQueue | null>(null);
    const turnAbortRef = useRef<AbortController | null>(null);
    const timerRef = useRef<NodeJS.Timeout | null>(null);
    const callStartRef = useRef<number>(0);
    const pausedAtRef = useRef<number | null>(null);
    const minimizedRef = useRef(false);
    const isMutedRef = useRef(false);
    const stateRef = useRef<string>("CONNECTING");
    const interimTextRef = useRef<string>("");  // ref 版本，闭包安全
    const sttWarningShownRef = useRef(false);
    const subtitleScrollRef = useRef<HTMLDivElement>(null);
    const messagesRef = useRef<ChatMessage[]>([]);
    // 通话上下文快照：开始时组装一次，之后只追加本通电话的 user/assistant。
    const promptSnapshotRef = useRef<ChatPromptSnapshot | null>(null);
    const promptSnapshotPromiseRef = useRef<Promise<ChatPromptSnapshot> | null>(null);
    const callTurnsRef = useRef<ChatMessage[]>([]);
    const _initUi = resolveUserIdentity(session.contactId, "chat");
    const userNameRef = useRef<string>(_initUi?.name || "你");

    // Keep refs in sync
    useEffect(() => {
        // 换会话时丢弃上一通电话的快照
        promptSnapshotRef.current = null;
        promptSnapshotPromiseRef.current = null;
        callTurnsRef.current = [];
    }, [session.id]);

    useEffect(() => { stateRef.current = callState; }, [callState]);
    useEffect(() => { minimizedRef.current = minimized; }, [minimized]);
    useEffect(() => { isMutedRef.current = isMuted; }, [isMuted]);

    // 缩小为悬浮窗：冻结通话——停止监听、打断在播放的语音
    useEffect(() => {
        if (!minimized) return;
        if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
        setInterimText("");
        speechQueueRef.current?.stop();
        speechQueueRef.current = null;
        if (window.speechSynthesis) window.speechSynthesis.cancel();
    }, [minimized]);

    // 来电等待接听：循环振动（开关在聊天主页，iOS 网页不支持自动无效果）
    useEffect(() => {
        if (initiator !== "character" || callState !== "CONNECTING") return;
        const stop = startIncomingCallVibration();
        return stop;
    }, [initiator, callState]);

    // Pause WeChat keep-alive while the call holds the mic/audio; restore on exit.
    useEffect(() => {
        suspendKeepAliveForCall();
        return () => { resumeKeepAliveAfterCall(); };
    }, []);

    // 通话音频会话 + 卸载兜底：不经挂断键退出（返回聊天页/切会话/组件被销毁）时，
    // 把识别、在途播放与音频会话全部释放。此前识别的自动重启循环在卸载后条件
    // 恒成立（stateRef 停在 IDLE），会在后台无限自我重启，麦克风永不归还，
    // 整页音频被钉在通话模式（语音条/试听音量巨大且音量键失灵）。
    useEffect(() => {
        setCallAudioSessionActive(true);
        return () => {
            stateRef.current = "ENDED";
            turnAbortRef.current?.abort();
            turnAbortRef.current = null;
            if (sttRef.current) { sttRef.current.abort(); sttRef.current = null; }
            speechQueueRef.current?.stop();
            speechQueueRef.current = null;
            setCallAudioSessionActive(false);
        };
    }, []);
    useEffect(() => { interimTextRef.current = interimText; }, [interimText]);

    const showSttCompatibilityWarning = useCallback(() => {
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttWarningShownRef.current || isCallSttWarningHidden()) return;
        sttWarningShownRef.current = true;
        setShowSttWarning(true);
    }, [androidTextInputOnly]);

    const handleNeverShowSttWarning = useCallback(() => {
        hideCallSttWarningPermanently();
        setShowSttWarning(false);
    }, []);

    // Scroll subtitles to bottom on change
    useEffect(() => {
        if (subtitleScrollRef.current) {
            subtitleScrollRef.current.scrollTop = subtitleScrollRef.current.scrollHeight;
        }
    }, [subtitles, interimText]);

    // ── Resolve voiceBackground from IndexedDB ──────

    useEffect(() => {
        if (!session.voiceBackground) {
            setBgImageResolved(null);
            return;
        }
        if (session.voiceBackground.startsWith("data:") || session.voiceBackground.startsWith("http")) {
            setBgImageResolved(session.voiceBackground);
            return;
        }
        // IndexedDB ID
        import("@/lib/chat-asset-storage").then(({ getChatImageFromIndexedDB }) => {
            getChatImageFromIndexedDB(session.voiceBackground!).then(dataUrl => {
                if (dataUrl) setBgImageResolved(dataUrl);
            });
        });
    }, [session.voiceBackground]);

    // ── Call timer ───────────────────────────────────

    useEffect(() => {
        if (callState === "CONNECTING" || callState === "ENDED") return;

        if (!callStartRef.current) {
            callStartRef.current = Date.now();
        }

        // 缩小为悬浮窗：冻结计时显示，不再推进
        if (minimized) {
            if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null; }
            if (pausedAtRef.current === null) pausedAtRef.current = Date.now();
            return;
        }
        // 从悬浮窗恢复：把冻结期间流逝的时间补回起点，避免时长跳变
        if (pausedAtRef.current !== null) {
            callStartRef.current += Date.now() - pausedAtRef.current;
            pausedAtRef.current = null;
        }

        timerRef.current = setInterval(() => {
            setCallDuration(Math.floor((Date.now() - callStartRef.current) / 1000));
        }, 1000);

        return () => {
            if (timerRef.current) clearInterval(timerRef.current);
        };
    }, [callState, minimized]);

    // ── Connecting animation (3s fake dial) ─────────

    useEffect(() => {
        cancelFollowUp(session.id);

        // Resolve user name
        const ui = resolveUserIdentity(session.contactId, "chat");
        userNameRef.current = ui?.name || "你";

        // Load existing messages for context
        messagesRef.current = loadChatMessages(session.id);

        // Insert system message (skip if already exists from strict mode remount)
        const lastMsg = messagesRef.current[messagesRef.current.length - 1];
        const initRole = initiator === "character" ? "assistant" : "user";
        if (!lastMsg || !(lastMsg.content.includes("发起了语音通话"))) {
            const callMsg = initiator === "character"
                ? `[我向${userNameRef.current}发起了语音通话]`
                : `[我向${character.name}发起了语音通话]`;
            const sysMsg = pushChatMessage({
                sessionId: session.id,
                role: initRole,
                content: callMsg,
            });
            messagesRef.current = [...messagesRef.current, sysMsg];
        }

        // User-initiated: auto-connect after 3s fake dial
        // Character-initiated: wait for user to accept
        let connectTimer: NodeJS.Timeout | undefined;
        if (initiator !== "character") {
            connectTimer = setTimeout(() => {
                setCallState("IDLE");
            }, 3000);
        }

        return () => {
            if (connectTimer) clearTimeout(connectTimer);
            if (timerRef.current) clearInterval(timerRef.current);
        };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // Track first connect
    useEffect(() => {
        if (callState !== "CONNECTING" && !hasConnectedRef.current) {
            hasConnectedRef.current = true;
        }
    }, [callState]);

    // ── Format time MM:SS ───────────────────────────

    const formatTime = (seconds: number) => {
        const m = Math.floor(seconds / 60);
        const s = seconds % 60;
        return `${m.toString().padStart(2, "0")}:${s.toString().padStart(2, "0")}`;
    };

    // ── State label ─────────────────────────────────

    const stateLabel = (): string => {
        switch (callState) {
            case "CONNECTING": return initiator === "character" ? "来电..." : "正在呼叫...";
            case "IDLE": return isMuted ? "已静音" : "通话中";
            case "USER_SPEAKING": return "正在聆听...";
            case "PROCESSING": return "对方正在思考...";
            case "AI_SPEAKING": return "对方正在说话...";
            case "ENDED": return "通话已结束";
        }
    };

    // ── AI response processing (same logic as chat-room) ──

    const processAIResponse = useCallback((aiResponseText: string): { cleanParts: string[]; stateValues: StateValue[] } => {
        // Use shared parseAIResponse for full rich media support (stickers, quotes, etc.)
        const previousState = getLatestCharacterStateValues(session.contactId);

        const { parts, stateValues, freshStateValues, statusPanel, innerMonologue } = parseAIResponse(aiResponseText, previousState);

        // 自定义状态栏渲染戳：不盖的话 custom 模式下 [状态栏] 原文按 markdown 渲染，看着像掉格式
        const statusRegionMode = statusPanel && isCustomStatusRegionActive(getStatusRegionConfig(session.id))
            ? ("custom" as const)
            : undefined;

        // Filter out non-chat action types (voice_call, video_call, poke, etc.)
        const chatParts = parts.filter(p =>
            !p.mediaType || !["voice_call", "video_call", "poke", "accept_red_packet", "decline_red_packet", "accept_transfer", "decline_transfer"].includes(p.mediaType)
        );

        // Save messages to storage
        if (chatParts.length === 0 && (statusPanel || innerMonologue)) {
            const aiMsg = pushChatMessage({
                sessionId: session.id,
                role: "assistant",
                content: "",
                statusPanel,
                statusRegionMode,
                innerMonologue,
                stateValues: stateValues.length > 0 ? stateValues : undefined,
                freshStateValues,
            });
            messagesRef.current = [...messagesRef.current, aiMsg];
        } else {
            const newMsgs = chatParts.map((part, idx) =>
                pushChatMessage({
                    sessionId: session.id,
                    role: "assistant",
                    content: part.content,
                    mediaType: part.mediaType,
                    mediaData: part.mediaData,
                    statusPanel: idx === 0 && statusPanel ? statusPanel : undefined,
                    statusRegionMode: idx === 0 && statusPanel ? statusRegionMode : undefined,
                    innerMonologue: idx === 0 && innerMonologue ? innerMonologue : undefined,
                    stateValues: idx === 0 && stateValues.length > 0 ? stateValues : undefined,
                    freshStateValues: idx === 0 ? freshStateValues : undefined,
                })
            );
            messagesRef.current = [...messagesRef.current, ...newMsgs];
        }

        // Return clean text parts for TTS (exclude rich media content)
        const cleanParts = chatParts
            .filter(p => !p.mediaType && p.content.trim())
            .map(p => p.content);

        return { cleanParts, stateValues };
    }, [session.id, session.contactId]);

    // ── Full conversation turn ──────────────────────

    const ensurePromptSnapshot = useCallback((): Promise<ChatPromptSnapshot> => {
        if (promptSnapshotRef.current) return Promise.resolve(promptSnapshotRef.current);
        if (!promptSnapshotPromiseRef.current) {
            promptSnapshotPromiseRef.current = buildChatPromptMessages(
                session,
                messagesRef.current,
                { appTags: ["chat", "voice"], voiceContext: true },
            ).then(snapshot => {
                promptSnapshotRef.current = snapshot;
                return snapshot;
            }).catch(error => {
                promptSnapshotPromiseRef.current = null;
                throw error;
            });
        }
        return promptSnapshotPromiseRef.current;
    }, [session]);

    const runConversationTurn = useCallback(async (userText?: string) => {
        // 同一时间只保留一轮：旧轮次的流与播放全部作废
        turnAbortRef.current?.abort();
        const turnAbort = new AbortController();
        turnAbortRef.current = turnAbort;
        speechQueueRef.current?.stop();
        speechQueueRef.current = null;

        // 0. 首次通话轮先把 prompt 快照建好，避免用户消息被算进快照又追加一次
        const promptSnapshot = await ensurePromptSnapshot();

        // 1. Save user message (skip for initial greeting)
        if (userText) {
            const userMsg = pushChatMessage({
                sessionId: session.id,
                role: "user",
                content: userText,
            });
            messagesRef.current = [...messagesRef.current, userMsg];
            callTurnsRef.current = [...callTurnsRef.current, userMsg];

            // Add user subtitle
            setSubtitles(prev => [...prev, { id: userMsg.id, role: "user", text: userText }]);
        }

        // 2. Switch to PROCESSING
        setCallState("PROCESSING");
        setInterimText("");

        const previousState = getLatestCharacterStateValues(session.contactId);
        const voiceConfig = resolveVoiceConfig(session.contactId);
        const callVoiceConfig = voiceConfig?.provider === "ElevenLabs"
            ? {
                ...voiceConfig,
                model: CALL_ELEVENLABS_MODEL,
                speechSpeed: Math.min(voiceConfig.speechSpeed ?? 1, CALL_SPEECH_SPEED),
                elevenLabs: {
                    ...voiceConfig.elevenLabs,
                    stability: Math.max(voiceConfig.elevenLabs?.stability ?? 0.5, CALL_STABILITY),
                },
            }
            : voiceConfig;
        const speechBuffer = new StreamingSpeechBuffer();
        let rawStreamText = "";
        let previewTimer = 0;
        let previewSubtitleId: string | null = null;
        let previewText = "";

        // 临时诊断：?voiceDebug=1 时在左上角显示"首字/首句/首声"时间，用来判断流式是否真的生效
        const turnStart = performance.now();
        let firstDeltaAt = 0;
        let firstSentenceAt = 0;
        let firstAudioAt = 0;
        let deltaCount = 0;
        let usedFallback = false;
        let lastTtsMs = 0;
        let ctxTokens = 0;
        const paintDebug = (ttsMs?: number) => {
            if (!debugEnabledRef.current) return;
            if (ttsMs) lastTtsMs = ttsMs;
            const at = (t: number) => t ? `${((t - turnStart) / 1000).toFixed(2)}s` : "—";
            const tts = lastTtsMs ? ` · TTS ${(lastTtsMs / 1000).toFixed(2)}s` : "";
            const ctx = ctxTokens ? ` · ctx ${(ctxTokens / 1000).toFixed(1)}k` : "";
            setDebugLine(`流式${at(firstDeltaAt)} · 首句${at(firstSentenceAt)} · 首声${at(firstAudioAt)}${tts} · delta ${deltaCount}${ctx}${usedFallback ? " · 回退整段" : ""}`);
        };

        const queue = callVoiceConfig ? createSpeechQueue({
            voiceConfig: callVoiceConfig,
            play: playCallAudio,
            // ElevenLabs 按套餐限并发；两句同时请求会被服务端挂起（实测每句 30s）。
            // 单句顺序合成，下一句在上一句播放时预取，速度不受影响。
            maxInFlight: callVoiceConfig.provider === "ElevenLabs" ? 1 : 2,
            onFirstAudio: (ttsMs) => {
                if (!firstAudioAt) firstAudioAt = performance.now();
                paintDebug(ttsMs);
                if (stateRef.current !== "ENDED" && !minimizedRef.current) setCallState("AI_SPEAKING");
            },
            onError: (error) => console.warn("[VoiceCall] TTS failed:", error),
        }) : null;
        if (queue) speechQueueRef.current = queue;

        const showPreview = (cleaned: string) => {
            if (!cleaned || stateRef.current === "ENDED") return;
            if (!previewSubtitleId) {
                const id = `ai-stream-${Date.now()}`;
                previewSubtitleId = id;
                setSubtitles(prev => [...prev, { id, role: "assistant", text: cleaned }]);
            } else if (cleaned !== previewText) {
                const id = previewSubtitleId;
                setSubtitles(prev => prev.map(item => item.id === id ? { ...item, text: cleaned } : item));
            }
            previewText = cleaned;
        };

        const speakSentences = (sentences: string[]) => {
            if (!queue || minimizedRef.current) return;
            if (sentences.length && !firstSentenceAt) {
                firstSentenceAt = performance.now();
                paintDebug();
            }
            for (const sentence of sentences) queue.enqueue(sentence);
        };

        const refreshSpeech = () => {
            const cleaned = extractSpeechText(rawStreamText, previousState);
            if (!cleaned) return;
            showPreview(cleaned);
            speakSentences(speechBuffer.update(cleaned));
        };

        // 流式增量可能每几十毫秒来一次；解析+切句按 10fps 合并，别在手机上每小时烧 CPU
        const scheduleSpeech = () => {
            if (previewTimer) return;
            previewTimer = window.setTimeout(() => {
                previewTimer = 0;
                refreshSpeech();
            }, 100);
        };

        // 2w 是「近期对话」的预算，system（角色卡/记忆/世界书）另算，别把记忆挤没。
        const systemTokens = promptSnapshot.llmMessages.reduce((sum, message) => {
            if (message.role !== "system") return sum;
            const content = typeof message.content === "string"
                ? message.content
                : JSON.stringify(message.content ?? "");
            return sum + estimateTokens(content);
        }, 0);
        const prebuiltPrompt = () => {
            const messages = trimPromptToTokenBudget(
                [...promptSnapshot.llmMessages, ...callTurnsRef.current],
                20000 + systemTokens,
            );
            ctxTokens = messages.reduce((sum, message) => {
                const content = typeof message.content === "string"
                    ? message.content
                    : JSON.stringify(message.content ?? "");
                return sum + estimateTokens(content);
            }, 0);
            return { ...promptSnapshot, llmMessages: messages };
        };

        try {
            let aiResponseText: string;
            try {
                // 强制流式：句子一闭合就开始合成，不再等整段回复
                aiResponseText = flattenCompletionResult(await generateChatCompletion(
                    { ...session, streamOnline: true },
                    messagesRef.current,
                    { appTags: ["chat", "voice"], signal: turnAbort.signal, prebuiltPrompt: prebuiltPrompt() },
                    {
                        onStreamDelta: (delta) => {
                            rawStreamText += delta;
                            deltaCount += 1;
                            if (!firstDeltaAt) {
                                firstDeltaAt = performance.now();
                                paintDebug();
                            }
                            scheduleSpeech();
                        },
                    },
                ));
            } catch (error) {
                if (turnAbort.signal.aborted) throw error;
                // 服务商不支持 SSE / 中转流式坏掉：没吐过一个字就退回整段请求
                if (!rawStreamText.trim()) {
                    usedFallback = true;
                    paintDebug();
                    aiResponseText = flattenCompletionResult(await generateChatCompletion(
                        session,
                        messagesRef.current,
                        { appTags: ["chat", "voice"], signal: turnAbort.signal, prebuiltPrompt: prebuiltPrompt() },
                    ));
                } else {
                    throw error;
                }
            }

            if (turnAbort.signal.aborted || stateRef.current === "ENDED") return;

            if (previewTimer) {
                window.clearTimeout(previewTimer);
                previewTimer = 0;
            }
            if (!rawStreamText.trim()) rawStreamText = aiResponseText;
            paintDebug();

            const finalSpeech = extractSpeechText(rawStreamText, previousState);
            if (finalSpeech) {
                showPreview(finalSpeech);
                speakSentences(speechBuffer.flush(finalSpeech));
            }

            // 4. Process response (落库/状态值/正式字幕仍按整段走)
            const { cleanParts } = processAIResponse(aiResponseText);
            const displayText = cleanParts.join("\n");
            if (displayText) {
                callTurnsRef.current = [...callTurnsRef.current, {
                    id: `call-ai-${Date.now()}`,
                    sessionId: session.id,
                    role: "assistant",
                    content: displayText,
                    status: "sent",
                    createdAt: new Date().toISOString(),
                }];
            }

            if (!displayText) {
                if (previewSubtitleId) {
                    const id = previewSubtitleId;
                    setSubtitles(prev => prev.filter(item => item.id !== id));
                }
                queue?.stop();
                setCallState("IDLE");
                return;
            }

            // 5. 用最终正文替换流式预览字幕
            if (previewSubtitleId) {
                const id = previewSubtitleId;
                setSubtitles(prev => prev.map(item => item.id === id ? { ...item, text: displayText } : item));
            } else {
                setSubtitles(prev => [...prev, { id: `ai-${Date.now()}`, role: "assistant", text: displayText }]);
            }

            // 缩小为悬浮窗期间收到的回复：只静默记录文字，不播放语音
            if (minimizedRef.current) {
                queue?.stop();
                setCallState("IDLE");
                return;
            }

            // 6. 等这一轮排队的句子播完（合成在流式过程中已经并行跑掉）
            if (queue) await queue.drain();
            // 整轮播完再归还音频会话，让 VAD 拿回麦克风。
            if (iosDevice) suspendTtsAudio();

            if (stateRef.current !== "ENDED") setCallState("IDLE");
        } catch (error) {
            queue?.stop();
            if (turnAbort.signal.aborted || stateRef.current === "ENDED") return;
            console.error("[VoiceCall] Error:", error);
            setSubtitles(prev => [...prev, {
                id: `err-${Date.now()}`,
                role: "assistant",
                text: `⚠️ ${error instanceof Error ? error.message : "发送失败"}`,
            }]);
            setCallState("IDLE");
        } finally {
            if (turnAbortRef.current === turnAbort) turnAbortRef.current = null;
        }
    }, [session, processAIResponse, playCallAudio]);

    // ── Auto-listen: 进入 IDLE 自动开始监听 ────────

    const startListening = useCallback(() => {
        if (holdToTalk) return; // 按住说话模式不用 Web Speech 自动监听
        if (androidTextInputOnly) {
            setInputMode("text");
            return;
        }
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        setInterimText("");
        interimTextRef.current = "";

        let handled = false;
        let restarts = 0;
        // 识别会因静音自动结束；此时 state 往往已经是 IDLE，setCallState("IDLE")
        // 不会触发重渲染，自动监听 effect 也就不会再跑。必须在这里显式续上，
        // 否则第二句开始前麦克风就已经死了（iOS Safari 尤其明显）。
        const scheduleRestart = (delay = 400) => {
            if (restarts >= 8) return;
            restarts += 1;
            window.setTimeout(() => {
                if (stateRef.current === "IDLE" && !minimizedRef.current && !isMutedRef.current) {
                    startListening();
                }
            }, delay);
        };

        const callbacks: STTCallbacks = {
            onInterim: (text) => {
                restarts = 0;
                setInterimText(text);
                interimTextRef.current = text;
                // 有中间结果 → 切到 USER_SPEAKING
                if (stateRef.current === "IDLE") {
                    setCallState("USER_SPEAKING");
                }
            },
            onFinal: (text) => {
                handled = true;
                sttRef.current = null;
                if (text.trim()) {
                    runConversationTurn(text.trim());
                } else {
                    setInterimText("");
                    setCallState("IDLE");
                    scheduleRestart();
                }
            },
            onError: (error) => {
                console.warn("[VoiceCall] STT error:", error);
                handled = true;
                sttRef.current = null;
                setInterimText("");
                if (vadSttConfig) {
                    // VAD 会话只会在权限/网络/转写失败时走到这里；不要把错误伪装成
                    // “浏览器不支持语音识别”，否则用户会去改浏览器设置。
                    setSubtitles(prev => [...prev, {
                        id: `stt-${Date.now()}`,
                        role: "assistant",
                        text: `⚠️ ${error}`,
                    }]);
                } else {
                    showSttCompatibilityWarning();
                }
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    setCallState("IDLE");
                    // 权限被拒时重试没有意义，只会刷屏
                    // 权限/密钥/额度类错误重试没用，直接切文字输入，别刷屏
                    if (!/权限|密钥|额度/.test(error)) scheduleRestart();
                    else setInputMode("text");
                }
            },
            onNoSpeech: () => {
                // 没检测到语音 → 静默重新开始监听
                handled = true;
                sttRef.current = null;
                if (!vadSttConfig) showSttCompatibilityWarning();
                if (stateRef.current === "IDLE" || stateRef.current === "USER_SPEAKING") {
                    scheduleRestart(300);
                }
            },
            onEnd: () => {
                if (handled) return;
                // 没有 finalText 也没有 no-speech → 用 interimRef 兜底
                sttRef.current = null;
                if (stateRef.current === "USER_SPEAKING" || stateRef.current === "IDLE") {
                    const fallback = interimTextRef.current;
                    if (fallback.trim()) {
                        runConversationTurn(fallback.trim());
                    } else {
                        setInterimText("");
                        setCallState("IDLE");
                        scheduleRestart();
                    }
                }
            },
        };

        const stt = vadSttConfig
            ? createVadSttSession(callbacks, vadSttConfig)
            : createSTTSession(callbacks, "zh-CN");

        sttRef.current = stt;

        if (stt.isSupported) {
            stt.start();
        } else {
            sttRef.current = null;
            showSttCompatibilityWarning();
        }
    }, [androidTextInputOnly, holdToTalk, runConversationTurn, showSttCompatibilityWarning, vadSttConfig]);

    // IDLE 时自动开启监听（按住说话模式无自动监听，识别只在按住期间发生）
    useEffect(() => {
        if (holdToTalk) return;
        if (inputMode === "text" && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
            setInterimText("");
        }
        if (!androidTextInputOnly && inputMode === "voice" && callState === "IDLE" && !isMuted && !minimized) {
            // VAD 要重新开麦，延迟短一点；旧 Web Speech 保留 500ms 让 UI 过渡
            const timer = setTimeout(() => {
                if (stateRef.current === "IDLE" && !minimizedRef.current) {
                    startListening();
                }
            }, vadSttConfig ? 200 : 500);
            return () => clearTimeout(timer);
        }
        // 静音时停止监听
        if (isMuted && sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
    }, [androidTextInputOnly, holdToTalk, callState, isMuted, inputMode, minimized, startListening, vadSttConfig]);

    const handleInputModeToggle = useCallback(() => {
        if (androidTextInputOnly) {
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
            return;
        }
        if (inputMode === "voice") {
            if (sttRef.current) {
                sttRef.current.abort();
                sttRef.current = null;
            }
            setInterimText("");
            if (stateRef.current === "USER_SPEAKING") setCallState("IDLE");
            setInputMode("text");
        } else {
            setInputMode("voice");
        }
    }, [androidTextInputOnly, inputMode]);

    const handleTextSubmit = useCallback(() => {
        const text = typedText.trim();
        if (!text || callState !== "IDLE") return;
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        setTypedText("");
        runConversationTurn(text);
    }, [typedText, callState, runConversationTurn]);

    // 输入框左侧的"重回"键：不发送新内容，直接让对方基于当前上下文重新回复一次
    const handleRegenerate = useCallback(() => {
        if (callState !== "IDLE") return;
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }
        runConversationTurn();
    }, [callState, runConversationTurn]);

    // 按住说话（非 iOS）：按下录音，松开转写后走对话轮
    const holdInput = useHoldToTalk({
        characterId: session.contactId,
        canStart: () => stateRef.current === "IDLE",
        onRecordingStart: () => {
            setInterimText("");
            if (stateRef.current === "IDLE") setCallState("USER_SPEAKING");
        },
        onTranscribeStart: () => {
            if (stateRef.current === "USER_SPEAKING") setCallState("PROCESSING");
        },
        onTranscript: (text) => { void runConversationTurn(text); },
        onError: () => {
            if (stateRef.current === "USER_SPEAKING" || stateRef.current === "PROCESSING") {
                setCallState("IDLE");
            }
        },
    });

    // ── Hangup ──────────────────────────────────────

    const handleHangup = useCallback(() => {
        setCallState("ENDED");

        // Stop any ongoing STT
        if (sttRef.current) {
            sttRef.current.abort();
            sttRef.current = null;
        }

        // Stop any ongoing audio playback / in-flight generation
        turnAbortRef.current?.abort();
        turnAbortRef.current = null;
        speechQueueRef.current?.stop();
        speechQueueRef.current = null;

        // Stop browser TTS
        if (window.speechSynthesis) {
            window.speechSynthesis.cancel();
        }

        const endMsg = pushChatMessage({
            sessionId: session.id,
            role: "user",
            content: `[我挂断了语音通话]`,
            mediaData: { callDuration: formatTime(callDuration) },
        });
        messagesRef.current = [...messagesRef.current, endMsg];

        // Delay then close
        setTimeout(() => onEnd(), 1500);
    }, [session.id, callDuration, onEnd]);

    // ── Render ──────────────────────────────────────

    if (minimized) {
        return (
            <button
                type="button"
                className="call-mini-window"
                style={{ backgroundImage: `url(${bgImageResolved || character.avatar || ""})` }}
                onClick={onRestore}
                aria-label={`返回与${character.name}的语音通话`}
                title="点击返回通话"
            >
                <span className="call-mini-window-overlay" />
                <span className="call-mini-window-name">{character.name}</span>
            </button>
        );
    }

    return (
        <div
            className="absolute inset-0 z-[100] flex flex-col text-white overflow-hidden call-bg-default call-keyboard-shift"
            style={bgImageResolved ? { ...keyboardOffsetStyle, background: `url(${bgImageResolved}) center/cover no-repeat` } : keyboardOffsetStyle}
        >
            {/* Dark overlay for readability */}
            <div
                className="call-overlay absolute inset-0 z-0"
                {...(bgImageResolved ? { "data-has-image": "" } : {})}
            />

            <CallVolumeControl />

            {debugLine && (
                <div
                    className="pointer-events-none absolute right-2 z-[120] max-w-[74vw] rounded bg-black/65 px-2 py-1 text-right font-mono text-[10px] leading-tight text-white/85"
                    style={{ bottom: "calc(env(safe-area-inset-bottom) + 112px)" }}
                >
                    {debugLine}
                </div>
            )}

            {onMinimize && callState !== "ENDED" && (
                <button
                    type="button"
                    className="call-back-btn"
                    onClick={onMinimize}
                    aria-label="缩小通话"
                    title="缩小通话"
                >
                    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                        <path d="M15 18l-6-6 6-6" />
                    </svg>
                </button>
            )}

            {/* Content wrapper — force white text so themes don't override call UI */}
            <div className="voicecall-controls gcall-body">
                {/* Top: Duration + Status */}
                <div className="gcall-topbar">
                    <div className="gcall-topbar-title">
                        {character.name}
                    </div>
                    <div
                        className="gcall-topbar-sub"
                        {...(callState === "CONNECTING" || callState === "PROCESSING" ? { "data-anim": "" } : {})}
                    >
                        {callState !== "CONNECTING" && callState !== "ENDED" ? `${formatTime(callDuration)} · ` : ""}
                        {stateLabel()}
                    </div>
                </div>

                {/* Center: Avatar + connecting ring */}
                <div className="flex-none flex justify-center items-center pt-[30px] pb-5">
                    <div className="relative flex items-center justify-center">
                        <div
                            className="voicecall-avatar"
                            {...(callState === "AI_SPEAKING" ? { "data-speaking": "" } : {})}
                        >
                            {character.avatar ? (
                                <img
                                    src={character.avatar}
                                    alt={character.name}
                                    className="w-full h-full object-cover"
                                />
                            ) : (
                                <span className="ts-48 text-[var(--c-icon)]">
                                    {character.name?.[0] || "?"}
                                </span>
                            )}
                        </div>
                        {callState === "CONNECTING" && (
                            <>
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite",
                                    }}
                                />
                                <div
                                    className="absolute w-[160px] h-[160px] rounded-full pointer-events-none"
                                    style={{
                                        border: "2px solid rgba(255,255,255,0.2)",
                                        animation: "voicecall-ring 1.5s ease-out infinite 0.5s",
                                    }}
                                />
                            </>
                        )}
                    </div>
                </div>

                <div className="text-center ts-18 font-semibold mb-2">
                    {character.name}
                </div>

                {/* Subtitle area — top fade via mask */}
                <div
                    ref={subtitleScrollRef}
                    className="voicecall-subtitle-mask flex-1 min-h-0 overflow-auto px-5 py-[10px] flex flex-col gap-2 relative"
                    {...(inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" ? { "data-text-input": "" } : {})}
                >
                    {subtitles.map((sub) => (
                        <div
                            key={sub.id}
                            className="call-subtitle"
                            data-role={sub.role}
                        >
                            <BilingualTextBlock text={sub.text} mode="plain" className="call-subtitle-bilingual" defaultExpanded={session.collapseBilingualTranslation !== false ? false : true} />
                        </div>
                    ))}

                    {/* Interim STT text */}
                    {interimText && callState === "USER_SPEAKING" && (
                        <div className="call-subtitle" data-interim="">
                            {interimText}
                        </div>
                    )}
                </div>

                {inputMode === "text" && callState !== "CONNECTING" && callState !== "ENDED" && (
                    <form
                        className="call-text-input-panel voicecall-text-input-panel call-text-input-row"
                        onSubmit={(e) => {
                            e.preventDefault();
                            handleTextSubmit();
                        }}
                    >
                        <button
                            type="button"
                            onClick={handleRegenerate}
                            className="call-regenerate-btn"
                            disabled={callState !== "IDLE"}
                            aria-label="让对方重新回复"
                            title="让对方重新回复"
                        >
                            <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M23 4v6h-6" />
                                <path d="M1 20v-6h6" />
                                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
                            </svg>
                        </button>
                        <div className="call-text-input-shell">
                            <input
                                value={typedText}
                                onChange={e => setTypedText(e.target.value)}
                                className="call-text-input"
                                placeholder={callState === "IDLE" ? "输入你想说的话..." : "稍等对方说完..."}
                                disabled={callState !== "IDLE"}
                            />
                            <button
                                type="submit"
                                className="call-text-send-btn"
                                disabled={!typedText.trim() || callState !== "IDLE"}
                                aria-label="发送"
                            >
                                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.3" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M12 19V5" />
                                    <path d="M5 12l7-7 7 7" />
                                </svg>
                            </button>
                        </div>
                    </form>
                )}

                {/* 按住说话提示/错误行 */}
                {holdToTalk && inputMode === "voice" && callState !== "CONNECTING" && callState !== "ENDED" && (
                    <div className="text-center ts-12 opacity-80 px-5">
                        {holdInput.recState === "recording" ? "松开发送"
                            : holdInput.recState === "transcribing" ? "识别中…"
                            : holdInput.error || "按住下方麦克风说话"}
                    </div>
                )}

                {/* Bottom controls */}
                <div
                    className="flex justify-center items-center gap-[40px] p-5"
                    style={{ paddingBottom: "max(30px, env(safe-area-inset-bottom))" }}
                >
                    {callState !== "ENDED" && callState !== "CONNECTING" ? holdToTalk ? (
                        <>
                            {/* 输入方式切换（按住说话模式不需要持续开麦，静音位改放 Aa 切换） */}
                            <button
                                onClick={handleInputModeToggle}
                                className="ui-call-btn ui-call-btn-muted"
                                aria-label={inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                            >
                                {inputMode === "voice" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* 按住说话主按钮（文字模式下点按切回语音） */}
                            <button
                                className="ui-call-mic ui-call-mic-lg"
                                style={{ touchAction: "none" }}
                                data-state={
                                    inputMode === "text" ? "text"
                                        : holdInput.recState === "recording" ? "speaking"
                                        : callState === "IDLE" ? "idle"
                                        : "busy"
                                }
                                aria-label={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                                title={inputMode === "text" ? "切换到语音输入" : "按住说话"}
                                {...(inputMode === "voice" ? holdInput.pressHandlers : { onClick: handleInputModeToggle })}
                            >
                                {inputMode === "text" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Hangup */}
                            <button
                                onClick={handleHangup}
                                className="ui-call-btn ui-call-btn-danger"
                                aria-label="挂断"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                        </>
                    ) : androidTextInputOnly ? (
                        <button
                            onClick={handleHangup}
                            className="ui-call-btn ui-call-btn-danger"
                            aria-label="挂断"
                        >
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                    ) : (
                        <>
                            {/* Mute button */}
                            <button
                                onClick={() => setIsMuted(!isMuted)}
                                className="ui-call-btn ui-call-btn-muted"
                                {...(isMuted ? { "data-checked": "" } : {})}
                            >
                                {isMuted ? (
                                    /* Muted: mic with diagonal */
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <line x1="1" y1="1" x2="23" y2="23" />
                                        <path d="M9 9v3a3 3 0 0 0 5.12 2.12M15 9.34V4a3 3 0 0 0-5.94-.6" />
                                        <path d="M17 16.95A7 7 0 0 1 5 12v-2m14 0v2c0 .76-.13 1.48-.35 2.15" />
                                        <line x1="12" y1="19" x2="12" y2="23" /><line x1="8" y1="23" x2="16" y2="23" />
                                    </svg>
                                ) : (
                                    /* Active mic */
                                    <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Mic button — input mode toggle with voice-state indicator */}
                            <button
                                onClick={handleInputModeToggle}
                                className="ui-call-mic ui-call-mic-lg"
                                data-state={
                                    inputMode === "text" ? "text"
                                        : callState === "USER_SPEAKING" ? "speaking"
                                        : callState === "IDLE" ? (isMuted ? "idle-muted" : "idle")
                                        : "busy"
                                }
                                aria-label={androidTextInputOnly ? "文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                                title={androidTextInputOnly ? "安卓浏览器使用文字输入" : inputMode === "voice" ? "切换到文字输入" : "切换到语音输入"}
                            >
                                {inputMode === "text" ? (
                                    <span className="ui-call-input-text-icon">Aa</span>
                                ) : (
                                    <svg width="32" height="32" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                        <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z" />
                                        <path d="M19 10v2a7 7 0 0 1-14 0v-2" />
                                        <line x1="12" y1="19" x2="12" y2="22" />
                                    </svg>
                                )}
                            </button>

                            {/* Hangup button */}
                            <button
                                onClick={handleHangup}
                                className="ui-call-btn ui-call-btn-danger"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                        </>
                    ) : callState === "CONNECTING" && initiator === "character" ? (
                        /* Incoming call: accept + decline */
                        <>
                            <button
                                onClick={() => {
                                    pushChatMessage({
                                        sessionId: session.id,
                                        role: "user",
                                        content: `[我拒绝了语音通话]`,
                                    });
                                    onEnd();
                                }}
                                className="ui-call-btn ui-call-btn-danger"
                            >
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                    <line x1="23" y1="1" x2="1" y2="23" />
                                </svg>
                            </button>
                            <button
                                onClick={() => setCallState("IDLE")}
                                className="ui-call-btn ui-call-btn-success"
                            >
                                {/* Phone pick-up icon */}
                                <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                    <path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z" />
                                </svg>
                            </button>
                        </>
                    ) : callState === "CONNECTING" ? (
                        /* User-initiated: show cancel only */
                        <button
                            onClick={() => {
                                pushChatMessage({
                                    sessionId: session.id,
                                    role: "user",
                                    content: `[我取消了语音通话]`,
                                });
                                onEnd();
                            }}
                            className="ui-call-btn ui-call-btn-danger"
                        >
                            <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                <path d="M10.68 13.31a16 16 0 0 0 3.41 2.6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7 2 2 0 0 1 1.72 2v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.42 19.42 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91" />
                                <line x1="23" y1="1" x2="1" y2="23" />
                            </svg>
                        </button>
                    ) : (
                        /* ENDED state: show nothing, will auto-close */
                        <div className="ts-14 opacity-70">通话已结束</div>
                    )}
                </div>
            </div>

            {!androidTextInputOnly && showSttWarning && (
                <CallSttWarningDialog
                    onClose={() => setShowSttWarning(false)}
                    onNeverShow={handleNeverShowSttWarning}
                />
            )}

        </div>
    );
}
