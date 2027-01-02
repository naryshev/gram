import { EMBED_APP_ORIGIN } from "./parser.js";
import { createMount } from "./loader.js";

export { GramEmbedError, resetEmbedMountForTests, isAllowedGramOrigin } from "./loader.js";
export type { DevMountOptions } from "./loader.js";
export const mount = createMount({ origin: EMBED_APP_ORIGIN, allowOverride: true });
