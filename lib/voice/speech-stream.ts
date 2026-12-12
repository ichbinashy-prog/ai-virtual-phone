/**
 * 语音通话的流式播报文本。
 *
 * 目标：LLM 还在往外吐字时，就把它"已经确定"的、能念的正文按句切出来，
 * 交给 TTS 立刻合成，不再等整段回复落库。
 *
 * 关键约束（来自 FEATURE-BACKLOG 的实时语音方案）：
 * - 只念已经闭合的结构。`[状态栏]`、`[内心]`、未闭合的 `[照片:...]`、未闭合的
 *   富媒体/工具标签都不能提前泄漏成台词。
 * - 中文只念原文，不念 EN 译文；英文原文反过来。
 * - 已吐出的前缀不再回改；只在末尾追加。
 */

import { parseAIResponse } from "@/lib/rich-message-parser";
import { splitBilingualText } from "@/lib/bilingual-text";
import type { StateValue } from "@/lib/chat-storage";

const HIDDEN_BLOCK_TAGS = ["状态栏", "内心"] as const;
/** 线上思维链可能直接混在正文增量里，绝不能让 TTS 念出来。 */
const THINKING_TAGS = ["thinking", "thought", "think", "reasoning", "思考", "思维链"] as const;

const STRONG_END = new Set(["。", "！", "？", "!", "?", "；", ";"]);
/** 软边界：模型很少按句号断句时，逗号也要能提前开口，否则要等整段说完。 */
const SOFT_END = new Set(["，", ",", "、"]);
const ELLIPSIS = "…";
const CLOSERS = new Set(['"', "”", "’", "」", "』", "】", "）", ")", "]", "》"]);
const HTML_LIKE = /<\/?(?:style|script|div|span|p|br|table|thead|tbody|tr|td|th|ul|ol|li|h[1-6]|img|a|section|article|svg|path|body|html)\b/i;

/** 双语气泡的原文部分；与 voice-call-screen 中原实现保持一致。 */
export function stripBilingualForSpeech(text: string): string {
    return text
        .split("\n")
        .map(line => splitBilingualText(line)?.original || line)
        .join("\n");
}

/**
 * 把流式累积文本里"还没收尾"的结构截掉，避免半截标签被当成正文念出来。
 * 只截尾巴，不碰前面（已播前缀必须稳定）。
 */
export function cutAtUnclosedStructures(raw: string): string {
    let cut = raw.length;

    // 未闭合的代码块：整段都不念
    const fenceCount = (raw.match(/```/g) ?? []).length;
    if (fenceCount % 2 === 1) {
        cut = Math.min(cut, raw.lastIndexOf("```"));
    }

    // 未闭合的 <style> 或其它 HTML 保护段
    const lower = raw.toLowerCase();
    const styleOpen = lower.lastIndexOf("<style");
    const styleClose = lower.lastIndexOf("</style");
    if (styleOpen > styleClose) cut = Math.min(cut, styleOpen);

    // 未闭合的思维链标签：里面的推理过程不能念
    for (const tag of THINKING_TAGS) {
        const openIdx = lower.lastIndexOf(`<${tag}`);
        if (openIdx < 0 || openIdx < cut) continue;
        const closeIdx = lower.lastIndexOf(`</${tag}`);
        if (openIdx > closeIdx) cut = Math.min(cut, openIdx);
    }

    // [状态栏] / [内心] 开了没关：隐藏块内容不能念
    for (const tag of HIDDEN_BLOCK_TAGS) {
        const open = raw.lastIndexOf(`[${tag}]`);
        const close = raw.lastIndexOf(`[/${tag}]`);
        if (open > close) cut = Math.min(cut, open);
    }

    // 最后一个 '[' 没有对应 ']'：多半是富媒体/工具标签吐到一半
    const lastOpenBracket = raw.lastIndexOf("[");
    if (lastOpenBracket >= 0 && raw.indexOf("]", lastOpenBracket) < 0) {
        cut = Math.min(cut, lastOpenBracket);
    }

    return cut >= 0 ? raw.slice(0, cut) : raw;
}

function cleanSpeakablePart(text: string): string {
    if (!text.trim() || HTML_LIKE.test(text)) return "";
    return text
        .replace(/```[\s\S]*?```/g, " ")
        .replace(/`[^`\n]*`/g, " ")
        .replace(/<[^>\n]{1,80}>/g, " ")
        .replace(/[ \t]+/g, " ")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/**
 * 从流式原文中提取"可以念"的正文。可反复调用：未闭合的结构会被暂时扣住，
 * 闭合后补进来；已闭合的隐藏块（状态栏/内心）不会出现。
 */
export function extractSpeechText(raw: string, previousState: StateValue[]): string {
    if (!raw.trim()) return "";
    let safe = cutAtUnclosedStructures(raw);
    if (!safe.trim()) return "";
    for (const tag of THINKING_TAGS) {
        safe = safe.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>[\\s\\S]*?</${tag}>`, "gi"), " ");
    }

    const { parts } = parseAIResponse(safe, previousState);
    return parts
        .filter(part => !part.mediaType)
        .map(part => cleanSpeakablePart(stripBilingualForSpeech(part.content)))
        .filter(Boolean)
        .join("\n")
        .trim();
}

