FROM node:22-bookworm-slim AS build
WORKDIR /app
COPY package*.json ./
COPY vendor ./vendor
# The image runs on CPU; skip onnxruntime-node's optional CUDA download from NuGet.
RUN ONNXRUNTIME_NODE_INSTALL=skip npm ci
COPY . .
ENV MODELS_DIR=/app/models
RUN npm run models && npm run build
RUN npm prune --omit=dev --ignore-scripts

# Distroless Debian 13 runtime: no shell, package manager, npm or the bookworm
# OS packages that carried unfixed scanner findings (apps-gitops#279).
FROM gcr.io/distroless/nodejs22-debian13:nonroot@sha256:df9874dc88ade797f8d64afe03815591fc71eb3d8d4a86bf2bda04275b21dab1 AS runtime
WORKDIR /app
ENV PATH=/nodejs/bin:/usr/local/bin:/usr/bin:/bin
ENV NODE_ENV=production MODELS_DIR=/app/models HOST=0.0.0.0 PORT=3000 BODY_SIZE_LIMIT=30M KEEP_ALIVE_TIMEOUT=120
ARG BUILD_SHA=unknown
ENV BUILD_SHA=$BUILD_SHA
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/build ./build
COPY --from=build /app/migrations ./migrations
COPY --from=build /app/models ./models
USER 1000:1000

# The build fails unless the baked models embed and rerank on this runtime's libraries.
FROM runtime AS smoke
RUN ["node", "--input-type=module", "-e", "import { env, pipeline, AutoTokenizer } from '@huggingface/transformers'; import { writeFileSync } from 'node:fs'; env.localModelPath = '/app/models'; env.cacheDir = '/tmp/smoke-cache'; env.allowRemoteModels = false; const model = await pipeline('feature-extraction', 'Xenova/bge-small-en-v1.5', { dtype: 'q8', device: 'cpu', revision: 'ea104dacec62c0de699686887e3f920caeb4f3e3' }); const out = await model('Retriever readiness', { pooling: 'cls', normalize: true }); if (out.data.length !== 384) throw new Error('embedding size ' + out.data.length); const tok = await AutoTokenizer.from_pretrained('answerdotai/answerai-colbert-small-v1'); const ids = [tok.convert_tokens_to_ids(['[CLS]'])[0], tok.convert_tokens_to_ids(['[unused1]'])[0], ...tok.encode('Retriever readiness check', { add_special_tokens: false }), tok.convert_tokens_to_ids(['[SEP]'])[0]].map(BigInt); const ort = await import('onnxruntime-node'); const s = await ort.InferenceSession.create('/app/models/answerdotai/answerai-colbert-small-v1/model_int8.onnx'); const d = [1, ids.length]; const o = await s.run({ input_ids: new ort.Tensor('int64', BigInt64Array.from(ids), d), attention_mask: new ort.Tensor('int64', new BigInt64Array(ids.length).fill(1n), d), token_type_ids: new ort.Tensor('int64', new BigInt64Array(ids.length), d) }); const t = o[s.outputNames[0]]; if (Number(t.dims[1]) !== ids.length || Number(t.dims[2]) !== 96 || !t.data.every(Number.isFinite)) throw new Error('rerank output ' + t.dims); writeFileSync('/tmp/smoke-ok', 'ok');"]

FROM runtime
LABEL io.modelcontextprotocol.server.name="io.github.undefined83-org/retriever"
COPY --from=smoke /tmp/smoke-ok /tmp/smoke-ok
EXPOSE 3000
ENTRYPOINT ["/nodejs/bin/node"]
CMD ["build/scripts/start.js"]
