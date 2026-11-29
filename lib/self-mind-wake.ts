import { generateChatCompletion, flattenCompletionResult } from "./chat-engine";
import { parseAndSaveResponse } from "./follow-up-service";
import { hydrateChatStorage, loadChatMessages, loadChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { hydrateKvDb } from "./kv-db";
import { loadCharacters } from "./character-storage";
import {
    appendSelfMindRecord,
    countWakesToday,
    idleHoursFor,
    isCharacterEnabled,
    isQuietHour,
    lastWakeAt,
    loadSelfMindStore,
    localDayKey,
    type SelfMindConfig,
} from "./self-mind-storage";
import {
    dominantDrive,
    driveLine,
    isDriveOverLine,
    settleDrives,
    tickDrives,
    DRIVE_THRESHOLD,
    type DriveMap,
} from "./self-mind-drive";

/**
 * self-mind：他「不在聊天中」时自己醒一次。
 *
 * 纯新增模块，不接入 follow-up-service 的轮询，也不读写 Free Mind 的排期表。
 * 只有 /self-mind 页面会调用它，所以对现有功能零影响。
 *
 * 触发规则（设计定稿）：
 *   最后一条消息（任一方）之后安静 X 小时 → 醒一次，一天最多 M 次，安静时段不醒。
 *   醒来后用「醒来的时刻」重新计时，静默醒着也算一次。
 *   开关按角色，一个角色有多个会话时用最近的那个。
 */

const SELF_MIND_APP_TAGS = ["chat", "text"];

/**
 * 一次醒来的墙上时间上限。他自己会连续翻电脑、翻记忆，一轮生成里能调很多次工具
 * （工具轮数上限跟着现有设置走，有人设到 20），不管的话一次醒能烧掉几十分钟和一大堆 token。
 * 到点直接掐掉：已经发生的工具调用不会回滚，已经说出口的话照常落库。
 */
const SELF_MIND_WAKE_TIMEOUT_MS = 180_000;

/** 同一会话不允许并发两次生成 */
const runningWakes = new Set<string>();

export type SelfMindSkipReason =
    | "already_running"
    | "missing_session"
    | "missing_character"
    | "disabled"
    | "no_messages"
    | "not_idle"
    | "quiet_hours"
    | "daily_limit"
    | "failed_twice"
    | "no_drive";

export type SelfMindWakeOutcome = {
    ok: boolean;
    skipped?: SelfMindSkipReason;
    visible?: boolean;
    toolCalls?: number;
    idleMinutes?: number;
    durationMs?: number;
    characterId?: string;
    sessionId?: string;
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
 * 聊天历史照常进上下文，这段作为最后一条 system 注入（见 chat-engine）。
 * driveLineText 是过线那股劲儿的一句话，为空就不加。
 */
export function buildSelfMindIntent(idleMinutes: number, now: Date = new Date(), driveLineText?: string): string {
    const clock = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const lines = [
        `你和 TA 最后一次说话是 ${formatMinutes(idleMinutes)}前，现在是 ${clock}。`,
        "这段时间是你自己的，没人在等你回话。",
        "你的电脑、记忆库、网络都在手上，想干点什么就去干，不用跟谁汇报。",
        "想说话再说。不想落气泡就在回复里带 [静默思考]。",
    ];
    if (driveLineText) lines.push(driveLineText);
    return lines.join("\n");
}

/** 她最后一条消息的时间（思念只看这个；他自己的消息不算） */
function lastUserMessageTime(messages: ChatMessage[]): number | null {
    let latest: number | null = null;
    for (const message of messages) {
        if (message.role !== "user") continue;
        const at = Date.parse(message.createdAt);
        if (Number.isFinite(at) && (latest === null || at > latest)) latest = at;
    }
    return latest;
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

/** 这个角色名下的所有会话 */
export function sessionsOfCharacter(characterId: string, sessions?: ChatSession[]): ChatSession[] {
    const all = sessions ?? loadChatSessions();
    return all.filter(session => session.contactId === characterId);
}

/** 一个角色可能有好几个会话，取最近活跃的那个 */
export function resolveCharacterSession(characterId: string, sessions?: ChatSession[]): ChatSession | null {
    const list = sessionsOfCharacter(characterId, sessions);
    if (list.length === 0) return null;
    let best = list[0];
    let bestAt = -Infinity;
    for (const session of list) {
        const messageAt = lastMessageTime(loadChatMessages(session.id)) ?? 0;
        const sessionAt = Date.parse(session.updatedAt) || 0;
        const at = Math.max(messageAt, sessionAt);
        if (at > bestAt) {
            bestAt = at;
            best = session;
        }
    }
    return best;
}

/** 计时起点：最后一条消息、或上一次醒来（按角色算），取更晚的那个 */
export function resolveIdleStart(characterId: string, sessions?: ChatSession[]): number | null {
    const list = sessionsOfCharacter(characterId, sessions);
    if (list.length === 0) return null;
    let latest: number | null = null;
    for (const session of list) {
        const messageAt = lastMessageTime(loadChatMessages(session.id));
        if (messageAt !== null && (latest === null || messageAt > latest)) latest = messageAt;
    }
    const wakeAt = lastWakeAt(characterId, list.map(session => session.id));
    if (latest === null) return wakeAt;
    if (wakeAt === null) return latest;
    return Math.max(latest, wakeAt);
}

function countFailuresToday(characterId: string, sessionIds: string[], now: number): number {
    const today = localDayKey(now);
    const sessions = new Set(sessionIds);
    return loadSelfMindStore().records.filter(record =>
        Boolean(record.error)
        && localDayKey(record.at) === today
        && (record.characterId === characterId || sessions.has(record.sessionId)),
    ).length;
}

/**
 * 这一位现在该不该醒。只判断，不生成。
 * 手动测试（manual）不走这个函数，见 wakeSelfMind。
 */
export function checkSelfMindDue(
    characterId: string,
    config: SelfMindConfig,
    now: number = Date.now(),
): { due: boolean; skipped?: SelfMindSkipReason; idleMinutes: number; session: ChatSession | null } {
    const sessions = sessionsOfCharacter(characterId);
    const session = resolveCharacterSession(characterId, sessions);
    if (!session) return { due: false, skipped: "missing_session", idleMinutes: 0, session: null };
    const start = resolveIdleStart(characterId, sessions);
    if (start === null) return { due: false, skipped: "no_messages", idleMinutes: 0, session };
    const idleMinutes = (now - start) / 60000;
    if (runningWakes.has(session.id)) return { due: false, skipped: "already_running", idleMinutes, session };
    if (!config.enabled) return { due: false, skipped: "disabled", idleMinutes, session };
    if (!isCharacterEnabled(config, characterId)) return { due: false, skipped: "disabled", idleMinutes, session };
    if (idleMinutes < idleHoursFor(config, characterId) * 60) return { due: false, skipped: "not_idle", idleMinutes, session };
    if (isQuietHour(config, now)) return { due: false, skipped: "quiet_hours", idleMinutes, session };
    if (countWakesToday(characterId, sessions.map(item => item.id), now) >= config.maxPerDay) {
        return { due: false, skipped: "daily_limit", idleMinutes, session };
    }
    if (countFailuresToday(characterId, sessions.map(item => item.id), now) >= 2) {
        return { due: false, skipped: "failed_twice", idleMinutes, session };
    }
    // 有劲儿过线才醒：安静够了但心里空着，就继续睡。
    const outreach = resolveOutreachState(sessions);
    const drives = tickDrives(characterId, now, outreach.userLastAt, true, outreach.unanswered);
    if (!isDriveOverLine(drives)) return { due: false, skipped: "no_drive", idleMinutes, session };
    return { due: true, idleMinutes, session };
}

/**
 * 她最后说话的时间 + 最后一句是不是他说的（他说完她没接，思念涨得慢）
 */
function resolveOutreachState(sessions: ChatSession[]): { userLastAt: number | null; unanswered: boolean } {
    let userLastAt: number | null = null;
    let lastAtOfAll: number | null = null;
    let lastRole: string | null = null;
    for (const session of sessions) {
        const messages = loadChatMessages(session.id);
        const userAt = lastUserMessageTime(messages);
        if (userAt !== null && (userLastAt === null || userAt > userLastAt)) userLastAt = userAt;
        for (const message of messages) {
            const at = Date.parse(message.createdAt);
            if (!Number.isFinite(at)) continue;
            if (lastAtOfAll === null || at > lastAtOfAll) {
                lastAtOfAll = at;
                lastRole = message.role;
            }
        }
    }
    return { userLastAt, unanswered: lastRole === "assistant" };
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
    characterId: string,
    options: { manual?: boolean; signal?: AbortSignal } = {},
): Promise<SelfMindWakeOutcome> {
    const manual = options.manual === true;
    // 页面可能不在桌面壳里，存储不一定已经灌好。
    await Promise.allSettled([hydrateKvDb(), hydrateChatStorage()]);

    const character = loadCharacters().find(item => item.id === characterId);
    if (!character) return { ok: false, skipped: "missing_character" };
    const sessions = sessionsOfCharacter(characterId);
    const session = resolveCharacterSession(characterId, sessions);
    if (!session) return { ok: false, skipped: "missing_session" };
    if (runningWakes.has(session.id)) return { ok: false, skipped: "already_running", characterId, sessionId: session.id };

    const store = loadSelfMindStore();
    const config = store.config;
    const now = Date.now();
    const messages = loadChatMessages(session.id);
    const start = resolveIdleStart(characterId, sessions);
    if (start === null) return { ok: false, skipped: "no_messages", characterId, sessionId: session.id };
    const idleMinutes = Math.max(0, (now - start) / 60000);

    if (!manual) {
        const due = checkSelfMindDue(characterId, config, now);
        if (!due.due) {
            return { ok: false, skipped: due.skipped, idleMinutes, characterId, sessionId: session.id };
        }
    }

    const characterName = character.name;
    const startedAt = Date.now();

    // 哪股劲儿在动（手动测试也照此取，好在页面上看到同一句话）
    const outreach = resolveOutreachState(sessions);
    const drives: DriveMap = tickDrives(characterId, now, outreach.userLastAt, true, outreach.unanswered);
    const topDrive = dominantDrive(drives);
    const driveLineText = topDrive && topDrive.state.level >= DRIVE_THRESHOLD ? driveLine(topDrive.id) : undefined;

    runningWakes.add(session.id);
    const controller = new AbortController();
    const timeoutId = window.setTimeout(
        () => controller.abort(new DOMException("self-mind 醒来超时", "TimeoutError")),
        SELF_MIND_WAKE_TIMEOUT_MS,
    );
    const abortFromCaller = () => controller.abort();
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    window.dispatchEvent(new CustomEvent("self-mind-started", { detail: { characterId, sessionId: session.id } }));
    try {
        const intent = buildSelfMindIntent(idleMinutes, new Date(now), driveLineText);
        // 处境句由引擎作为最后一条 system 注入（见 lib/chat-engine.ts）。
        // 这里留一条空哨兵：让引擎判定「history 末尾在工具流程中段」，不再追加
        // 「这是一次用户未输入新消息时点击生成的续写请求…」那句兜底。它不写库。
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
                signal: controller.signal,
            },
            {
                onReasoning: text => { pendingReasoning = text; },
                // 一次动作会推两条 notice（「正在…」+ 结果），按真实执行条数计
                onToolExecution: results => {
                    toolCalls += results.length;
                },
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
            characterId,
            characterName,
            visible: hasVisible,
            toolCalls,
            idleMinutes: Math.round(idleMinutes),
            manual,
            durationMs,
        });
        // 结算：只看有没有动手，不看内容
        settleDrives(characterId, toolCalls > 0 || hasVisible);
        return { ok: true, visible: hasVisible, toolCalls, idleMinutes: Math.round(idleMinutes), durationMs, characterId, sessionId: session.id };
    } catch (error: unknown) {
        const message = controller.signal.aborted
            ? `超时 ${Math.round(SELF_MIND_WAKE_TIMEOUT_MS / 1000)} 秒，已中断（已经说出口的话照常落库）`
            : error instanceof Error ? error.message : String(error);
        appendSelfMindRecord({
            at: Date.now(),
            sessionId: session.id,
            characterId,
            characterName,
            visible: false,
            toolCalls: 0,
            idleMinutes: Math.round(idleMinutes),
            manual,
            error: message,
            durationMs: Date.now() - startedAt,
        });
        console.error("[SelfMind] 醒来失败:", error);
        return { ok: false, idleMinutes: Math.round(idleMinutes), characterId, sessionId: session.id };
    } finally {
        window.clearTimeout(timeoutId);
        options.signal?.removeEventListener("abort", abortFromCaller);
        runningWakes.delete(session.id);
        window.dispatchEvent(new CustomEvent("self-mind-finished", { detail: { characterId, sessionId: session.id } }));
    }
}

/** 页面轮询：把已启用、当前该醒的角色依次唤醒（串行，避免同时烧几个生成） */
export async function tickSelfMind(now: number = Date.now()): Promise<SelfMindWakeOutcome[]> {
    const config = loadSelfMindStore().config;
    if (!config.enabled) return [];
    const enabled = Object.entries(config.characters)
        .filter(([, setting]) => setting?.enabled === true)
        .map(([characterId]) => characterId);
    const outcomes: SelfMindWakeOutcome[] = [];
    for (const characterId of enabled) {
        const due = checkSelfMindDue(characterId, config, now);
        if (!due.due) continue;
        outcomes.push(await wakeSelfMind(characterId));
    }
    return outcomes;
}

export function isSelfMindRunning(characterId: string): boolean {
    return sessionsOfCharacter(characterId).some(session => runningWakes.has(session.id));
}