type SentenceSlice = { sentences: string[]; consumed: number };

function isAsciiPeriodBoundary(text: string, i: number): boolean {
    if (text[i] !== ".") return false;
    const next = text[i + 1];
    // 3.14 / v2.0 这种不切；句尾或跟空白才切
    if (next && !/\s/.test(next)) return false;
    const prev = text[i - 1];
    if (prev && /\d/.test(prev)) return false;
    return true;
}

function isEllipsisBoundary(text: string, i: number): boolean {
    if (text[i] !== ELLIPSIS) return false;
    const next = text[i + 1];
    if (next === ELLIPSIS) return true;
    // 单个省略号后面还有字时，多半只是停顿，别切成两个 TTS 片段
    if (!next) return false;
    return /\s/.test(next) || STRONG_END.has(next) || CLOSERS.has(next);
}

function isBoundaryAt(text: string, i: number): boolean {
    const ch = text[i];
    return STRONG_END.has(ch) || ch === "\n" || isAsciiPeriodBoundary(text, i) || isEllipsisBoundary(text, i);
}

/**
 * 从 text 里切出完整句子，返回已消费的长度。
 * flush=true 时把最后一段没有标点的尾巴也吐出来（生成结束）。
 */
function splitCompletedSentences(text: string, flush: boolean): SentenceSlice {
    const sentences: string[] = [];
    let segmentStart = 0;
    let i = 0;
    let lastSoft = -1;
    let lastSpace = -1;

    // 一个中文分句到 12 个字左右就够 TTS 开口；再长就等太久。
    const MIN_SOFT_CHUNK = 12;
    // 没有逗号/句号的长段落，最多攒到 48 个字强制切一刀，避免整段憋到最后。
    const MAX_CHUNK_CHARS = 48;

    const push = (end: number) => {
        const sentence = text.slice(segmentStart, end).trim();
        if (sentence) sentences.push(sentence);
        segmentStart = end;
        lastSoft = -1;
        lastSpace = -1;
    };

    while (i < text.length) {
        if (isBoundaryAt(text, i)) {
            let end = i + 1;
            if (text[i] === "\n") {
                while (end < text.length && text[end] === "\n") end++;
            } else {
                // 收尾的引号/括号和连续标点算同一句
                while (
                    end < text.length
                    && (STRONG_END.has(text[end]) || CLOSERS.has(text[end]) || text[end] === ELLIPSIS || text[end] === ".")
                ) {
                    end++;
                }
            }
            push(end);
            i = end;
            continue;
        }

        if (SOFT_END.has(text[i])) {
            if (i + 1 - segmentStart >= MIN_SOFT_CHUNK) {
                push(i + 1);
                i += 1;
                continue;
            }
            lastSoft = i;
        } else if (text[i] === " ") {
            lastSpace = i;
        }

        if (i + 1 - segmentStart >= MAX_CHUNK_CHARS) {
            const cut = lastSoft >= 0 ? lastSoft + 1 : lastSpace >= 0 ? lastSpace + 1 : i + 1;
            push(cut);
            i = cut;
            continue;
        }

        i++;
    }

    if (flush) {
        const tail = text.slice(segmentStart).trim();
        if (tail) sentences.push(tail);
        return { sentences, consumed: text.length };
    }

    return { sentences, consumed: segmentStart };
}

/**
 * 维护"已经念到哪"的状态机。update 传当前累积的可念正文，返回新增的完整句子。
 */
export class StreamingSpeechBuffer {
    private full = "";
    private spoken = 0;

    update(next: string, flush = false): string[] {
        if (!next.startsWith(this.full)) {
            // 正常情况不会发生；真遇到解析回改时，退到公共前缀，宁可重念一句也不吞新内容。
            let common = 0;
            const max = Math.min(this.full.length, next.length);
            while (common < max && this.full[common] === next[common]) common++;
            this.spoken = Math.min(this.spoken, common);
        }

        this.full = next;
        if (this.spoken > this.full.length) this.spoken = 0;

        const { sentences, consumed } = splitCompletedSentences(this.full.slice(this.spoken), flush);
        this.spoken += consumed;
        return sentences;
    }

    flush(next: string): string[] {
        return this.update(next, true);
    }
}
