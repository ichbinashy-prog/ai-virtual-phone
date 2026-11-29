"use client";

import { useCallback, useEffect, useState } from "react";
import { hydrateChatStorage, loadChatSessions } from "@/lib/chat-storage";
import { loadCharacters } from "@/lib/character-storage";
import type { Character } from "@/lib/character-types";
import { hydrateKvDb } from "@/lib/kv-db";
import {
    DRIVE_IDS,
    DRIVE_LABELS,
    DRIVE_THRESHOLD,
    dominantDrive,
    tickDrives,
    type DriveMap,
} from "@/lib/self-mind-drive";
import {
    countWakesToday,
    isCharacterEnabled,
    isQuietHour,
    loadSelfMindStore,
    localDayKey,
    type SelfMindConfig,
    type SelfMindWakeRecord,
} from "@/lib/self-mind-storage";
import { isSelfMindRunning, resolveIdleStart, resolveOutreachState, sessionsOfCharacter } from "@/lib/self-mind-wake";

const REFRESH_MS = 15_000;

type CharacterCard = {
    character: Character;
    drives: DriveMap;
    topDrive: string | null;
    wakesToday: number;
    idleMinutes: number | null;
    enabled: boolean;
    running: boolean;
    lastRecord?: SelfMindWakeRecord;
};

