import * as esbuild from 'esbuild';

export async function buildCommons(
  entry = 'commons/worker.ts',
  outfile = 'dist/commons/worker.js',
) {
  const root = new URL('../', import.meta.url).pathname;
  const result = await esbuild.build({
    absWorkingDir: root,
    entryPoints: [entry],
    outfile,
    bundle: true,
    format: 'esm',
    platform: 'browser',
    conditions: ['workerd', 'browser'],
    target: 'es2022',
    metafile: true,
    plugins: [{
      name: 'engine-alias',
      setup(build) {
        build.onResolve(
          { filter: /^#(?:engine|root)\// },
          function engineAlias(args) {
            return {
              path: args.path.startsWith('#engine/')
                ? root + 'api/engine/' + args.path.slice(8)
                : root + args.path.slice(6),
            };
          },
        );
      },
    }],
  });
  const inputs = Object.keys(result.metafile!.inputs);
  if (
    inputs.some((path) =>
      /(?:^node:|\/config\.ts$|\/store\/|\/db\/|request-evidence\.ts$)/.test(
        path,
      )
    ) ||
    (entry === 'commons/worker.ts' &&
      inputs.some((path) => path.startsWith('tests/')))
  ) throw new Error('nonportable or lab input in deployed graph');
  const output = await Deno.readTextFile(
    new URL('../' + outfile, import.meta.url),
  );
  // UpstreamError has a harmless Symbol.for("Deno.customInspect") string.
  // Reject runtime global accesses, not that portable inspection symbol.
  if (/(?<!["'])\bDeno\.|\brequire\(|\bnode:|\.dlopen\(/.test(output)) {
    throw new Error('host-runtime dependency in browser bundle');
  }
  console.log(`browser ESM: ${inputs.length} portable inputs -> ${outfile}`);
  return { inputs, outfile };
}
if (import.meta.main) {
  try {
    await buildCommons();
  } finally {
    esbuild.stop();
  }
}
