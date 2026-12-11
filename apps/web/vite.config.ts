import { workbenchViteConfig } from "../../packages/workbench/vite";
import { mergeConfig } from "vite";

export default mergeConfig(workbenchViteConfig(new URL("./", import.meta.url)), {
    define: { "import.meta.env.VITE_CHONGWU_LOCAL": JSON.stringify("1") },
    build: { license: { fileName: "第三方许可.md" } },
});
