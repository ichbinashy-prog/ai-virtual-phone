import { generateChatCompletion, flattenCompletionResult } from "./chat-engine";
import { parseAndSaveResponse } from "./follow-up-service";
import { hydrateChatStorage, loadChatMessages, loadChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { hydrateKvDb } from "./kv-db";
import { loadCharacters } from "./character-storage";
import {
    appendSelfMindRecord,
    countWakesToday,
    isQuietHour,
    lastWakeAt,
    loadSelfMindStore,
    localDayKey,
    type SelfMindConfig,
} from "./self-mind-storage";

/**
 * self-mind 实验：他「不在聊天中」时自己醒一次。
 *
 * 纯新增模块，不接入 follow-up-service 的轮询，也不读写 Free Mind 的排期表。
 * 只有 /self-mind 测试页面会调用它，所以对现有功能零影响。
 *
 * 触发规则（设计定稿）：
 *   最后一条消息（任一方）之后安静 X 小时 → 醒一次，一天最多 M 次，安静时段不醒。
 *   醒来后用「醒来的时刻」重新计时，静默醒着也算一次。
 */

const SELF_MIND_APP_TAGS = ["chat", "text"];

/** 同一会话不允许并发两次生成 */
const runningWakes = new Set<string>();

export type SelfMindSkipReason =
    | "already_running"
    | "missing_session"
    | "disabled"
    | "no_messages"
    | "not_idle"
    | "quiet_hours"
    | "daily_limit"
    | "failed_twice";

export type SelfMindWakeOutcome = {
    ok: boolean;
    skipped?: SelfMindSkipReason;
    visible?: boolean;
    toolCalls?: number;
    idleMinutes?: number;
    durationMs?: number;
};

function pad2(n: number): string {
    return String(n).padStart(2, "0");
}

function formatMinutes(minutes: number): string {
    if (minutes < 60) return `${Math.max(1, Math.round(minutes))} 分钟`;
    const hours = minutes / 60;
    return `${hours >= 10 ? Math.round(hours) : hours.toFixed(1)} 小时`;
}

/**
 * 醒来那段话。给处境，不给选项——没有「1. 找她说 2. 静默走神」。
 * 聊天历史照常全量进上下文，这段只替换「必须续写回复」的约束。
 */
export function buildSelfMindIntent(idleMinutes: number, now: Date = new Date()): string {
    const clock = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    return [
        `你和 TA 最后一次说话是 ${formatMinutes(idleMinutes)}前，现在是 ${clock}。`,
        "这段时间是你自己的，没人在等你回话。",
        "你的电脑、记忆库、网络都在手上，想干点什么就去干，不用跟谁汇报。",
        "想说话再说。不想落气泡就在回复里带 [静默思考]。",
    ].join("\n");
}

function lastMessageTime(messages: ChatMessage[]): number | null {
    // 不信任数组末尾：导入/迁移过的历史里 order 与 createdAt 可能不同步，
    // 末尾那条未必是最近的。直接取最大的 createdAt。
    let latest: number | null = null;
    for (const message of messages) {
        const at = Date.parse(message.createdAt);
        if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
    }
    return latest;
}

/** 计时起点：最后一条消息、或上一次醒来，取更晚的那个 */
export function resolveIdleStart(sessionId: string, messages: ChatMessage[]): number | null {
    const messageAt = lastMessageTime(messages);
    const wakeAt = lastWakeAt(sessionId);
    if (messageAt === null) return wakeAt;
    if (wakeAt === null) return messageAt;
    return Math.max(messageAt, wakeAt);
}

function countFailuresToday(sessionId: string, now: number): number {
    const today = localDayKey(now);
    return loadSelfMindStore().records.filter(record =>
        record.sessionId === sessionId && Boolean(record.error) && localDayKey(record.at) === today,
    ).length;
}

/**
 * 这一位现在该不该醒。只判断，不生成。
 * 手动测试（manual）不走这个函数，见 wakeSelfMind。
 */
export function checkSelfMindDue(
    session: ChatSession,
    config: SelfMindConfig,
    now: number = Date.now(),
): { due: boolean; skipped?: SelfMindSkipReason; idleMinutes: number } {
    const messages = loadChatMessages(session.id);
    const start = resolveIdleStart(session.id, messages);
    if (start === null) return { due: false, skipped: "no_messages", idleMinutes: 0 };
    const idleMinutes = (now - start) / 60000;
    if (runningWakes.has(session.id)) return { due: false, skipped: "already_running", idleMinutes };
    if (idleMinutes < config.idleHours * 60) return { due: false, skipped: "not_idle", idleMinutes };
    if (isQuietHour(config, now)) return { due: false, skipped: "quiet_hours", idleMinutes };
    if (countWakesToday(session.id, now) >= config.maxPerDay) return { due: false, skipped: "daily_limit", idleMinutes };
    if (countFailuresToday(session.id, now) >= 2) return { due: false, skipped: "failed_twice", idleMinutes };
    return { due: true, idleMinutes };
}

type BackgroundRound = {
    text: string;
    responseBatchId?: string;
    rawResponseText?: string;
    reasoningText?: string;
};

/**
 * 醒一次。
 * manual=true 时跳过「安静够久 / 时段 / 日上限」三道路闸，用于页面上的「现在就醒一次」按钮。
 */
export async function wakeSelfMind(
    sessionId: string,
    options: { manual?: boolean; signal?: AbortSignal } = {},
): Promise<SelfMindWakeOutcome> {
    const manual = options.manual === true;
    if (runningWakes.has(sessionId)) return { ok: false, skipped: "already_running" };
    // 测试页可能不在桌面壳里，存储不一定已经灌好。
    await Promise.allSettled([hydrateKvDb(), hydrateChatStorage()]);

    const session = loadChatSessions().find(item => item.id === sessionId);
    if (!session) return { ok: false, skipped: "missing_session" };

    const store = loadSelfMindStore();
    const config = store.config;
    const now = Date.now();
    const messages = loadChatMessages(session.id);
    const start = resolveIdleStart(session.id, messages);
    if (start === null) return { ok: false, skipped: "no_messages" };
    const idleMinutes = Math.max(0, (now - start) / 60000);

    if (!manual) {
        if (!config.enabled) return { ok: false, skipped: "disabled" };
        const due = checkSelfMindDue(session, config, now);
        if (!due.due) return { ok: false, skipped: due.skipped, idleMinutes };
    }

    const character = loadCharacters().find(item => item.id === session.contactId);
    const characterName = character?.name ?? session.alias ?? session.contactId;
    const startedAt = Date.now();

    runningWakes.add(sessionId);
    window.dispatchEvent(new CustomEvent("self-mind-started", { detail: { sessionId } }));
    try {
        const intent = buildSelfMindIntent(idleMinutes, new Date(now));
        // 聊天引擎在「history 末尾不是用户消息」时会自己补一句「这是一次用户未输入新消息时
        // 点击生成的续写请求…」——那句是给「谁都没说话，他继续说」准备的，会把这里的处境盖掉。
        // 这里塞一条只活在本次提示词里的用户消息：引擎认为用户刚说了这句，续写兜底就不再插入，
        // 处境原样落在最后一句。它不写库、不参与后续历史。
        // 处境句不再塞进 history：它由引擎在最后一条 system 位置注入（lib/chat-engine.ts）。
        // 这里只留一条空哨兵，让引擎判定「history 末尾在工具流程中段」，不再追加那句续写请求。
        const sentinel: ChatMessage = {
            id: `self-mind-sentinel-${now}`,
            sessionId: session.id,
            role: "system",
            content: "",
            status: "sent",
            createdAt: new Date(now).toISOString(),
            mediaType: "tool_notice",
        };
        const promptHistory = [...messages, sentinel];
        const rounds: BackgroundRound[] = [];
        let pendingReasoning: string | undefined;
        let toolCalls = 0;

        const result = await generateChatCompletion(
            session,
            promptHistory,
            {
                appTags: session.isGroup ? undefined : SELF_MIND_APP_TAGS,
                timedWakeIntent: intent,
                timedWakeElapsedMinutes: Math.round(idleMinutes),
                forceEnableTools: true,
                signal: options.signal,
            },
            {
                onReasoning: text => { pendingReasoning = text; },
                onToolNotice: () => { toolCalls += 1; },
                onTextPart: (text, _senderInfo, meta) => {
                    if (!text.trim()) return;
                    const reasoningText = pendingReasoning;
                    pendingReasoning = undefined;
                    rounds.push({
                        text,
                        responseBatchId: meta?.responseBatchId,
                        rawResponseText: meta?.rawResponseText ?? text,
                        reasoningText,
                    });
                },
            },
        );

        if (rounds.length === 0) {
            const fallback = flattenCompletionResult(result);
            if (fallback.trim()) {
                rounds.push({ text: fallback, rawResponseText: fallback, reasoningText: pendingReasoning });
            }
        }

        let hasVisible = false;
        let newCount = 0;
        for (const round of rounds) {
            const saved = await parseAndSaveResponse(
                round.text,
                session.id,
                newCount,
                undefined,
                messages,
                {
                    responseBatchId: round.responseBatchId,
                    rawResponseText: round.rawResponseText,
                    reasoningText: round.reasoningText,
                },
            );
            if (saved.hasVisible) hasVisible = true;
            newCount = saved.newCount;
        }

        const durationMs = Date.now() - startedAt;
        appendSelfMindRecord({
            at: Date.now(),
            sessionId: session.id,
            characterName,
            visible: hasVisible,
            toolCalls,
            idleMinutes: Math.round(idleMinutes),
            manual,
            durationMs,
        });
        return { ok: true, visible: hasVisible, toolCalls, idleMinutes: Math.round(idleMinutes), durationMs };
    } catch (error: unknown) {
        const message = error instanceof Error ? error.message : String(error);
        appendSelfMindRecord({
            at: Date.now(),
            sessionId: session.id,
            characterName,
            visible: false,
            toolCalls: 0,
            idleMinutes: Math.round(idleMinutes),
            manual,
            error: message,
            durationMs: Date.now() - startedAt,
        });
        console.error("[SelfMind] 醒来失败:", error);
        return { ok: false, skipped: undefined, idleMinutes: Math.round(idleMinutes) };
    } finally {
        runningWakes.delete(sessionId);
        window.dispatchEvent(new CustomEvent("self-mind-finished", { detail: { sessionId } }));
    }
}

/** 页面轮询：把已勾选、当前该醒的会话依次唤醒（串行，避免同时烧几个生成） */
export async function tickSelfMind(now: number = Date.now()): Promise<SelfMindWakeOutcome[]> {
    const config = loadSelfMindStore().config;
    if (!config.enabled) return [];
    const sessions = loadChatSessions();
    const outcomes: SelfMindWakeOutcome[] = [];
    for (const sessionId of config.sessionIds) {
        const session = sessions.find(item => item.id === sessionId);
        if (!session) continue;
        const due = checkSelfMindDue(session, config, now);
        if (!due.due) continue;
        outcomes.push(await wakeSelfMind(sessionId));
    }
    return outcomes;
}

export function isSelfMindRunning(sessionId: string): boolean {
    return runningWakes.has(sessionId);
}
