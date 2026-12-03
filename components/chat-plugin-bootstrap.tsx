"use client";

// components/chat-plugin-bootstrap.tsx
// 聊天插件运行时启动引导：应用挂载后加载全部启用插件。
// 放在根布局，保证插件的 hook 在用户进入聊天前就已注册。

import { useEffect } from "react";

export function ChatPluginBootstrap() {
    useEffect(() => {
        // 动态加载：插件运行时牵着整条聊天引擎，别让 /self-mind 这类页面为它付首屏。
        void import("@/lib/chat-plugin-runtime")
            .then(({ getChatPluginRuntime }) => getChatPluginRuntime().ensureStarted())
            .catch(error => console.warn("[ChatPlugin] 启动失败", error));
    }, []);
    return null;
}
