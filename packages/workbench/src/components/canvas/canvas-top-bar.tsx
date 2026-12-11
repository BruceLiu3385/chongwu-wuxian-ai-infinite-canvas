import type { ScopeBinding } from "@infinite-canvas/plugin-sdk/runtime";
import { Film } from "lucide-react";
import { UserStatusActions } from "@workbench/components/layout/user-status-actions";

export function CanvasTopBar({ canvasScope, onOpenVideoStudio }: { canvasScope: ScopeBinding; onOpenVideoStudio?: () => void }) {
    return <div className="pointer-events-none absolute left-0 right-0 top-0 z-50 flex h-16 items-center justify-between pl-1 pr-4">
        <div className="pointer-events-auto flex min-w-0 items-center gap-2">
            <UserStatusActions variant="canvas" region="canvas-leading" canvasScope={canvasScope} />
        </div>
        <div className="pointer-events-auto flex items-center gap-1.5">
            {onOpenVideoStudio && <button type="button" onClick={onOpenVideoStudio} className="inline-flex shrink-0 items-center gap-1.5 rounded px-2 py-1.5 text-sm hover:bg-black/5 dark:hover:bg-white/10">
                <Film aria-hidden className="size-4" />视频工坊
            </button>}
            <UserStatusActions variant="canvas" canvasScope={canvasScope} />
        </div>
    </div>;
}
