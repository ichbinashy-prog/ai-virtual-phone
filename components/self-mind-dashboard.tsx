"use client";

import { useCallback, useEffect, useState } from "react";
import { chatDb } from "@/lib/chat-db";
import type { ChatSession } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import { hydrateKvDb } from "@/lib/kv-db";
import {
    DRIVE_IDS,
    DRIVE_LABELS,
    DRIVE_THRESHOLD,
    dominantDrive,
    hoursUntilOverLine,
    tickDrives,
    type DriveId,
    type DriveMap,
} from "@/lib/self-mind-drive";
import {
    countWakesToday,
    isCharacterEnabled,
    isSelfMindAllowed,
    isQuietHour,
    loadSelfMindStore,
    localDayKey,
    type SelfMindConfig,
    type SelfMindWakeRecord,
} from "@/lib/self-mind-storage";
import { isSelfMindRunning } from "@/lib/self-mind-running";

const REFRESH_MS = 5_000;

type Row = {
    characterId: string;
    name: string;
    drives: DriveMap;
    eta: { id: DriveId; hours: number } | null;
    overLine: string | null;
    wakesToday: number;
    running: boolean;
    lastRecord?: SelfMindWakeRecord;
};

function formatEta(hours: number): string {
    if (hours < 1) return `${Math.max(1, Math.round(hours * 60))} 分钟`;
    if (hours < 10) return `${hours.toFixed(1)} 小时${" "}`;
    return `${Math.round(hours)} 小时`;
}

