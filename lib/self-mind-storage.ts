import { kvGet, kvSet, registerKvMigration } from "./kv-db";

/**
 * self-mind（纯新增，不与现有 Free Mind / 定时唤醒共用任何存储键）。
 * 设计目标：他不在聊天中的时候，隔一段时间自己醒一次，做自己的事。
 *
 * 开关按「角色」而不是按「会话」：一个角色有多个会话时，用最近的那个。
 */
export const SELF_MIND_STORE_KEY = "ai_phone_self_mind_v2";

registerKvMigration(SELF_MIND_STORE_KEY);

export type SelfMindCharacterSetting = {
    /** 这个角色参不参加 */
    enabled: boolean;
    /** 留空 = 用全局的安静时长 */
    idleHours?: number;
};

export type SelfMindConfig = {
    /** 总开关，默认关 */
    enabled: boolean;
    /** 默认：最后一条消息之后安静多少小时醒一次 */
    idleHours: number;
    /** 默认：一天最多醒几次 */
    maxPerDay: number;
    /** 安静时段起（含），夜里不醒 */
    quietStartHour: number;
    /** 安静时段止（不含） */
    quietEndHour: number;
    /** 按角色开的开关，key = characterId */
    characters: Record<string, SelfMindCharacterSetting>;
};

export type SelfMindWakeRecord = {
    at: number;
    sessionId: string;
    characterId?: string;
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
    /** 因为哪股劲儿醒的（thread / plan / float / longing） */
    drive?: string;
    /** 这次醒来做了什么（工具指令，最多 40 条） */
    actions?: string[];
    /** 他这次说出口的最后一句话（静默则没有） */
    lastText?: string;
};

export type SelfMindStore = {
    config: SelfMindConfig;
    records: SelfMindWakeRecord[];
};

export const DEFAULT_SELF_MIND_CONFIG: SelfMindConfig = {
    enabled: false,
    idleHours: 3,
    maxPerDay: 4,
    quietStartHour: 2,
    quietEndHour: 8,
    characters: {},
};

const MAX_RECORDS = 60;

function isFiniteNumber(value: unknown): value is number {
    return typeof value === "number" && Number.isFinite(value);
}

function clamp(n: number, min: number, max: number): number {
    return Math.min(max, Math.max(min, n));
}

function normalizeCharacters(raw: unknown): Record<string, SelfMindCharacterSetting> {
    if (!raw || typeof raw !== "object") return {};
    const out: Record<string, SelfMindCharacterSetting> = {};
    for (const [characterId, value] of Object.entries(raw as Record<string, unknown>)) {
        if (!characterId || !value || typeof value !== "object") continue;
        const item = value as Partial<SelfMindCharacterSetting>;
        out[characterId] = {
            enabled: item.enabled === true,
            idleHours: isFiniteNumber(item.idleHours) ? clamp(item.idleHours, 0.25, 72) : undefined,
        };
    }
    return out;
}

function normalizeConfig(raw: unknown): SelfMindConfig {
    const value = (raw ?? {}) as Partial<SelfMindConfig>;
    return {
        enabled: value.enabled === true,
        idleHours: isFiniteNumber(value.idleHours) ? clamp(value.idleHours, 0.25, 72) : DEFAULT_SELF_MIND_CONFIG.idleHours,
        maxPerDay: isFiniteNumber(value.maxPerDay) ? Math.round(clamp(value.maxPerDay, 1, 24)) : DEFAULT_SELF_MIND_CONFIG.maxPerDay,
        quietStartHour: isFiniteNumber(value.quietStartHour) ? Math.round(clamp(value.quietStartHour, 0, 23)) : DEFAULT_SELF_MIND_CONFIG.quietStartHour,
        quietEndHour: isFiniteNumber(value.quietEndHour) ? Math.round(clamp(value.quietEndHour, 0, 23)) : DEFAULT_SELF_MIND_CONFIG.quietEndHour,
        characters: normalizeCharacters(value.characters),
    };
}

