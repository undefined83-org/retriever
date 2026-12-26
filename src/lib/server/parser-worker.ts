import { parentPort, workerData, threadId } from 'node:worker_threads';
import { parseDocumentInWorker } from './parser-core';
import { errorBody } from './errors';
parentPort!.postMessage({ started: threadId });
try {
  parentPort!.postMessage({
    value: await parseDocumentInWorker(
      Buffer.from(workerData.bytes),
      workerData.mediaType,
      workerData.testBehavior,
    ),
  });
} catch (error) {
  parentPort!.postMessage({ error: errorBody(error) });
}
