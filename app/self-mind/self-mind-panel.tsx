"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { chatDb } from "@/lib/chat-db";
import type { ChatSession } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { hydrateKvDb } from "@/lib/kv-db";
import {
    DRIVE_IDS,
    DRIVE_LABELS,
    DRIVE_THRESHOLD,
    forceDrive,
    tickDrives,
    type DriveMap,
} from "@/lib/self-mind-drive";
import {
    countWakesToday,
    idleHoursFor,
    isCharacterEnabled,
    isSelfMindAllowed,
    isQuietHour,
    loadSelfMindStore,
    localDayKey,
    saveSelfMindStore,
    setCharacterEnabled,
    setCharacterIdleHours,
    updateSelfMindConfig,
    type SelfMindConfig,
    type SelfMindWakeRecord,
} from "@/lib/self-mind-storage";
import {
    buildSelfMindIntent,
    isSelfMindRunning,
    resolveCharacterSession,
    sessionsOfCharacter,
    tickSelfMind,
    wakeSelfMind,
} from "@/lib/self-mind-wake";

const POLL_INTERVAL_MS = 30_000;

function formatTime(at: number): string {
    const d = new Date(at);
    const pad = (n: number) => String(n).padStart(2, "0");
    return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function formatIdle(minutes: number): string {
    if (minutes < 60) return `${Math.round(minutes)} 分钟`;
    const hours = minutes / 60;
    return hours >= 10 ? `${Math.round(hours)} 小时` : `${hours.toFixed(1)} 小时`;
}

const SKIP_LABELS: Record<string, string> = {
    already_running: "正在醒",
    missing_session: "没有会话",
    missing_character: "角色不存在",
    disabled: "没开",
    no_messages: "还没说过话",
    not_idle: "还没安静够",
    quiet_hours: "安静时段",
    daily_limit: "今天够了",
    failed_twice: "今天失败两次",
    no_drive: "没有劲儿过线",
};

type CharacterRow = {
    character: Character;
    idleMinutes: number | null;
    sessions: number;
    wakesToday: number;
    running: boolean;
    drives: DriveMap;
};

export function SelfMindPanel() {
    const [config, setConfig] = useState<SelfMindConfig>(() => loadSelfMindStore().config);
    const [records, setRecords] = useState<SelfMindWakeRecord[]>(() => loadSelfMindStore().records.slice().reverse());
    const [rows, setRows] = useState<CharacterRow[]>([]);
    const [autoTick, setAutoTick] = useState(false);
    const [busyCharacterId, setBusyCharacterId] = useState<string | null>(null);
    const [notice, setNotice] = useState("");
    const tickRef = useRef(false);
    const sessionsRef = useRef<ChatSession[] | null>(null);

    const refresh = useCallback(async () => {
        const store = loadSelfMindStore();
        setConfig(store.config);
        setRecords(store.records.slice().reverse());
        const characters = loadCharacters()
            .filter(character => isSelfMindAllowed(character.id))
            .sort((a, b) => a.name.localeCompare(b.name));
        if (!sessionsRef.current) {
            try {
                sessionsRef.current = await chatDb.sessions.toArray();
            } catch {
                sessionsRef.current = [];
            }
        }
        const sessions = sessionsRef.current;
        const now = Date.now();
        const nextRows: CharacterRow[] = characters.map(character => {
            const own = sessionsOfCharacter(character.id, sessions);
            const lastActivity = own.reduce((max, session) => {
                const at = Date.parse(session.updatedAt || "");
                return Number.isFinite(at) && at > max ? at : max;
            }, 0);
            return {
                character,
                idleMinutes: lastActivity ? Math.max(0, (now - lastActivity) / 60000) : null,
                sessions: own.length,
                wakesToday: countWakesToday(character.id, own.map(session => session.id), now),
                running: isSelfMindRunning(character.id),
                drives: tickDrives(character.id, now, lastActivity || null, false),
            };
        });
        setRows(nextRows);
    }, []);

    useEffect(() => {
        // 这个页面不在桌面壳里，没人替它初始化存储：kv 和聊天缓存都得自己灌。
        let cancelled = false;
        void (async () => {
            await hydrateKvDb().catch(() => undefined);
            if (!cancelled) await refresh();
        })();
        const timer = window.setInterval(refresh, POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [refresh]);

    useEffect(() => {
        if (!autoTick) return;
        let cancelled = false;
        const run = async () => {
            if (tickRef.current || cancelled) return;
            tickRef.current = true;
            try {
                const outcomes = await tickSelfMind();
                if (!cancelled && outcomes.length > 0) {
                    setNotice(`自动唤醒 ${outcomes.length} 次`);
                    refresh();
                }
            } catch (error) {
                if (!cancelled) setNotice(`自动唤醒出错：${error instanceof Error ? error.message : String(error)}`);
            } finally {
                tickRef.current = false;
            }
        };
        void run();
        const timer = window.setInterval(run, POLL_INTERVAL_MS);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [autoTick, refresh]);

    const quietNow = useMemo(() => isQuietHour(config), [config]);

    const patch = (next: Partial<SelfMindConfig>) => {
        const saved = updateSelfMindConfig(next);
        setConfig(saved);
        refresh();
    };

    const toggleCharacter = (characterId: string, enabled: boolean) => {
        setConfig(setCharacterEnabled(characterId, enabled));
        refresh();
    };

    const changeCharacterIdleHours = (characterId: string, raw: string) => {
        const trimmed = raw.trim();
        const value = trimmed === "" ? undefined : Number(trimmed);
        setConfig(setCharacterIdleHours(characterId, Number.isFinite(value as number) ? (value as number) : undefined));
        refresh();
    };

    const wakeNow = async (characterId: string) => {
        setBusyCharacterId(characterId);
        setNotice("");
        const outcome = await wakeSelfMind(characterId, { manual: true });
        setBusyCharacterId(null);
        setNotice(outcome.ok
            ? `醒了一次：${outcome.visible ? "落了气泡" : "静默"}，调工具 ${outcome.toolCalls ?? 0} 次，耗时 ${Math.round((outcome.durationMs ?? 0) / 1000)} 秒`
            : `没醒：${outcome.skipped ? SKIP_LABELS[outcome.skipped] ?? outcome.skipped : "生成失败"}`);
        sessionsRef.current = null;
        refresh();
    };

    const copyIntent = async (characterId: string) => {
        const row = rows.find(item => item.character.id === characterId);
        const intent = buildSelfMindIntent(row?.idleMinutes ?? 0);
        try {
            await navigator.clipboard.writeText(intent);
            setNotice("醒来那段话已复制");
        } catch {
            setNotice(intent);
        }
    };

    const resetRecords = () => {
        // 清空实验记录：只动 self-mind 自己的键，不碰任何现有功能的数据
        const store = loadSelfMindStore();
        saveSelfMindStore({ config: store.config, records: [] });
        refresh();
    };

    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 p-6 text-sm">
            <header className="flex flex-col gap-1">
                <div className="flex items-baseline justify-between gap-2">
                    <h1 className="text-xl font-semibold">self mind</h1>
                    <a href="/self-mind/dashboard" className="text-xs text-neutral-500 underline">
                        看板 →
                    </a>
                </div>
                <p className="text-neutral-500">
                    纯新增测试页：只读聊天记录，只往聊天里写他自己说的话。不接入 Free Mind、不改任何现有设置。默认关闭。
                </p>
            </header>

            <section className="flex flex-col gap-3 rounded-xl border border-neutral-200 p-4">
                <label className="flex items-center gap-2">
                    <input
                        type="checkbox"
                        checked={config.enabled}
                        onChange={event => patch({ enabled: event.target.checked })}
                    />
                    <span className="font-medium">启用（页面开着时才轮询）</span>
                </label>

                <div className="flex flex-wrap items-center gap-4">
                    <label className="flex items-center gap-2">
                        <span>默认安静</span>
                        <input
                            type="number"
                            min={0.25}
                            max={72}
                            step={0.5}
                            value={config.idleHours}
                            onChange={event => patch({ idleHours: Number(event.target.value) })}
                            className="w-20 rounded border border-neutral-300 px-2 py-1"
                        />
                        <span>小时醒一次</span>
                    </label>
                    <label className="flex items-center gap-2">
                        <span>一天最多</span>
                        <input
                            type="number"
                            min={1}
                            max={24}
                            value={config.maxPerDay}
                            onChange={event => patch({ maxPerDay: Number(event.target.value) })}
                            className="w-16 rounded border border-neutral-300 px-2 py-1"
                        />
                        <span>次（每个角色）</span>
                    </label>
                    <label className="flex items-center gap-2">
                        <span>不醒时段</span>
                        <input
                            type="number"
                            min={0}
                            max={23}
                            value={config.quietStartHour}
                            onChange={event => patch({ quietStartHour: Number(event.target.value) })}
                            className="w-16 rounded border border-neutral-300 px-2 py-1"
                        />
                        <span>点到</span>
                        <input
                            type="number"
                            min={0}
                            max={23}
                            value={config.quietEndHour}
                            onChange={event => patch({ quietEndHour: Number(event.target.value) })}
                            className="w-16 rounded border border-neutral-300 px-2 py-1"
                        />
                        <span>点{quietNow ? "（现在是安静时段）" : ""}</span>
                    </label>
                </div>

                <label className="flex items-center gap-2">
                    <input type="checkbox" checked={autoTick} onChange={event => setAutoTick(event.target.checked)} />
                    <span>页面开着时每 30 秒自动检查一次</span>
                </label>
            </section>

            <section className="flex flex-col gap-2">
                <h2 className="font-medium">谁可以自己醒</h2>
                <div className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200">
                    {rows.length === 0 && <div className="p-3 text-neutral-500">没有角色</div>}
                    {rows.map(row => {
                        const enabled = isCharacterEnabled(config, row.character.id);
                        const ownIdleHours = idleHoursFor(config, row.character.id);
                        const busy = busyCharacterId === row.character.id || row.running;
                        return (
                            <div key={row.character.id} className="flex flex-wrap items-center gap-3 p-3">
                                <input
                                    type="checkbox"
                                    checked={enabled}
                                    onChange={event => toggleCharacter(row.character.id, event.target.checked)}
                                />
                                <div className="flex min-w-0 flex-col">
                                    <span className="truncate font-medium">{row.character.name}</span>
                                    <span className="text-xs text-neutral-500">
                                        {row.sessions > 0 ? `${row.sessions} 个会话 · ` : "没有会话 · "}
                                        安静 {row.idleMinutes === null ? "—" : formatIdle(row.idleMinutes)}
                                        {" · "}今天醒了 {row.wakesToday} 次
                                    </span>
                                </div>
                                <div className="ml-auto flex items-center gap-2">
                                    <div className="flex items-center gap-1">
                                        {DRIVE_IDS.map(id => (
                                            <button
                                                key={id}
                                                type="button"
                                                onClick={() => {
                                                    forceDrive(row.character.id, id, 1);
                                                    refresh();
                                                }}
                                                title={`把「${DRIVE_LABELS[id]}」拉到过线，测试用`}
                                                className={`rounded border px-1.5 py-0.5 text-[11px] ${
                                                    row.drives[id].level >= DRIVE_THRESHOLD
                                                        ? "border-neutral-900 bg-neutral-900 text-white"
                                                        : "border-neutral-300 text-neutral-600"
                                                }`}
                                            >
                                                {DRIVE_LABELS[id]} {row.drives[id].level.toFixed(2)}
                                            </button>
                                        ))}
                                    </div>
                                    <label className="flex items-center gap-1 text-xs text-neutral-500">
                                        <input
                                            type="number"
                                            min={0.25}
                                            max={72}
                                            step={0.5}
                                            value={config.characters[row.character.id]?.idleHours ?? ""}
                                            placeholder={String(config.idleHours)}
                                            onChange={event => changeCharacterIdleHours(row.character.id, event.target.value)}
                                            className="w-14 rounded border border-neutral-300 px-1 py-0.5"
                                        />
                                        <span>小时</span>
                                    </label>
                                    <button
                                        type="button"
                                        onClick={() => void copyIntent(row.character.id)}
                                        className="rounded border border-neutral-300 px-2 py-1 text-xs"
                                    >
                                        看醒来那段话
                                    </button>
                                    <button
                                        type="button"
                                        disabled={busy || !resolveCharacterSession(row.character.id)}
                                        onClick={() => void wakeNow(row.character.id)}
                                        className="rounded bg-neutral-900 px-3 py-1 text-xs text-white disabled:opacity-40"
                                    >
                                        {busy ? "生成中…" : "现在就醒一次"}
                                    </button>
                                </div>
                            </div>
                        );
                    })}
                </div>
                <p className="text-xs text-neutral-500">
                    手动唤醒不计入日上限。自动唤醒需要：总开关 + 这个角色打开 + 超过安静时长 + 不在安静时段 + 没到日上限。
                    一个角色有多个会话时用最近活跃的那个。
                </p>
            </section>

            {notice && (
                <div className="rounded-lg bg-neutral-100 px-3 py-2 text-xs text-neutral-700">{notice}</div>
            )}

            <section className="flex flex-col gap-2">
                <div className="flex items-center justify-between">
                    <h2 className="font-medium">醒来记录（{localDayKey()} 起）</h2>
                    <button type="button" onClick={resetRecords} className="text-xs text-neutral-500 underline">
                        清空实验记录
                    </button>
                </div>
                <div className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200">
                    {records.length === 0 && <div className="p-3 text-neutral-500">还没有醒过</div>}
                    {records.map((record, index) => (
                        <div key={`${record.at}-${index}`} className="flex flex-col gap-0.5 p-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <span className="text-xs text-neutral-500">{formatTime(record.at)}</span>
                                <span className="font-medium">{record.characterName ?? record.characterId ?? record.sessionId}</span>
                                {record.manual && <span className="rounded bg-neutral-200 px-1 text-[10px]">手动</span>}
                                <span className="text-xs text-neutral-600">
                                    {record.error
                                        ? `失败：${record.error}`
                                        : record.skipped
                                            ? `跳过：${SKIP_LABELS[record.skipped] ?? record.skipped}`
                                            : `${record.visible ? "落了气泡" : "静默"} · 工具 ${record.toolCalls} 次 · 安静了 ${formatIdle(record.idleMinutes)}${record.durationMs ? ` · 耗时 ${Math.round(record.durationMs / 1000)} 秒` : ""}`}
                                </span>
                            </div>
                        </div>
                    ))}
                </div>
            </section>
        </div>
    );
}
