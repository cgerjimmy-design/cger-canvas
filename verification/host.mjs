import {readFileSync} from "node:fs";
// Match the Vite value in the isolated Node plugin tests.
globalThis.__APP_VERSION__=readFileSync(new URL("../VERSION",import.meta.url),"utf8").trim();
