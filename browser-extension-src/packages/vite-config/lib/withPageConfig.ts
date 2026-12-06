import type { UserConfig } from 'vite';
import { defineConfig } from 'vite';
import { watchRebuildPlugin } from '@extension/hmr';
import react from '@vitejs/plugin-react-swc';
import deepmerge from 'deepmerge';
import { IS_DEV, IS_DEV_WATCH, IS_PROD } from '@extension/env';
import { bundledModulesPlugin, bundledModulesTargetForOutDir } from './bundledModulesPlugin.js';

export const watchOption = IS_DEV_WATCH
  ? {
      exclude: [/\/pages\/content-ui\/dist\/.*\.(css)$/],
      chokidar: {
        awaitWriteFinish: true,
        ignored: [/\/packages\/.*\.(ts|tsx|map)$/, /\/pages\/content-ui\/dist\/.*/],
      },
    }
  : undefined;

export const withPageConfig = (config: UserConfig) => {
  const bundledTarget = bundledModulesTargetForOutDir(config.build?.outDir);
  return defineConfig(
    deepmerge(
      {
        define: {
          // Only NODE_ENV: defining the whole env object inlined every .env value (API secrets
          // included) into every page bundle, the content script that runs on AI sites among them.
          'process.env': JSON.stringify({ NODE_ENV: IS_DEV ? 'development' : 'production' }),
        },
        base: '',
        plugins: [react(), IS_DEV_WATCH && watchRebuildPlugin({ refresh: true }), bundledTarget && bundledModulesPlugin({ target: bundledTarget })],
        build: {
          sourcemap: IS_DEV,
          minify: IS_PROD,
          reportCompressedSize: IS_PROD,
          emptyOutDir: IS_PROD,
          watch: watchOption,
          rollupOptions: {
            external: ['chrome'],
          },
        },
      },
      config,
    ),
  );
};
