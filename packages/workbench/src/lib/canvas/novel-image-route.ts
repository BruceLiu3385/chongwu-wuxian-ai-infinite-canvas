import type { CanvasNodeMetadata } from "@infinite-canvas/shared/canvas/schema/canvas";
import { findGroupModel, getModelConfigIssue, isNativeCodexImageSelection, isNativeMuseImageSelection, modelOptionName, type AiConfig } from "@workbench/stores/use-config-store";
import { nativeCodexImageOption } from "@workbench/services/api/codex-image";
import { nativeMuseImageOption } from "@workbench/services/api/muse-image";

type ImageSettings = Pick<CanvasNodeMetadata, "novelImageProvider" | "novelImageModel" | "model">;
type NovelShotImageRoute = { model: string; provider: "codex" | "channel"; issue?: string };

function chooseModel(settings?: ImageSettings, legacy = false) {
    if (settings?.novelImageProvider === "codex") return { model: nativeCodexImageOption, legacyCodex: true };
    const model = settings?.novelImageModel || (legacy ? settings?.model : undefined);
    return model ? { model, legacyCodex: false } : undefined;
}

export function getNovelShotImageRoute(config: AiConfig, shot?: ImageSettings, board?: ImageSettings, legacy?: ImageSettings,
    hasReferences = false): NovelShotImageRoute {
    const { model, legacyCodex } = chooseModel(shot) ?? chooseModel(board) ?? chooseModel(legacy, true) ?? { model: config.imageModel, legacyCodex: false };
    const resolved = findGroupModel(config, model);
    if (legacyCodex || isNativeCodexImageSelection(config, model)) {
        const issue = import.meta.env.VITE_CHONGWU_LOCAL !== "1" ? "本机 Codex 生图仅在崇伍本地版可用。请为这个镜头选择其他已配置的图片模型。"
            : hasReferences ? "本机 Codex 生图只支持文生图，无法传入人物参考图。请选择支持参考图的图片模型，或从已有视频提取首帧。"
                : undefined;
        return { model, provider: "codex", issue };
    }
    if (isNativeMuseImageSelection(config, model)) return { model, provider: "channel" };
    const origin = resolved?.channel?.baseUrl;
    const endpoint = origin && URL.canParse(origin) ? new URL(origin) : undefined;
    const nativeMuse = endpoint?.origin === globalThis.location?.origin && /^\/cw\/(?:muse|bridge\/(?:old|new))\/v1\/?$/.test(endpoint?.pathname ?? "");
    if (nativeMuse || (!resolved?.model && /^muse-image(?:$|[-_ ])/i.test(modelOptionName(model)))) {
        const hint = isNativeMuseImageSelection(config, nativeMuseImageOption)
            ? "请在镜头的分镜图模型中选择「本机 Muse」下的 muse-image。"
            : "请在设置的本机授权中重新检测并同步 Muse 模型，再回到镜头选择可用的模型。";
        return { model, provider: "channel", issue: `这个镜头所选的 Muse 图片渠道不可用。${hint}` };
    }
    if (!model || (resolved?.model && resolved.model.capability !== "image")) {
        return { model, provider: "channel", issue: "请在镜头选择已配置的图片模型，或从已有视频提取首帧。" };
    }
    const issue = getModelConfigIssue(config, model);
    return { model, provider: "channel", issue: issue ? `分镜图模型未就绪。${issue.message}` : undefined };
}
