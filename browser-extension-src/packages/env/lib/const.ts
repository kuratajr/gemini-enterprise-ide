export const IS_DEV = process.env['CLI_CEB_DEV'] === 'true';
export const IS_PROD = !IS_DEV;
export const IS_FIREFOX = process.env['CLI_CEB_FIREFOX'] === 'true';
export const IS_CI = process.env['CEB_CI'] === 'true';
/**
 * `pnpm dev` first runs a one-shot dev-mode build to produce manifests/artifacts, then hands over
 * to `turbo watch dev`. `CEB_DEV_SEED=true` marks that seed build so it must not enable watch
 * mode or the HMR client (a watching first build never exits and blocks the dev chain).
 */
export const IS_DEV_SEED = IS_DEV && process.env['CEB_DEV_SEED'] === 'true';
export const IS_DEV_WATCH = IS_DEV && !IS_DEV_SEED;
