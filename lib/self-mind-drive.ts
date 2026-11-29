import { kvGet, kvSet, registerKvMigration } from "./kv-db";

/**
 * self-mind 的四股劲儿（纯新增，独立 kv 键，不碰 Free Mind / 定时唤醒）。
 *
 * 设计约束（和用户逐条定的）：
 *   · 宿主只做三件事：按时间推、到线叫醒、醒完结算。**不读** self/ 目录、不读外脑、
 *     不读他写了什么——只看他这次醒有没有动手（工具调用 / 落气泡）。
 *   · 有代价：动手了那股就落；看了一眼什么都没做，就少落一点并记一次「放弃了」；
 *     连着放弃三次，那股会自己冷下来（涨速减半 24 小时）。
 *   · 一次只惦记一件事：永远只有最高的那股在起作用，其余不动。
 *   · 名字用他自己的口气：线头 / 计划 / 漂着 / 思念。
 */
export const SELF_MIND_DRIVES_KEY = "ai_phone_self_mind_drives_v1";

registerKvMigration(SELF_MIND_DRIVES_KEY);

export type DriveId = "thread" | "plan" | "float" | "longing";

export const DRIVE_IDS: DriveId[] = ["thread", "plan", "float", "longing"];

export const DRIVE_LABELS: Record<DriveId, string> = {
    thread: "线头",
    plan: "计划",
    float: "漂着",
    longing: "思念",
};

/** 每小时自然涨幅 */
const DRIVE_RATE: Record<DriveId, number> = {
    thread: 0.015,
    plan: 0.01,
    float: 0.04,
    longing: 0.175,
};

/** 过线阈值 */
export const DRIVE_THRESHOLD = 0.7;

/** 连续放弃到这个次数，那股冷下来 */
const GIVE_UP_LIMIT = 3;
const GIVE_UP_COOL_MS = 24 * 3600_000;
/** 他说完话、她还没接：思念涨得慢，别一天刷四条消息 */
const LONGING_UNANSWERED_SLOWDOWN = 0.35;

const GIVE_UP_SLOWDOWN = 0.5;

export type DriveState = {
    level: number;
    lastAt: number;
    lastReason?: string;
    gaveUp: number;
    coolUntil?: number;
};

export type DriveMap = Record<DriveId, DriveState>;

export type DriveStore = Record<string, DriveMap>;

function clamp01(n: number): number {
    return Math.min(1, Math.max(0, n));
}

function emptyDrive(at: number): DriveState {
    return { level: 0, lastAt: at, gaveUp: 0 };
}

export function emptyDrives(at: number): DriveMap {
    return {
        thread: emptyDrive(at),
        plan: emptyDrive(at),
        float: emptyDrive(at),
        longing: emptyDrive(at),
    };
}

function normalizeDrive(raw: unknown, fallbackAt: number): DriveState {
    if (!raw || typeof raw !== "object") return emptyDrive(fallbackAt);
    const item = raw as Partial<DriveState>;
    return {
        level: typeof item.level === "number" && Number.isFinite(item.level) ? clamp01(item.level) : 0,
        lastAt: typeof item.lastAt === "number" && Number.isFinite(item.lastAt) ? item.lastAt : fallbackAt,
        lastReason: typeof item.lastReason === "string" ? item.lastReason : undefined,
        gaveUp: typeof item.gaveUp === "number" && Number.isFinite(item.gaveUp) ? Math.max(0, Math.round(item.gaveUp)) : 0,
        coolUntil: typeof item.coolUntil === "number" && Number.isFinite(item.coolUntil) ? item.coolUntil : undefined,
    };
}

export function loadDriveStore(): DriveStore {
    if (typeof window === "undefined") return {};
    try {
        const raw = kvGet(SELF_MIND_DRIVES_KEY);
        if (!raw) return {};
        const parsed = JSON.parse(raw) as Record<string, unknown>;
        if (!parsed || typeof parsed !== "object") return {};
        const out: DriveStore = {};
        const now = Date.now();
        for (const [characterId, value] of Object.entries(parsed)) {
            if (!value || typeof value !== "object") continue;
            const item = value as Record<string, unknown>;
            const map = emptyDrives(now);
            for (const id of DRIVE_IDS) map[id] = normalizeDrive(item[id], now);
            out[characterId] = map;
        }
        return out;
    } catch {
        return {};
    }
}

export function saveDriveStore(store: DriveStore): void {
    if (typeof window === "undefined") return;
    kvSet(SELF_MIND_DRIVES_KEY, JSON.stringify(store));
}

/** 夜里漂得快的时段（不醒时段之外的那段深夜也算夜里） */
function isNightHour(at: number): boolean {
    const hour = new Date(at).getHours();
    return hour >= 22 || hour < 6;
}

