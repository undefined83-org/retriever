// Memory of one embedding model in a fresh Node process (retriever#10): load it with one ONNX
// thread (the pod's CPU limit), embed 20 queries and 32 synthetic 3,000-character chunks, and
// print resident memory and its peak. `--models none` measures Node and the library alone.
//
//   tsx scripts/eval-footprint.ts --models bge-small,bge-base [--cache DIR]
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { env, pipeline } from '@huggingface/transformers';
import { MODELS } from './eval-models';

const arg = (name: string, fallback: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : fallback;
};
const cacheDir = path.resolve(arg('cache', '.eval-cache'));
const one = arg('one', '');
const mib = (b: number) => Math.round(b / 2 ** 20);

if (one) {
  env.cacheDir = path.join(cacheDir, 'hf');
  env.allowRemoteModels = true;
  if (one !== 'none') {
    const m = MODELS.find((x) => x.id === one);
    if (!m) throw new Error(`Unknown model ${one}`);
    // The feature-extraction pipeline has no sentence_embedding pooling (eval-golden.ts loads
    // those models through AutoModel); measure them there instead of reporting a wrong figure.
    if (m.pooling === 'sentence_embedding')
      throw new Error(`${one}: sentence_embedding pooling is not measured here`);
    const e = await pipeline('feature-extraction', m.repo, {
      dtype: m.dtype ?? 'q8',
      device: 'cpu',
      session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
      revision: m.revision,
    } as never);
    const opts = { pooling: m.pooling, normalize: true, truncation: true } as never;
    for (let i = 0; i < 20; i++)
      await e(`${m.query}How do I rotate the token for service ${i}?`, opts);
    const chunk = 'Synthetic paragraph about an invented deployment step and its settings. '.repeat(
      42,
    );
    for (let i = 0; i < 32; i++) await e(m.doc + chunk + i, opts);
  }
  // maxRSS is in KiB on Linux and macOS.
  console.log(
    JSON.stringify({
      model: one,
      rssMiB: mib(process.memoryUsage().rss),
      peakMiB: Math.round(process.resourceUsage().maxRSS / 1024),
    }),
  );
} else {
  let failed = false;
  for (const id of arg('models', 'none,bge-small').split(',')) {
    try {
      const out = execFileSync(
        process.execPath,
        [...process.execArgv, process.argv[1], '--one', id, '--cache', cacheDir],
        {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      );
      process.stdout.write(out.trim().split('\n').at(-1) + '\n');
    } catch (e) {
      // One model failing does not stop the others; the run still exits non-zero.
      failed = true;
      const err = String((e as { stderr?: string }).stderr ?? e)
        .split('\n')
        .find((l) => /^\w*Error:/.test(l.trim()))
        ?.trim();
      process.stdout.write(JSON.stringify({ model: id, error: err }) + '\n');
    }
  }
  if (failed) process.exitCode = 1;
}
