export async function request(path: string, init?: RequestInit) {
    const r = await fetch(path, init);
    if (!r.ok) {
        const detail = await r.json().catch(() => undefined);
        throw new Error(detail?.error?.message || detail?.message || (typeof detail?.error === "string" && detail.error) || `请求失败（HTTP ${r.status}）`);
    }
    return r;
}
export const jsonPost = (data: unknown): RequestInit => ({
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(data),
});
export function download(blob: Blob, name: string) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = name; a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
}
