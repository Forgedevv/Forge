import { forgeNextConfig, siteBuildTarget } from './src/forge/next-config';

// The whole configuration lives in the locked zone (src/forge/next-config.ts): the Vercel build by
// default, the static export for Cloudflare when FORGE_SITE_TARGET=cloudflare.
export default forgeNextConfig(siteBuildTarget(process.env), {
  isDev: process.env.NODE_ENV !== 'production',
});
