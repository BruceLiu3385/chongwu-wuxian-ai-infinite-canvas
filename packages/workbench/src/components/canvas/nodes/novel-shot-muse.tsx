import { useState } from "react";
import { saveAs } from "file-saver";
import { Button } from "@infinite-canvas/plugin-sdk/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@infinite-canvas/plugin-sdk/ui/dialog";
import type { CanvasNovelShot } from "@infinite-canvas/shared/canvas/schema/canvas";
import { imageExtension } from "@workbench/lib/canvas/canvas-generation-helpers";
import { readImageBlob } from "@workbench/services/image-storage";
import { useConfigStore } from "@workbench/stores/use-config-store";

type MuseShotInput = {
    shot: Pick<CanvasNovelShot, "title" | "videoPrompt" | "seconds">;
    frame: { storageKey?: string; url?: string };
    signal?: AbortSignal;
    onImport: () => void;
};

type NovelShotMuseDialogProps = MuseShotInput & {
    message: string;
    open: boolean;
    onOpenChange: (open: boolean) => void;
};

function MuseShotActions({ shot, frame, signal, onImport }: MuseShotInput) {
    const [downloading, setDownloading] = useState(false);
    const [feedback, setFeedback] = useState<{ text: string; error?: boolean }>();
    const prompt = [
        `请用 Muse 内置的视频生成功能，将我上传的图片作为首帧，只生成一条 ${shot.seconds} 秒的 MP4 视频。`,
        shot.videoPrompt.trim(),
        "请将这段视频作为附件发在当前对话。",
    ].join("\n\n");

    async function downloadFrame() {
        setDownloading(true);
        setFeedback(undefined);
        try {
            const blob = await readImageBlob(frame.storageKey, frame.url, { signal });
            const title = shot.title.trim().replace(/[\\/:*?"<>|]/g, "_");
            saveAs(blob, `首帧${title ? `-${title}` : ""}.${imageExtension(blob.type)}`);
            setFeedback({ text: "已发起首帧下载。" });
        } catch {
            if (!signal?.aborted) setFeedback({ text: "首帧下载失败，请返回镜头检查首帧是否可打开。", error: true });
        } finally {
            setDownloading(false);
        }
    }

    async function copyPrompt() {
        try {
            await navigator.clipboard.writeText(prompt);
            setFeedback({ text: "已复制 Muse 提示词。" });
        } catch {
            setFeedback({ text: "剪贴板不可用，可从下方手动复制提示词。", error: true });
        }
    }

    return <>
        <div className="space-y-3 text-sm">
            <p>下载首帧并复制提示词，在 Muse 新对话里上传首帧、粘贴提示词并发送。</p>
            <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" disabled={downloading} onClick={() => void downloadFrame()}>
                    {downloading ? "正在读取首帧…" : "下载首帧"}
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => void copyPrompt()}>复制 Muse 提示词</Button>
                <Button asChild size="sm"><a href="https://muse.ai/" target="_blank" rel="noopener noreferrer">打开 Muse 官网</a></Button>
            </div>
            <textarea aria-label="Muse 提示词" readOnly rows={5} value={prompt}
                className="w-full resize-y rounded-md border bg-background px-2.5 py-2 text-sm" />
            {feedback && <p role={feedback.error ? "alert" : "status"}
                className={feedback.error ? "text-destructive" : "text-muted-foreground"}>{feedback.text}</p>}
        </div>
        <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
            <p className="text-xs text-muted-foreground">下载成片后导入，画布会连回本镜头和首帧。</p>
            <Button type="button" size="sm" variant="outline" onClick={onImport}>导入成片</Button>
        </div>
    </>;
}

export function NovelShotMuseDialog({ open, onOpenChange, message, ...input }: NovelShotMuseDialogProps) {
    return <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="max-h-[calc(100dvh-2rem)] overflow-y-auto" data-canvas-shortcuts-ignore>
            <DialogHeader>
                <DialogTitle>Muse 视频生成</DialogTitle>
                <DialogDescription>{message}</DialogDescription>
            </DialogHeader>
            <Button type="button" className="justify-self-start" onClick={() => {
                onOpenChange(false);
                useConfigStore.getState().openConfigDialog();
            }}>设置 Muse 账号</Button>
            <MuseShotActions {...input} />
        </DialogContent>
    </Dialog>;
}
