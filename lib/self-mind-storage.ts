import { kvGet, kvSet, registerKvMigration } from "./kv-db";

/**
 * self-mind 实验（纯新增，不与现有 Free Mind / 定时唤醒共用任何存储键）。
 * 设计目标：他不在聊天中的时候，隔一段时间自己醒一次，做自己的事。
 * 测试阶段只由 /self-mind 页面驱动，默认关闭。
 */
export const SELF_MIND_STORE_KEY = "ai_phone_self_mind_v1";

registerKvMigration(SELF_MIND_STORE_KEY);

export type SelfMindConfig = {
    /** 总开关，默认关 */
    enabled: boolean;
    /** 参与实验的会话（测试阶段手动勾选） */
    sessionIds: string[];
    /** 最后一条消息之后安静多少小时醒一次 */
    idleHours: number;
    /** 一天最多醒几次 */
    maxPerDay: number;
    /** 安静时段起（含），24 小时制，夜里不醒 */
    quietStartHour: number;
    /** 安静时段止（不含） */
    quietEndHour: number;
};

export type SelfMindWakeRecord = {
    at: number;
    sessionId: string;
    characterName?: string;
    /** 是否落了气泡（false = 静默醒着） */
    visible: boolean;
    /** 这次醒来调了几次工具 */
    toolCalls: number;
    /** 距离上一条消息多少分钟 */
    idleMinutes: number;
    manual?: boolean;
    skipped?: string;
    error?: string;
    /** 耗时 */
    durationMs?: number;
};

export type SelfMindStore = {
    config: SelfMindConfig;
    records: SelfMindWakeRecord[];
};

export const DEFAULT_SELF_MIND_CONFIG: SelfMindConfig = {
    enabled: false,
    sessionIds: [],
    idleHours: 3,
    maxPerDay: 4,
    quietStartHour: 23,
    quietEndHour: 8,
};

const MAX_RECORDS = 60;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function normalizeConfig(raw: unknown): SelfMindConfig {
    const value = (raw ?? {}) as Partial<SelfMindConfig>;
    const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));
    return {
        enabled: value.enabled === true,
        sessionIds: Array.isArray(value.sessionIds)
            ? value.sessionIds.filter((id): id is string => typeof id === "string")
            : [],
        idleHours: isFiniteNumber(value.idleHours) ? clamp(value.idleHours, 0.25, 72) : DEFAULT_SELF_MIND_CONFIG.idleHours,
        maxPerDay: isFiniteNumber(value.maxPerDay) ? Math.round(clamp(value.maxPerDay, 1, 24)) : DEFAULT_SELF_MIND_CONFIG.maxPerDay,
        quietStartHour: isFiniteNumber(value.quietStartHour) ? Math.round(clamp(value.quietStartHour, 0, 23)) : DEFAULT_SELF_MIND_CONFIG.quietStartHour,
        quietEndHour: isFiniteNumber(value.quietEndHour) ? Math.round(clamp(value.quietEndHour, 0, 23)) : DEFAULT_SELF_MIND_CONFIG.quietEndHour,
    };
}

function normalizeRecord(raw: unknown): SelfMindWakeRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Partial<SelfMindWakeRecord>;
    if (!isFiniteNumber(item.at) || typeof item.sessionId !== "string") return null;
    return {
        at: item.at,
        sessionId: item.sessionId,
        characterName: typeof item.characterName === "string" ? item.characterName : undefined,
        visible: item.visible === true,
        toolCalls: isFiniteNumber(item.toolCalls) ? item.toolCalls : 0,
        idleMinutes: isFiniteNumber(item.idleMinutes) ? item.idleMinutes : 0,
        manual: item.manual === true,
        skipped: typeof item.skipped === "string" ? item.skipped : undefined,
        error: typeof item.error === "string" ? item.error : undefined,
        durationMs: isFiniteNumber(item.durationMs) ? item.durationMs : undefined,
    };
}

export function loadSelfMindStore(): SelfMindStore {
    if (typeof window === "undefined") {
        return { config: { ...DEFAULT_SELF_MIND_CONFIG }, records: [] };
    }
    try {
        const raw = kvGet(SELF_MIND_STORE_KEY);
        if (!raw) return { config: { ...DEFAULT_SELF_MIND_CONFIG }, records: [] };
        const parsed = JSON.parse(raw) as Partial<SelfMindStore>;
        const records = Array.isArray(parsed.records)
            ? parsed.records.map(normalizeRecord).filter((r): r is SelfMindWakeRecord => r !== null)
            : [];
        return {
            config: normalizeConfig(parsed.config),
            records: records.slice(-MAX_RECORDS),
        };
    } catch {
        return { config: { ...DEFAULT_SELF_MIND_CONFIG }, records: [] };
    }
}

export function saveSelfMindStore(store: SelfMindStore): void {
    if (typeof window === "undefined") return;
    kvSet(SELF_MIND_STORE_KEY, JSON.stringify({
        config: normalizeConfig(store.config),
        records: store.records.slice(-MAX_RECORDS),
    }));
}

export function updateSelfMindConfig(patch: Partial<SelfMindConfig>): SelfMindConfig {
    const store = loadSelfMindStore();
    const next = normalizeConfig({ ...store.config, ...patch });
    saveSelfMindStore({ ...store, config: next });
    return next;
}

export function appendSelfMindRecord(record: SelfMindWakeRecord): void {
    const store = loadSelfMindStore();
    saveSelfMindStore({ ...store, records: [...store.records, record].slice(-MAX_RECORDS) });
}

/** 本地日界（不是 UTC），凌晨醒来算前一天的账不对 */
export function localDayKey(at: number = Date.now()): string {
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function countWakesToday(sessionId?: string, now: number = Date.now()): number {
    const today = localDayKey(now);
    // 手动测试不计入日上限，只有自动醒来才吃配额
    return loadSelfMindStore().records.filter(record =>
        !record.skipped
        && !record.error
        && record.manual !== true
        && localDayKey(record.at) === today
        && (sessionId ? record.sessionId === sessionId : true),
    ).length;
}

/** 今天最后一次成功醒来（含静默），用于「醒来之后重新计时」 */
export function lastWakeAt(sessionId: string): number | null {
    const records = loadSelfMindStore().records.filter(record =>
        record.sessionId === sessionId && !record.skipped && !record.error,
    );
    if (records.length === 0) return null;
    return records[records.length - 1].at;
}

export function isQuietHour(config: SelfMindConfig, at: number = Date.now()): boolean {
    const hour = new Date(at).getHours();
    const { quietStartHour: start, quietEndHour: end } = config;
    if (start === end) return false;
    if (start < end) return hour >= start && hour < end;
    // 跨零点，例如 23 → 8
    return hour >= start || hour < end;
}
