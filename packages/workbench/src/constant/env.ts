export const APP_VERSION = (typeof __APP_VERSION__ === "string" && __APP_VERSION__) || "dev";

export const CGER_SITE = "https://cger.duckdns.org/";
export const GITHUB_REPO = "cgerjimmy-design/cger-canvas";
export const GITHUB_URL = "https://github.com/" + GITHUB_REPO;
export const DOCS_URL = import.meta.env?.VITE_DOC_URL || GITHUB_URL + "#readme";