function normalizeRecord(raw: unknown): SelfMindWakeRecord | null {
    if (!raw || typeof raw !== "object") return null;
    const item = raw as Partial<SelfMindWakeRecord>;
    if (!isFiniteNumber(item.at) || typeof item.sessionId !== "string") return null;
    return {
        at: item.at,
        sessionId: item.sessionId,
        characterId: typeof item.characterId === "string" ? item.characterId : undefined,
        characterName: typeof item.characterName === "string" ? item.characterName : undefined,
        visible: item.visible === true,
        toolCalls: isFiniteNumber(item.toolCalls) ? item.toolCalls : 0,
        idleMinutes: isFiniteNumber(item.idleMinutes) ? item.idleMinutes : 0,
        manual: item.manual === true,
        skipped: typeof item.skipped === "string" ? item.skipped : undefined,
        error: typeof item.error === "string" ? item.error : undefined,
        durationMs: isFiniteNumber(item.durationMs) ? item.durationMs : undefined,
        drive: typeof item.drive === "string" ? item.drive : undefined,
        actions: Array.isArray(item.actions)
            ? item.actions.filter((action): action is string => typeof action === "string").slice(0, 40)
            : undefined,
        lastText: typeof item.lastText === "string" ? item.lastText : undefined,
    };
}

export function loadSelfMindStore(): SelfMindStore {
    if (typeof window === "undefined") {
        return { config: normalizeConfig(null), records: [] };
    }
    try {
        const raw = kvGet(SELF_MIND_STORE_KEY);
        if (!raw) return { config: normalizeConfig(null), records: [] };
        const parsed = JSON.parse(raw) as Partial<SelfMindStore>;
        const records = Array.isArray(parsed.records)
            ? parsed.records.map(normalizeRecord).filter((r): r is SelfMindWakeRecord => r !== null)
            : [];
        return {
            config: normalizeConfig(parsed.config),
            records: records.slice(-MAX_RECORDS),
        };
    } catch {
        return { config: normalizeConfig(null), records: [] };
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

/** 单个角色的开关：没配置过时按「关」处理 */
export function setCharacterEnabled(characterId: string, enabled: boolean): SelfMindConfig {
    const store = loadSelfMindStore();
    const current = store.config.characters[characterId] ?? { enabled: false };
    return updateSelfMindConfig({
        characters: { ...store.config.characters, [characterId]: { ...current, enabled } },
    });
}

/** 单个角色的安静时长；传 undefined 表示回落到全局默认 */
export function setCharacterIdleHours(characterId: string, idleHours: number | undefined): SelfMindConfig {
    const store = loadSelfMindStore();
    const current = store.config.characters[characterId] ?? { enabled: false };
    return updateSelfMindConfig({
        characters: { ...store.config.characters, [characterId]: { ...current, idleHours } },
    });
}

/**
 * 实验期只允许这一个角色有 self mind（Ashley 的 Ghost）。
 * 其余角色即使旧配置里残留开关，也不出现在界面、不参与计时、不会被叫醒。
 */
export const SELF_MIND_ALLOWED_CHARACTERS: readonly string[] = ["char_1791043917367_q4asc"];

export function isSelfMindAllowed(characterId: string): boolean {
    return SELF_MIND_ALLOWED_CHARACTERS.includes(characterId);
}

export function isCharacterEnabled(config: SelfMindConfig, characterId: string): boolean {
    return config.characters[characterId]?.enabled === true;
}

export function idleHoursFor(config: SelfMindConfig, characterId: string): number {
    return config.characters[characterId]?.idleHours ?? config.idleHours;
}

export function maxPerDayFor(config: SelfMindConfig, characterId: string): number {
    return config.maxPerDay;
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

/**
 * 某个角色今天醒了几次。
 * 老记录里只有 sessionId 没有 characterId，所以按「会话集合」兜底匹配。
 */
export function countWakesToday(characterId: string, sessionIdsOfCharacter: string[], now: number = Date.now()): number {
    const today = localDayKey(now);
    const sessions = new Set(sessionIdsOfCharacter);
    // 手动测试不计入日上限，只有自动醒来才吃配额
    return loadSelfMindStore().records.filter(record =>
        !record.skipped
        && !record.error
        && record.manual !== true
        && localDayKey(record.at) === today
        && (record.characterId === characterId || sessions.has(record.sessionId)),
    ).length;
}

/** 这个角色最后一次成功醒来（含静默），用于「醒来之后重新计时」 */
export function lastWakeAt(characterId: string, sessionIdsOfCharacter: string[]): number | null {
    const sessions = new Set(sessionIdsOfCharacter);
    const records = loadSelfMindStore().records.filter(record =>
        !record.skipped
        && !record.error
        && (record.characterId === characterId || sessions.has(record.sessionId)),
    );
    if (records.length === 0) return null;
    return records[records.length - 1].at;
}

export function isQuietHour(config: SelfMindConfig, at: number = Date.now()): boolean {
    const hour = new Date(at).getHours();
    const { quietStartHour: start, quietEndHour: end } = config;
    if (start === end) return false;
    if (start < end) return hour >= start && hour < end;
    // 跨零点，例如 22 → 8
    return hour >= start || hour < end;
}
