// Bundles and runs the unit tests of src/attention.
const esbuild = require('esbuild');
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const sourceDir = path.join(__dirname, 'src', 'attention', 'test');
const outputDir = path.join(__dirname, 'dist', 'attention-tests');
const entryPoints = fs.readdirSync(sourceDir).filter(name => name.endsWith('.test.ts')).map(name => path.join(sourceDir, name));

esbuild.buildSync({ entryPoints, outdir: outputDir, bundle: true, platform: 'node', format: 'cjs', target: 'node22', sourcemap: true });
const outputs = entryPoints.map(file => path.join(outputDir, path.basename(file).replace(/\.ts$/, '.js')));
const result = spawnSync(process.execPath, ['--enable-source-maps', '--test', ...outputs], { stdio: 'inherit' });
process.exit(result.status ?? 1);
