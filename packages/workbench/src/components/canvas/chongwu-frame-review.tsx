import { useEffect, useRef, useState } from "react";
import { captureStudioFrames, readStudioMedia, studioMediaUrl, type StudioFrame } from "../../../../../chongwu/ui/video-api";

interface Props {
    videoId: string;
    signal: AbortSignal;
    onInsert: (files: File[]) => Promise<void>;
    onDescribe: (frames: StudioFrame[]) => Promise<void>;
}

export function ChongwuFrameReview({ videoId, signal, onInsert, onDescribe }: Props) {
    const [count, setCount] = useState(5);
    const [frames, setFrames] = useState<StudioFrame[]>([]);
    const [busy, setBusy] = useState("");
    const [message, setMessage] = useState("");
    const operation = useRef<AbortController | null>(null);

    useEffect(() => () => {
        operation.current?.abort();
    }, []);

    async function capture() {
        if (busy) return;
        const controller = new AbortController();
        operation.current = controller;
        const active = AbortSignal.any([signal, controller.signal]);
        setBusy("正在抽取画面…");
        setMessage("");
        try {
            const captured = await captureStudioFrames(videoId, count, active);
            active.throwIfAborted();
            setFrames(captured);
            setMessage(`已抽取 ${captured.length} 张关键画面。`);
        } catch (error) {
            if (!active.aborted) setMessage(error instanceof Error ? error.message : "无法读取源视频画面。");
        } finally {
            if (!active.aborted) setBusy("");
            if (operation.current === controller) operation.current = null;
        }
    }

    async function useFrames(action: "insert" | "describe") {
        if (!frames.length || busy) return;
        setMessage("");
        setBusy(action === "insert" ? "正在写入画布…" : "正在请求镜头描述…");
        try {
            if (action === "insert") {
                const files = await Promise.all(frames.map(async (frame, index) => {
                    const blob = await readStudioMedia(frame.media.id, signal);
                    return new File([blob], `关键画面-${index + 1}-${frame.time.toFixed(2)}秒.png`, { type: "image/png" });
                }));
                await onInsert(files);
                setMessage(`已添加 ${files.length} 张关键画面到画布。`);
            } else {
                await onDescribe(frames);
                setMessage("已添加镜头描述文本节点。");
            }
        } catch (error) {
            setMessage(error instanceof Error ? error.message : "这次操作未完成。");
        } finally {
            setBusy("");
        }
    }

    return (
        <details className="cw-studio-advanced cw-frame-review">
            <summary>关键画面与镜头描述</summary>
            <div className="cw-frame-actions">
                <label>
                    等距取样数量
                    <select value={count} onChange={(event) => setCount(Number(event.target.value))} disabled={Boolean(busy)}>
                        <option value={3}>3 张</option>
                        <option value={5}>5 张</option>
                        <option value={8}>8 张</option>
                    </select>
                </label>
                <div className="cw-studio-actions"><button type="button" disabled={Boolean(busy)} onClick={() => void capture()}>抽取关键画面</button></div>
            </div>
            {frames.length > 0 && (
                <>
                    <div className="cw-frame-grid">
                        {frames.map((frame, index) => (
                            <figure key={frame.media.id}>
                                <img src={studioMediaUrl(frame.media.id)} alt={`关键画面 ${index + 1}`} />
                                <figcaption>{frame.time.toFixed(2)} 秒</figcaption>
                            </figure>
                        ))}
                    </div>
                    <div className="cw-studio-actions">
                        <button type="button" disabled={Boolean(busy)} onClick={() => void useFrames("insert")}>画面添加到画布</button>
                        <button type="button" disabled={Boolean(busy)} onClick={() => void useFrames("describe")}>生成镜头描述</button>
                    </div>
                    <p>生成描述会将上方画面发送给当前配置的图文模型。</p>
                </>
            )}
            {(busy || message) && <p role="status">{busy || message}</p>}
        </details>
    );
}
