// Document token vectors for late-interaction rerank, off the HTTP event loop (retriever#10): one
// long-lived thread per process; reranker.ts sends it chunk texts and gets packed vectors back.
import { parentPort } from 'node:worker_threads';
import { encodeDocumentsHere } from './reranker';
parentPort!.on('message', async ({ id, texts }: { id: number; texts: string[] }) => {
  try {
    parentPort!.postMessage({ id, vectors: await encodeDocumentsHere(texts) });
  } catch (error) {
    parentPort!.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
  }
});
