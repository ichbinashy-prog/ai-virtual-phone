"use client";

import { useEffect, useState } from "react";
import { Toggle } from "@/components/ui/form";
import { loadCharacters } from "@/lib/character-storage";
import {
    idleHoursFor,
    isCharacterEnabled,
    isSelfMindAllowed,
    loadSelfMindStore,
    setCharacterEnabled,
    setCharacterIdleHours,
    updateSelfMindConfig,
    type SelfMindConfig,
} from "@/lib/self-mind-storage";

/**
 * 设置里的 self mind 区块：他自己的作息。
 * 只写 self-mind 自己的 kv 键，不碰 Free Mind / 定时唤醒的任何设置。
 */
export function SelfMindSettings() {
    const [config, setConfig] = useState<SelfMindConfig>(() => loadSelfMindStore().config);
    const [characters, setCharacters] = useState(() => loadCharacters().filter(c => isSelfMindAllowed(c.id)));

    useEffect(() => {
        // 设置页通常已经在应用里，存储是热的；这里只是防止从别的入口直接打开。
        setConfig(loadSelfMindStore().config);
        setCharacters(loadCharacters().filter(c => isSelfMindAllowed(c.id)));
    }, []);

    const patch = (next: Partial<SelfMindConfig>) => setConfig(updateSelfMindConfig(next));

    return (
        <>
            <p className="menu-group-desc mx-2">
                self mind（不聊天的时候，他自己醒一次干点自己的事）
            </p>
            <div className="menu-group">
                <div className="menu-item">
                    <div className="menu-label-group">
                        <span className="menu-label">启用</span>
                        <span className="menu-desc">App 开着时每分钟看一次，安静够了就醒；关着就什么都不发生</span>
                    </div>
                    <Toggle checked={config.enabled} onChange={enabled => patch({ enabled })} />
                </div>

                <div className="menu-item">
                    <div className="menu-label-group">
                        <span className="menu-label">安静多久醒一次</span>
                        <span className="menu-desc">最后一条消息之后（谁的都算），并且不在聊天里</span>
                    </div>
                    <div className="menu-right flex items-center gap-1 ts-13">
                        <input
                            type="number"
                            min={0.25}
                            max={72}
                            step={0.5}
                            className="w-[64px] text-right border-none outline-none ts-13 text-[var(--c-text)] bg-transparent"
                            value={config.idleHours}
                            onChange={event => patch({ idleHours: Number(event.target.value) })}
                        />
                        <span>小时</span>
                    </div>
                </div>

                <div className="menu-item">
                    <div className="menu-label-group">
                        <span className="menu-label">一天最多</span>
                        <span className="menu-desc">每个角色单独算；醒着没说话也算一次</span>
                    </div>
                    <div className="menu-right flex items-center gap-1 ts-13">
                        <input
                            type="number"
                            min={1}
                            max={24}
                            className="w-[64px] text-right border-none outline-none ts-13 text-[var(--c-text)] bg-transparent"
                            value={config.maxPerDay}
                            onChange={event => patch({ maxPerDay: Number(event.target.value) })}
                        />
                        <span>次</span>
                    </div>
                </div>

                <div className="menu-item">
                    <div className="menu-label-group">
                        <span className="menu-label">不醒时段</span>
                        <span className="menu-desc">这段时间里他不会自己醒</span>
                    </div>
                    <div className="menu-right flex items-center gap-1 ts-13">
                        <input
                            type="number"
                            min={0}
                            max={23}
                            className="w-[48px] text-right border-none outline-none ts-13 text-[var(--c-text)] bg-transparent"
                            value={config.quietStartHour}
                            onChange={event => patch({ quietStartHour: Number(event.target.value) })}
                        />
                        <span>点至</span>
                        <input
                            type="number"
                            min={0}
                            max={23}
                            className="w-[48px] text-right border-none outline-none ts-13 text-[var(--c-text)] bg-transparent"
                            value={config.quietEndHour}
                            onChange={event => patch({ quietEndHour: Number(event.target.value) })}
                        />
                        <span>点</span>
                    </div>
                </div>

                {characters.map(character => (
                    <div key={character.id} className="menu-item">
                        <div className="menu-label-group">
                            <span className="menu-label">{character.name}</span>
                            <span className="menu-desc">
                                {isCharacterEnabled(config, character.id)
                                    ? `安静 ${idleHoursFor(config, character.id)} 小时后自己醒`
                                    : "不自己醒"}
                            </span>
                        </div>
                        <div className="menu-right flex items-center gap-2">
                            <input
                                type="number"
                                min={0.25}
                                max={72}
                                step={0.5}
                                className="w-[56px] text-right border-none outline-none ts-13 text-[var(--c-text)] bg-transparent"
                                value={config.characters[character.id]?.idleHours ?? ""}
                                placeholder={String(config.idleHours)}
                                onChange={event => {
                                    const raw = event.target.value.trim();
                                    const value = raw === "" ? undefined : Number(raw);
                                    setConfig(setCharacterIdleHours(character.id, Number.isFinite(value as number) ? (value as number) : undefined));
                                }}
                            />
                            <Toggle
                                checked={isCharacterEnabled(config, character.id)}
                                onChange={enabled => setConfig(setCharacterEnabled(character.id, enabled))}
                            />
                        </div>
                    </div>
                ))}
            </div>
            <p className="menu-group-desc mx-2">
                每个角色可以单独填安静小时，留空用上面的默认值。
                <a href="/self-mind/dashboard" className="underline">看板：四股读数与醒来记录</a>
                {' · '}
                <a href="/self-mind" className="underline">设置与调试</a>
            </p>
        </>
    );
}
