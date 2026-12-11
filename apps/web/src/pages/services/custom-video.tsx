import { useEffect, useState, type FormEvent } from "react";
import { jsonPost, request } from "./api";

type VideoSettings = {
    baseUrl: string;
    model: string;
    hasKey: boolean;
    source: "local" | "environment" | "none";
};

const settingsPath = "/cw/video/custom-config";

export function CustomVideoPage() {
    const [settings, setSettings] = useState<VideoSettings | null>(null);
    const [baseUrl, setBaseUrl] = useState("");
    const [model, setModel] = useState("");
    const [apiKey, setApiKey] = useState("");
    const [saving, setSaving] = useState(false);
    const [message, setMessage] = useState("");

    function apply(saved: VideoSettings) {
        setSettings(saved);
        setBaseUrl(saved.baseUrl);
        setModel(saved.model);
        setApiKey("");
    }

    useEffect(() => {
        const controller = new AbortController();
        void request(settingsPath, { signal: controller.signal })
            .then((response) => response.json() as Promise<VideoSettings>)
            .then((saved) => { if (!controller.signal.aborted) apply(saved); })
            .catch((error: Error) => { if (!controller.signal.aborted) setMessage(error.message); });
        return () => controller.abort();
    }, []);

    async function save(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!settings || saving) return;
        setSaving(true);
        setMessage("");
        try {
            const response = await request(settingsPath, { ...jsonPost({ baseUrl, model, apiKey: apiKey || undefined }), method: "PUT" });
            apply(await response.json() as VideoSettings);
            setMessage("已保存。新任务会立即使用此配置。");
        } catch (error) {
            setMessage(error instanceof Error ? error.message : "渠道设置保存失败。");
        } finally {
            setSaving(false);
        }
    }

    const needKey = settings?.source !== "local";
    return <>
        <h2>独立视频渠道</h2>
        <p className="cw-help">连接兼容视频生成接口的服务。请填写 API 基础地址和服务商提供的模型 ID。</p>
        {settings && <form onSubmit={(event) => void save(event)}>
            <label>API 基础地址
                <input type="url" required value={baseUrl} placeholder="https://api.example.com/v1" onChange={(event) => setBaseUrl(event.target.value)} />
            </label>
            <label>模型 ID
                <input required maxLength={120} value={model} placeholder="填写服务商的模型 ID" onChange={(event) => setModel(event.target.value)} />
            </label>
            <label>API 密钥
                <input type="password" autoComplete="new-password" required={needKey} value={apiKey}
                    placeholder={settings.hasKey ? "已配置密钥" : "输入渠道密钥"} onChange={(event) => setApiKey(event.target.value)} />
            </label>
            <p className="cw-help">{settings.source === "local"
                ? "地址相同可留空沿用密钥。更换地址时请填写新渠道的密钥。"
                : settings.source === "environment"
                    ? "当前配置来自部署变量。保存为本机设置时请填写渠道密钥。"
                    : "密钥保存在本机服务端。"}</p>
            <p className="cw-help">更换渠道后，使用原配置的未完成任务会暂停。恢复原渠道配置后可继续查询。</p>
            <button type="submit" className="cw-primary" disabled={saving}>{saving ? "保存中…" : "保存设置"}</button>
        </form>}
        <p role="status">{message || (!settings ? "正在读取渠道设置…" : "")}</p>
    </>;
}

export default CustomVideoPage;