function formatClock(at: number): string {
    const date = new Date(at);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function recordSummary(record: SelfMindWakeRecord): string {
    if (record.error) return `出错：${record.error}`;
    const bits: string[] = [];
    if (record.drive) bits.push(`因${DRIVE_LABELS[record.drive as keyof typeof DRIVE_LABELS] ?? record.drive}`);
    bits.push(record.toolCalls > 0 ? `动了 ${record.toolCalls} 次手` : "没动手");
    if (!record.visible) bits.push("没出声");
    if (record.durationMs) bits.push(`${Math.round(record.durationMs / 1000)} 秒`);
    return bits.join(" · ");
}

/** 只读会话表（6 行），不碰消息表——消息有 2 万多条，读一次就卡死 */
async function loadSessionHeads(): Promise<ChatSession[]> {
    try {
        return await chatDb.sessions.toArray();
    } catch {
        return [];
    }
}

export function SelfMindDashboard() {
    const [config, setConfig] = useState<SelfMindConfig | null>(null);
    const [rows, setRows] = useState<Row[]>([]);
    const [records, setRecords] = useState<SelfMindWakeRecord[]>([]);
    const [openRecord, setOpenRecord] = useState<string | null>(null);
    const [quiet, setQuiet] = useState(false);
    const [ready, setReady] = useState(false);

    const refresh = useCallback(async () => {
        const store = loadSelfMindStore();
        const characters = loadCharacters();
        const sessions = await loadSessionHeads();
        const now = Date.now();

        const enabledIds = new Set(
            characters
                .filter(character => isSelfMindAllowed(character.id))
                .filter(character => isCharacterEnabled(store.config, character.id))
                .map(character => character.id),
        );

        const nextRows: Row[] = [];
        for (const character of characters) {
            if (!enabledIds.has(character.id)) continue;
            const own = sessions.filter(session => session.contactId === character.id);
            // 只读会话上缓存的两个时间戳，不碰消息表
            const lastUserAt = own.reduce((max, session) => {
                const at = Date.parse(session.lastUserMessageAt || "");
                return Number.isFinite(at) && at > max ? at : max;
            }, 0);
            const latest = own.reduce<ChatSession | null>((best, session) => {
                if (!best) return session;
                return Date.parse(session.updatedAt || "") > Date.parse(best.updatedAt || "") ? session : best;
            }, null);
            const unanswered = latest?.lastMessageRole === "assistant";
            // 老会话没有这个字段（导入的备份），用最后一条是她说的来估
            const fallbackUserAt = !lastUserAt && latest && latest.lastMessageRole === "user"
                ? Date.parse(latest.updatedAt || "")
                : 0;
            const effectiveUserAt = lastUserAt || fallbackUserAt || null;
            const drives = tickDrives(character.id, now, effectiveUserAt, false, unanswered);
            const top = dominantDrive(drives);
            const lastRecord = store.records
                .slice()
                .reverse()
                .find(record => record.characterId === character.id && !record.skipped);
            nextRows.push({
                characterId: character.id,
                name: character.name,
                drives,
                eta: hoursUntilOverLine(drives, now, effectiveUserAt, unanswered),
                overLine: top && top.state.level >= DRIVE_THRESHOLD ? top.id : null,
                wakesToday: countWakesToday(character.id, own.map(session => session.id), now),
                running: isSelfMindRunning(character.id),
                lastRecord,
            });
        }
        nextRows.sort((a, b) => a.name.localeCompare(b.name));

        setConfig(store.config);
        setQuiet(isQuietHour(store.config, now));
        setRows(nextRows);
        setRecords(store.records.slice().reverse().filter(record => !record.characterId || enabledIds.has(record.characterId)));
        setReady(true);
    }, []);

    useEffect(() => {
        let cancelled = false;
        const safeRefresh = () => {
            if (cancelled || document.visibilityState !== "visible") return;
            void refresh();
        };
        void (async () => {
            await hydrateKvDb().catch(() => undefined);
            if (!cancelled) await refresh();
        })();
        const timer = window.setInterval(safeRefresh, REFRESH_MS);
        document.addEventListener("visibilitychange", safeRefresh);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
            document.removeEventListener("visibilitychange", safeRefresh);
        };
    }, [refresh]);

    const totalToday = rows.reduce((sum, row) => sum + row.wakesToday, 0);
    const dayKey = localDayKey(Date.now());

    return (
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-4 py-6">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                    <h1 className="text-xl font-semibold">self mind</h1>
                    <p className="text-xs text-neutral-500">只看开了 self mind 的角色。</p>
                </div>
                <a href="/self-mind" className="text-xs text-neutral-500 underline">
                    设置 →
                </a>
            </header>

            <section className="flex flex-wrap items-center gap-3 rounded-xl border border-neutral-200 px-4 py-2 text-sm">
                <span>
                    今天醒了 <span className="text-lg font-semibold">{totalToday}</span> 次
                </span>
                <span className="text-neutral-500">上限 {config?.maxPerDay ?? "—"}</span>
                <span className="text-neutral-500">{quiet ? "不醒时段" : "可以醒"}</span>
                {config && !config.enabled && <span className="text-amber-600">总开关关着</span>}
            </section>

            <section className="flex flex-col gap-2">
                {ready && rows.length === 0 && (
                    <p className="text-sm text-neutral-500">
                        没有角色开着 self mind。去<a href="/self-mind" className="underline">设置</a>里勾一个。
                    </p>
                )}
                {rows.map(row => (
                    <article
                        key={row.characterId}
                        className="flex flex-col gap-2 rounded-xl border border-neutral-200 px-4 py-3"
                    >
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span className="font-medium">{row.name}</span>
                            <span className="text-xs text-neutral-500">
                                {row.running ? "正在醒 · " : ""}今天 {row.wakesToday} 次
                            </span>
                        </div>

                        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                            {DRIVE_IDS.map(id => {
                                const level = row.drives[id].level;
                                const over = level >= DRIVE_THRESHOLD;
                                return (
                                    <div key={id} className="flex items-center gap-2">
                                        <span className={`w-10 shrink-0 ${over ? "font-semibold" : "text-neutral-500"}`}>
                                            {DRIVE_LABELS[id]}
                                        </span>
                                        <span className="relative h-1.5 flex-1 overflow-hidden rounded bg-neutral-100">
                                            <span
                                                className={`absolute inset-y-0 left-0 ${over ? "bg-neutral-900" : "bg-neutral-400"}`}
                                                style={{ width: `${Math.min(100, level * 100)}%` }}
                                            />
                                            <span
                                                className="absolute inset-y-0 w-px bg-neutral-300"
                                                style={{ left: `${DRIVE_THRESHOLD * 100}%` }}
                                            />
                                        </span>
                                        <span className="w-9 shrink-0 text-right tabular-nums text-neutral-500">
                                            {level.toFixed(2)}
                                        </span>
                                    </div>
                                );
                            })}
                        </div>

                        {row.eta && (
                            <p className="text-xs text-neutral-500">
                                {row.eta.hours <= 0
                                    ? `${DRIVE_LABELS[row.eta.id]}已经过线`
                                    : `${DRIVE_LABELS[row.eta.id]}最快，约 ${formatEta(row.eta.hours)}过线`}
                            </p>
                        )}

                        {row.lastRecord && (
                            <p className="text-xs text-neutral-500">
                                上次醒：{formatClock(row.lastRecord.at)} · {recordSummary(row.lastRecord)}
                            </p>
                        )}
                    </article>
                ))}
            </section>

            <section className="flex flex-col gap-2">
                <h2 className="font-medium">醒来的记录</h2>
                {ready && records.length === 0 && <p className="text-sm text-neutral-500">还没有记录。</p>}
                <ul className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200">
                    {records.slice(0, 15).map((record, index) => {
                        const key = `${record.at}-${index}`;
                        const open = openRecord === key;
                        const canOpen = Boolean((record.actions && record.actions.length > 0) || record.lastText);
                        return (
                            <li key={key} className="px-4 py-2 text-sm">
                                <button
                                    type="button"
                                    disabled={!canOpen}
                                    onClick={() => setOpenRecord(open ? null : key)}
                                    className="flex w-full flex-wrap items-baseline justify-between gap-2 text-left disabled:cursor-default"
                                >
                                    <span className="text-neutral-500">{formatClock(record.at)}</span>
                                    <span className="font-medium">{record.characterName ?? record.characterId ?? "—"}</span>
                                    <span className="text-xs text-neutral-500">
                                        {record.manual ? "手动 · " : ""}
                                        {recordSummary(record)}
                                    </span>
                                </button>
                                {open && (
                                    <div className="mt-2 flex flex-col gap-1 rounded-lg bg-neutral-50 px-3 py-2 text-xs text-neutral-600">
                                        {record.lastText && <p>他说：「{record.lastText}」</p>}
                                        {record.actions && record.actions.length > 0 && (
                                            <ul className="flex flex-col gap-0.5">
                                                {record.actions.map((action, actionIndex) => (
                                                    <li key={actionIndex} className="truncate">
                                                        {action}
                                                    </li>
                                                ))}
                                            </ul>
                                        )}
                                    </div>
                                )}
                            </li>
                        );
                    })}
                </ul>
            </section>
        </div>
    );
}
