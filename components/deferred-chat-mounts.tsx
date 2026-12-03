"use client";

// components/deferred-chat-mounts.tsx
// 根布局里那两个「聊天才用得上」的全局组件：插件运行时引导、思维链可见性控制。
// 它们牵着整条聊天数据层（chat-storage / 富文本解析 / 工具协议，打包后约 950KB），
// 挂在根布局意味着 /self-mind 这类独立页也要为它付首屏。这里改成：
//   1) 用动态 import，代码切成独立 chunk，不进这些页面的首屏；
//   2) /self-mind* 页面干脆不挂（那里没有聊天界面，也不需要插件 hook）。

import { useEffect, useState } from "react";
import dynamic from "next/dynamic";

const ChatPluginBootstrap = dynamic(
    () => import("@/components/chat-plugin-bootstrap").then(module => module.ChatPluginBootstrap),
    { ssr: false },
);

const ChatReasoningVisibilityController = dynamic(
    () => import("@/components/chat-reasoning-visibility-controller").then(module => module.ChatReasoningVisibilityController),
    { ssr: false },
);

export function DeferredChatMounts() {
    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        const path = window.location.pathname;
        if (path.startsWith("/self-mind")) return;
        setMounted(true);
    }, []);

    if (!mounted) return null;

    return (
        <>
            <ChatPluginBootstrap />
            <ChatReasoningVisibilityController />
        </>
    );
}
