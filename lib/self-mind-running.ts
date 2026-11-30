/**
 * 「谁正在醒」的进程内登记表。
 *
 * 单独一个小模块，不放 self-mind-wake.ts 里：那个文件会拖进 chat-engine 和整条
 * 提示词流水线，而 dashboard 只需要问一句「现在有没有在醒」，不该为这点信息
 * 载入七十多个模块。
 */
const runningWakes = new Set<string>();

export function isSelfMindRunning(characterId: string): boolean {
    return runningWakes.has(characterId);
}

export function markSelfMindRunning(characterId: string): boolean {
    if (runningWakes.has(characterId)) return false;
    runningWakes.add(characterId);
    return true;
}

export function unmarkSelfMindRunning(characterId: string): void {
    runningWakes.delete(characterId);
}
