import { defineConfig } from 'tsup'

export default defineConfig({
  entry: ['src/index.ts', 'src/metadata.ts', 'src/io-worker.ts'],
  format: ['cjs', 'esm'],
  dts: true,
  splitting: false,
  sourcemap: true,
  clean: true,
})
