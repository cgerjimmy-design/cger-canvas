import { workbenchViteConfig } from "../../packages/workbench/vite";

const config = workbenchViteConfig(new URL("./", import.meta.url));
export default ({ mode }: { mode: string }) => mode === "personal" ? {
    ...config,
    build: { modulePreload: false, cssCodeSplit: false, assetsInlineLimit: Infinity },
} : config;