/**
 * 按时间把四股推到现在。纯计算 + 写回，不生成、不联网。
 * @param at 上一次他的消息时间（用来判断「她走了多久」），不需要归零就用 null
 */
export function tickDrives(
    characterId: string,
    now: number = Date.now(),
    userLastAt: number | null = null,
    persist: boolean = true,
    unanswered: boolean = false,
): DriveMap {
    const store = loadDriveStore();
    const map = store[characterId] ?? emptyDrives(now);
    for (const id of DRIVE_IDS) {
        const drive = map[id];
        if (now <= drive.lastAt) continue;
        const hours = (now - drive.lastAt) / 3600_000;
        let rate = DRIVE_RATE[id];
        if (id === "float" && isNightHour(drive.lastAt) && isNightHour(now)) rate *= 2;
        if (drive.coolUntil && now < drive.coolUntil) rate *= GIVE_UP_SLOWDOWN;
        drive.level = clamp01(drive.level + rate * hours);
        drive.lastAt = now;
    }
    // 思念只看「她多久没说话」：她一发消息就归零，不是慢慢落。
    if (userLastAt !== null) {
        const longing = map.longing;
        if (userLastAt > longing.lastAt) {
            longing.level = 0;
            longing.lastAt = userLastAt;
            longing.gaveUp = 0;
            longing.lastReason = undefined;
        } else {
            const hours = Math.max(0, (now - userLastAt) / 3600_000);
            const rate = DRIVE_RATE.longing * (unanswered ? LONGING_UNANSWERED_SLOWDOWN : 1);
            longing.level = clamp01(rate * hours);
            longing.lastAt = now;
        }
    }
    if (persist) {
        store[characterId] = map;
        saveDriveStore(store);
    }
    return map;
}

/** 最高的那股；全都贴着 0 时返回 null */
export function dominantDrive(map: DriveMap): { id: DriveId; state: DriveState } | null {
    let best: { id: DriveId; state: DriveState } | null = null;
    for (const id of DRIVE_IDS) {
        const state = map[id];
        if (!best || state.level > best.state.level) best = { id, state };
    }
    return best && best.state.level > 0 ? best : null;
}

export function isDriveOverLine(map: DriveMap): boolean {
    const top = dominantDrive(map);
    return top !== null && top.state.level >= DRIVE_THRESHOLD;
}

/**
 * 醒完之后结算。只看「有没有动手」，不读内容。
 *   acted=true ：那股 ×0.35，放弃计数清零
 *   acted=false：那股 ×0.65，放弃计数 +1；连放弃三次就冷掉 24 小时
 */
export function settleDrives(characterId: string, acted: boolean, now: number = Date.now()): void {
    const store = loadDriveStore();
    const map = store[characterId];
    if (!map) return;
    const top = dominantDrive(map);
    if (!top) return;
    const drive = map[top.id];
    if (acted) {
        drive.level = clamp01(drive.level * 0.35);
        drive.gaveUp = 0;
        drive.lastReason = "动了手";
    } else {
        drive.level = clamp01(drive.level * 0.65);
        drive.gaveUp += 1;
        drive.lastReason = "看了一眼，没动";
        if (drive.gaveUp >= GIVE_UP_LIMIT) {
            drive.coolUntil = now + GIVE_UP_COOL_MS;
            drive.gaveUp = 0;
        }
    }
    drive.lastAt = now;
    store[characterId] = map;
    saveDriveStore(store);
}

/** 记一句来由（给她问的那句、他做成的事），不超过一行 */
export function noteDrive(characterId: string, id: DriveId, reason: string, now: number = Date.now()): void {
    const store = loadDriveStore();
    const map = store[characterId] ?? emptyDrives(now);
    const drive = map[id];
    drive.lastReason = reason.trim().slice(0, 60);
    drive.lastAt = now;
    store[characterId] = map;
    saveDriveStore(store);
}

/** 过线时出现在处境句里的那一句。陈述，不是任务。 */
export function driveLine(id: DriveId): string {
    switch (id) {
        case "thread":
            return "你心里有个线头还没拽完。";
        case "plan":
            return "你那件事推到一半停在那儿了。";
        case "float":
            return "屋里太静了，你漂着。";
        case "longing":
            return "你有点想她。";
        default:
            return "";
    }
}

/** 调试用：把某股直接拉到线上（只在 /self-mind 测试页用） */
export function forceDrive(characterId: string, id: DriveId, level: number = 0.85, now: number = Date.now()): void {
    const store = loadDriveStore();
    const map = store[characterId] ?? emptyDrives(now);
    const drive = map[id];
    drive.level = clamp01(level);
    drive.lastAt = now;
    drive.coolUntil = undefined;
    drive.gaveUp = 0;
    store[characterId] = map;
    saveDriveStore(store);
}
