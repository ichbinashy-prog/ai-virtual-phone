"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { Check, ChevronLeft, RotateCcw, SlidersHorizontal } from "lucide-react";
import {
    loadUraStyle,
    runUraModel,
    saveUraStyle,
    URA_GAMES,
    type UraBridgeRequest,
    type UraGameId,
} from "@/lib/ura-games/engine";

const STYLE_PRESETS: Array<{ label: string; text: string }> = [
    { label: "简洁克制", text: "短句为主，少用形容词，语气平静，情绪藏在动作和细节里，不堆砌修辞。" },
    { label: "细腻描写", text: "多写环境、动作与感官细节，节奏放缓，情绪藏在细节里，少用直白抒情。" },
    { label: "冷硬短句", text: "句子短促有力，冷峻硬朗，少抒情，多动作和事实。" },
    { label: "轻小说感", text: "轻快直白，带一点吐槽和画面感，对话多，语气更活泼。" },
];

type BridgeHost = {
    __URA_BRIDGE__?: { callAI: (request: UraBridgeRequest) => Promise<string> };
};

export function UraGameApp({ gameId, onClose }: { gameId: UraGameId; onClose: () => void }) {
    const game = URA_GAMES[gameId];
    const [styleOpen, setStyleOpen] = useState(false);
    const [style, setStyle] = useState("");
    const [saved, setSaved] = useState("");
    const gameIdRef = useRef<UraGameId>(gameId);

    useEffect(() => {
        gameIdRef.current = gameId;
    }, [gameId]);

    useEffect(() => {
        const initial = loadUraStyle(gameId);
        setStyle(initial);
        setSaved(initial);
        setStyleOpen(false);
    }, [gameId]);

    useEffect(() => {
        const host = window as unknown as BridgeHost;
        host.__URA_BRIDGE__ = {
            callAI: (request) => runUraModel(gameIdRef.current, request),
        };
        return () => {
            delete host.__URA_BRIDGE__;
        };
    }, []);

    const applyStyle = useCallback(() => {
        saveUraStyle(gameId, style);
        const next = loadUraStyle(gameId);
        setStyle(next);
        setSaved(next);
        setStyleOpen(false);
    }, [gameId, style]);

    const clearStyle = useCallback(() => {
        saveUraStyle(gameId, "");
        setStyle("");
        setSaved("");
    }, [gameId]);

    return (
        <div className="ura-game-app">
            <div className="ura-header">
                <button type="button" className="ura-icon-btn" onClick={onClose} aria-label="关闭">
                    <ChevronLeft size={20} />
                </button>
                <div className="ura-header-title">{game.title}</div>
                <button
                    type="button"
                    className="ura-style-btn"
                    onClick={() => setStyleOpen(true)}
                    aria-label="文风设置"
                >
                    <SlidersHorizontal size={15} />
                    <span>文风</span>
                </button>
            </div>

            <iframe
                key={gameId}
                className="ura-frame"
                src={game.path}
                title={game.title}
                allow="clipboard-write"
            />

            {styleOpen ? (
                <div className="ura-style-layer" role="dialog" aria-label="文风设置">
                    <button
                        type="button"
                        className="ura-style-mask"
                        aria-label="关闭文风设置"
                        onClick={() => {
                            setStyle(saved);
                            setStyleOpen(false);
                        }}
                    />
                    <div className="ura-style-sheet">
                        <div className="ura-style-head">
                            <div>
                                <div className="ura-style-title">文风</div>
                                <div className="ura-style-sub">只影响这个玩法的叙述风格，不改规则、数值和输出格式</div>
                            </div>
                            <button
                                type="button"
                                className="ura-style-close"
                                onClick={() => {
                                    setStyle(saved);
                                    setStyleOpen(false);
                                }}
                                aria-label="关闭"
                            >
                                ×
                            </button>
                        </div>

                        <div className="ura-style-presets">
                            {STYLE_PRESETS.map((item) => (
                                <button
                                    key={item.label}
                                    type="button"
                                    className="ura-style-chip"
                                    onClick={() => setStyle(item.text)}
                                >
                                    {item.label}
                                </button>
                            ))}
                        </div>

                        <textarea
                            className="ura-style-textarea"
                            value={style}
                            onChange={(event) => setStyle(event.target.value)}
                            placeholder="比如：多用口语短句，少用形容词，语气冷静，别写大段环境描写。留空就用原版文风。"
                            rows={5}
                        />

                        <div className="ura-style-actions">
                            <button type="button" className="ura-style-ghost" onClick={clearStyle}>
                                <RotateCcw size={14} />
                                清空
                            </button>
                            <button type="button" className="ura-style-save" onClick={applyStyle}>
                                <Check size={15} />
                                保存
                            </button>
                        </div>
                        <div className="ura-style-hint">保存后，下一轮 AI 回复开始生效</div>
                    </div>
                </div>
            ) : null}
        </div>
    );
}
