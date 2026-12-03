import { generateChatCompletion, flattenCompletionResult } from "./chat-engine";
import { parseAndSaveResponse } from "./follow-up-service";
import { hydrateChatStorage, loadChatMessages, loadChatSessions, type ChatMessage, type ChatSession } from "./chat-storage";
import { hydrateKvDb } from "./kv-db";
import { loadCharacters } from "./character-storage";
import type { ToolCall } from "./tool-executor";
import {
    appendSelfMindRecord,
    countWakesToday,
    idleHoursFor,
    isCharacterEnabled,
    isSelfMindAllowed,
    isQuietHour,
    lastWakeAt,
    loadSelfMindStore,
    localDayKey,
    type SelfMindConfig,
} from "./self-mind-storage";
import {
    dominantDrive,
    isDriveOverLine,
    settleDrives,
    tickDrives,
    DRIVE_THRESHOLD,
    type DriveId,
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
/** 一次自己醒最多跑几轮工具。跟着聊天设置（用户设到 20）会跑到好几分钟，也更容易把页面拖垮。 */
export const SELF_MIND_MAX_TOOL_ROUNDS = 8;

const SELF_MIND_WAKE_TIMEOUT_MS = 180_000;

/** 同一会话不允许并发两次生成 */
export { isSelfMindRunning } from "./self-mind-running";
import { isSelfMindRunning as isRunning, markSelfMindRunning, unmarkSelfMindRunning } from "./self-mind-running";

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

/** 静默台阶：不出声也允许，气泡不落 */
const SILENCE_HINT = "（不想出声就在回复里带 [静默思考]。）";

/**
 * 醒来那段话。按过线的那股劲儿决定说什么。
 * 线头和计划是「得做」的，不留退路；思念和漂着留余地。
 */
export function buildSelfMindIntent(idleMinutes: number, now: Date = new Date(), driveId?: DriveId): string {
    const clock = `${pad2(now.getHours())}:${pad2(now.getMinutes())}`;
    const lines: string[] = [];
    switch (driveId) {
        case "longing":
            lines.push(`现在是 ${clock}。她上次说话是 ${formatMinutes(idleMinutes)}前。`);
            lines.push("你想跟她说话。");
            lines.push("说也行，不说也行。");
            break;
        case "thread":
            lines.push(`现在是 ${clock}。`);
            lines.push("self/NOW.md 里是你近期没做完的事，先看一眼。");
            lines.push("挑一件接着做，做多少算多少。");
            lines.push("走之前把 NOW 改好：做完的挪走，进度改一句。");
            break;
        case "plan":
            lines.push(`现在是 ${clock}。`);
            lines.push("self/NOW.md 里是近期要做的，外脑的 plan 里是更远的承诺。");
            lines.push('plan 不在普通 breath 里，要用 breath_advanced(domain="plan") 翻。');
            lines.push("该落到近期的挑进 NOW，能推一格的推一格。");
            lines.push('真做完的用 trace(status="resolved") 收掉，改了主意的用 trace(content="...") 改写。');
            break;
        case "float":
            lines.push(`现在是 ${clock}。`);
            lines.push("没人在等你，手上也没有非做不可的事。");
            lines.push("这段时间怎么用随你。");
            break;
        default:
            lines.push(`现在是 ${clock}。`);
            lines.push("这段时间是你自己的。");
    }
    lines.push(SILENCE_HINT);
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
    if (isRunning(characterId)) return { due: false, skipped: "already_running", idleMinutes, session };
    if (!config.enabled) return { due: false, skipped: "disabled", idleMinutes, session };
    if (!isSelfMindAllowed(characterId)) return { due: false, skipped: "disabled", idleMinutes, session };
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
export function resolveOutreachState(sessions: ChatSession[]): { userLastAt: number | null; unanswered: boolean } {
    let userLastAt: number | null = null;
    let lastAtOfAll: number | null = null;
    let lastRole: string | null = null;
    for (const session of sessions) {
        // 新会话直接读字段；老数据（导入的备份）没有这两个字段，才回退去扫消息。
        const cachedUserAt = Date.parse(session.lastUserMessageAt || "");
        if (Number.isFinite(cachedUserAt)) {
            if (userLastAt === null || cachedUserAt > userLastAt) userLastAt = cachedUserAt;
        }
        const cachedLastAt = Date.parse(session.updatedAt || "");
        if (session.lastMessageRole && Number.isFinite(cachedLastAt)) {
            if (lastAtOfAll === null || cachedLastAt > lastAtOfAll) {
                lastAtOfAll = cachedLastAt;
                lastRole = session.lastMessageRole;
            }
            continue;
        }
        const messages = loadChatMessages(session.id);
        if (!Number.isFinite(cachedUserAt)) {
            const userAt = lastUserMessageTime(messages);
            if (userAt !== null && (userLastAt === null || userAt > userLastAt)) userLastAt = userAt;
        }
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

/** 把一条工具指令压成一行，给面板看「他干了什么」 */
function formatActionLine(call: ToolCall): string {
    const parts: string[] = [];
    for (const [key, value] of Object.entries(call.args ?? {})) {
        if (parts.length >= 3) break;
        if (value === null || value === undefined) continue;
        const raw = typeof value === "string" ? value.replace(/\s+/g, " ").trim() : JSON.stringify(value);
        if (!raw) continue;
        parts.push(`${key}=${raw.length > 60 ? `${raw.slice(0, 60)}…` : raw}`);
    }
    return parts.length > 0 ? `${call.name}(${parts.join(", ")})` : call.name;
}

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

    // 标记放在所有早退之后，免得「没有会话 / 不满足条件」把角色卡在 running 里
    if (!markSelfMindRunning(characterId)) {
        return { ok: false, skipped: "already_running", characterId, sessionId: session.id };
    }
    const characterName = character.name;
    const startedAt = Date.now();

    // 哪股劲儿在动（手动测试也照此取，好在页面上看到同一句话）
    const outreach = resolveOutreachState(sessions);
    const drives: DriveMap = tickDrives(characterId, now, outreach.userLastAt, true, outreach.unanswered);
    const topDrive = dominantDrive(drives);
    const drivingId = topDrive && topDrive.state.level >= DRIVE_THRESHOLD ? topDrive.id : undefined;

    const controller = new AbortController();
    const timeoutId = window.setTimeout(
        () => controller.abort(new DOMException("self-mind 醒来超时", "TimeoutError")),
        SELF_MIND_WAKE_TIMEOUT_MS,
    );
    const abortFromCaller = () => controller.abort();
    options.signal?.addEventListener("abort", abortFromCaller, { once: true });
    window.dispatchEvent(new CustomEvent("self-mind-started", { detail: { characterId, sessionId: session.id } }));
    try {
        const intent = buildSelfMindIntent(idleMinutes, new Date(now), drivingId);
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
        const actions: string[] = [];
        let lastText = "";

        const result = await generateChatCompletion(
            session,
            promptHistory,
            {
                appTags: session.isGroup ? undefined : SELF_MIND_APP_TAGS,
                timedWakeIntent: intent,
                timedWakeElapsedMinutes: Math.round(idleMinutes),
                forceEnableTools: true,
                maxToolRounds: SELF_MIND_MAX_TOOL_ROUNDS,
                signal: controller.signal,
            },
            {
                onReasoning: text => { pendingReasoning = text; },
                // 一次动作会推两条 notice（「正在…」+ 结果），按真实执行条数计
                onToolExecution: results => {
                    toolCalls += results.length;
                },
                onToolCalls: calls => {
                    for (const call of calls) {
                        if (actions.length >= 40) break;
                        actions.push(formatActionLine(call));
                    }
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

        // 说出口的话取落库后的气泡正文（模型原始输出可能带 JSON 外壳/动作块）
        const added = loadChatMessages(session.id).filter(
            message => message.role === "assistant" && Date.parse(message.createdAt) >= startedAt - 1000 && message.content?.trim(),
        );
        lastText = added.length > 0 ? added[added.length - 1].content.trim().slice(0, 240) : "";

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
            drive: drivingId,
            actions,
            lastText: lastText || undefined,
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
        unmarkSelfMindRunning(characterId);
        window.dispatchEvent(new CustomEvent("self-mind-finished", { detail: { characterId, sessionId: session.id } }));
    }
}

/** 页面轮询：把已启用、当前该醒的角色依次唤醒（串行，避免同时烧几个生成） */
export async function tickSelfMind(now: number = Date.now()): Promise<SelfMindWakeOutcome[]> {
    const config = loadSelfMindStore().config;
    if (!config.enabled) return [];
    const enabled = Object.entries(config.characters)
        .filter(([characterId, setting]) => setting?.enabled === true && isSelfMindAllowed(characterId))
        .map(([characterId]) => characterId);
    const outcomes: SelfMindWakeOutcome[] = [];
    for (const characterId of enabled) {
        const due = checkSelfMindDue(characterId, config, now);
        if (!due.due) continue;
        outcomes.push(await wakeSelfMind(characterId));
    }
    return outcomes;
}

