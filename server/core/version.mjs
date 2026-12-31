import { createRequire } from "node:module";

export const PROJECTSHOW_VERSION = createRequire(import.meta.url)("../../package.json").version;
