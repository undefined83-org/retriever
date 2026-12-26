import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { MODEL, MODEL_REVISION } from '../src/lib/server/config';
import { RERANK_FILES, RERANK_MODEL, RERANK_MODEL_REVISION } from '../src/lib/server/reranker';
// Only the q8 ONNX weights and tokenizer assets are needed at runtime: the embedder and the
// late-interaction reranker (retriever#10).
const models = [
  {
    repo: MODEL,
    revision: MODEL_REVISION,
    files: [
      'config.json',
      'tokenizer.json',
      'tokenizer_config.json',
      'special_tokens_map.json',
      'onnx/model_quantized.onnx',
    ],
  },
  { repo: RERANK_MODEL, revision: RERANK_MODEL_REVISION, files: RERANK_FILES },
];
for (const { repo, revision, files } of models)
  for (const file of files) {
    const response = await fetch(`https://huggingface.co/${repo}/resolve/${revision}/${file}`);
    if (!response.ok) throw new Error(`Model asset ${repo}/${file}: HTTP ${response.status}`);
    const destination = path.resolve(process.env.MODELS_DIR ?? '.models', repo, file);
    await mkdir(path.dirname(destination), { recursive: true });
    await writeFile(destination, Buffer.from(await response.arrayBuffer()));
    console.log(`Downloaded ${repo}/${file}`);
  }
const { warmEmbedder } = await import('../src/lib/server/embedder');
await warmEmbedder();
console.log('Embedding model loaded');
const { warmReranker } = await import('../src/lib/server/reranker');
await warmReranker();
console.log('Reranker loaded');
