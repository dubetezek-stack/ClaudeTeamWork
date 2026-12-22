/**
 * Version of the extension that is running. scripts/build.mjs takes it from
 * extension/package.json, so it is never written here by hand.
 */

declare const __APP_VERSION__: string | undefined;

/** "dev" when the bundle was built without the define */
export const APP_VERSION: string =
  typeof __APP_VERSION__ === "string" && __APP_VERSION__ ? __APP_VERSION__ : "dev";

export const APP_VERSION_LABEL = APP_VERSION === "dev" ? "dev" : `v${APP_VERSION}`;

export const APP_VERSION_TOOLTIP = "Claude Teamwork extension version";