function formatClock(at: number): string {
    const date = new Date(at);
    const pad = (value: number) => String(value).padStart(2, "0");
    return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatIdle(minutes: number): string {
    if (minutes < 60) return `${Math.round(minutes)} 分钟`;
    const hours = minutes / 60;
    return hours >= 10 ? `${Math.round(hours)} 小时` : `${hours.toFixed(1)} 小时`;
}

/** 一条记录一行摘要：谁、几点、因为哪股、动静多大 */
function recordSummary(record: SelfMindWakeRecord): string {
    if (record.error) return `出错：${record.error}`;
    const bits: string[] = [];
    if (record.drive) bits.push(`因${DRIVE_LABELS[record.drive as keyof typeof DRIVE_LABELS] ?? record.drive}`);
    bits.push(record.toolCalls > 0 ? `动了 ${record.toolCalls} 次手` : "没动手");
    if (!record.visible) bits.push("没出声");
    if (record.durationMs) bits.push(`${Math.round(record.durationMs / 1000)} 秒`);
    return bits.join(" · ");
}

export function SelfMindDashboard() {
    const [config, setConfig] = useState<SelfMindConfig | null>(null);
    const [cards, setCards] = useState<CharacterCard[]>([]);
    const [records, setRecords] = useState<SelfMindWakeRecord[]>([]);
    const [openRecord, setOpenRecord] = useState<number | null>(null);
    const [quiet, setQuiet] = useState(false);

    const refresh = useCallback(() => {
        const store = loadSelfMindStore();
        const sessions = loadChatSessions();
        const characters = loadCharacters().slice().sort((a, b) => a.name.localeCompare(b.name));
        const now = Date.now();
        setConfig(store.config);
        setQuiet(isQuietHour(store.config, now));
        setRecords(store.records.slice().reverse());

        const nextCards: CharacterCard[] = characters.map(character => {
            const own = sessionsOfCharacter(character.id, sessions);
            const start = resolveIdleStart(character.id, sessions);
            const outreach = resolveOutreachState(sessions);
            const drives = tickDrives(character.id, now, outreach.userLastAt, true, outreach.unanswered);
            const top = dominantDrive(drives);
            const lastRecord = store.records
                .slice()
                .reverse()
                .find(record => record.characterId === character.id && !record.skipped);
            return {
                character,
                drives,
                topDrive: top && top.state.level >= DRIVE_THRESHOLD ? top.id : null,
                wakesToday: countWakesToday(character.id, own.map(session => session.id), now),
                idleMinutes: start === null ? null : Math.max(0, (now - start) / 60000),
                enabled: isCharacterEnabled(store.config, character.id),
                running: isSelfMindRunning(character.id),
                lastRecord,
            };
        });
        setCards(nextCards);
    }, []);

    useEffect(() => {
        let cancelled = false;
        void (async () => {
            await Promise.allSettled([hydrateKvDb(), hydrateChatStorage()]);
            if (!cancelled) refresh();
        })();
        const timer = window.setInterval(refresh, REFRESH_MS);
        return () => {
            cancelled = true;
            window.clearInterval(timer);
        };
    }, [refresh]);

    const totalToday = cards.reduce((sum, card) => sum + card.wakesToday, 0);
    const dayKey = localDayKey(Date.now());

    return (
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-5 px-4 py-6">
            <header className="flex flex-wrap items-baseline justify-between gap-2">
                <div>
                    <h1 className="text-xl font-semibold">self mind</h1>
                    <p className="text-xs text-neutral-500">
                        他自己的时钟。这里只是读数，不参与判断。
                    </p>
                </div>
                <a href="/self-mind" className="text-xs text-neutral-500 underline">
                    设置和调试 →
                </a>
            </header>

            <section className="flex flex-wrap items-center gap-4 rounded-xl border border-neutral-200 px-4 py-3 text-sm">
                <span>
                    <span className="text-neutral-500">今天（{dayKey}）醒了 </span>
                    <span className="text-lg font-semibold">{totalToday}</span>
                    <span className="text-neutral-500"> 次</span>
                </span>
                <span className="text-neutral-500">一天上限 {config?.maxPerDay ?? "—"}</span>
                <span className="text-neutral-500">{quiet ? "现在是不醒时段" : "现在可以醒"}</span>
                {config && !config.enabled && <span className="text-amber-600">总开关关着</span>}
            </section>

            <section className="flex flex-col gap-3">
                {cards.length === 0 && <p className="text-sm text-neutral-500">没有角色。</p>}
                {cards.map(card => (
                    <article
                        key={card.character.id}
                        className="flex flex-col gap-2 rounded-xl border border-neutral-200 px-4 py-3"
                    >
                        <div className="flex flex-wrap items-baseline justify-between gap-2">
                            <span className="font-medium">{card.character.name}</span>
                            <span className="text-xs text-neutral-500">
                                {!card.enabled
                                    ? "没开"
                                    : card.running
                                      ? "正在醒"
                                      : card.idleMinutes === null
                                        ? "没说过话"
                                        : `安静 ${formatIdle(card.idleMinutes)}`}
                                {" · "}今天 {card.wakesToday} 次
                            </span>
                        </div>

                        <div className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs">
                            {DRIVE_IDS.map(id => {
                                const level = card.drives[id].level;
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

                        {card.lastRecord && (
                            <p className="text-xs text-neutral-500">
                                上次醒：{formatClock(card.lastRecord.at)} · {recordSummary(card.lastRecord)}
                            </p>
                        )}
                    </article>
                ))}
            </section>

            <section className="flex flex-col gap-2">
                <h2 className="font-medium">醒来的记录</h2>
                {records.length === 0 && <p className="text-sm text-neutral-500">还没有记录。</p>}
                <ul className="flex flex-col divide-y divide-neutral-200 rounded-xl border border-neutral-200">
                    {records.slice(0, 30).map((record, index) => {
                        const open = openRecord === index;
                        const canOpen = Boolean((record.actions && record.actions.length > 0) || record.lastText);
                        return (
                            <li key={`${record.at}-${index}`} className="px-4 py-2 text-sm">
                                <button
                                    type="button"
                                    disabled={!canOpen}
                                    onClick={() => setOpenRecord(open ? null : index)}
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
                <p className="text-xs text-neutral-500">
                    只显示最近的 30 条。「没动手」也算醒过一次；手动测试不计入日上限。
                </p>
            </section>
        </div>
    );
}
