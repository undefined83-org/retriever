import { MODEL_REVISION } from '../src/lib/server/config';
// Candidate embedding models and rerankers for the offline studies (retriever#10).
export type Pooling = 'cls' | 'mean' | 'last_token' | 'sentence_embedding';
export type ModelSpec = {
  id: string;
  repo: string;
  pooling: Pooling;
  query: string;
  doc: string;
  dtype?: 'q8' | 'fp32' | 'q4' | 'fp16';
  params: string;
  /** Pinned Hugging Face revision; production's for bge-small (src/lib/server/config.ts). */
  revision?: string;
};
const BGE = 'Represent this sentence for searching relevant passages: ';
export const MODELS: ModelSpec[] = [
  {
    id: 'bge-small',
    repo: 'Xenova/bge-small-en-v1.5',
    revision: MODEL_REVISION,
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '33M',
  },
  {
    id: 'bge-base',
    repo: 'Xenova/bge-base-en-v1.5',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '109M',
  },
  {
    id: 'bge-base-fp32',
    repo: 'Xenova/bge-base-en-v1.5',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '109M',
    dtype: 'fp32',
  },
  {
    id: 'bge-small-fp32',
    repo: 'Xenova/bge-small-en-v1.5',
    revision: MODEL_REVISION,
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '33M',
    dtype: 'fp32',
  },
  {
    id: 'bge-large',
    repo: 'Xenova/bge-large-en-v1.5',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '335M',
  },
  {
    id: 'e5-small-v2',
    repo: 'Xenova/e5-small-v2',
    pooling: 'mean',
    query: 'query: ',
    doc: 'passage: ',
    params: '33M',
  },
  { id: 'gte-small', repo: 'Xenova/gte-small', pooling: 'mean', query: '', doc: '', params: '33M' },
  {
    id: 'arctic-xs',
    repo: 'Snowflake/snowflake-arctic-embed-xs',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '22M',
  },
  {
    id: 'arctic-s',
    repo: 'Snowflake/snowflake-arctic-embed-s',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '33M',
  },
  {
    id: 'arctic-m-v1.5',
    repo: 'Snowflake/snowflake-arctic-embed-m-v1.5',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '109M',
  },
  {
    id: 'arctic-m-v2',
    repo: 'Snowflake/snowflake-arctic-embed-m-v2.0',
    pooling: 'cls',
    query: 'query: ',
    doc: '',
    params: '305M',
  },
  {
    id: 'mxbai-xsmall',
    repo: 'mixedbread-ai/mxbai-embed-xsmall-v1',
    pooling: 'mean',
    query: BGE,
    doc: '',
    params: '24M',
  },
  {
    id: 'mxbai-large',
    repo: 'mixedbread-ai/mxbai-embed-large-v1',
    pooling: 'cls',
    query: BGE,
    doc: '',
    params: '335M',
  },
  {
    id: 'nomic-v1.5',
    repo: 'nomic-ai/nomic-embed-text-v1.5',
    pooling: 'mean',
    query: 'search_query: ',
    doc: 'search_document: ',
    params: '137M',
  },
  {
    id: 'minilm-l6',
    repo: 'Xenova/all-MiniLM-L6-v2',
    pooling: 'mean',
    query: '',
    doc: '',
    params: '22M',
  },
  {
    id: 'gte-base-v1.5',
    repo: 'Alibaba-NLP/gte-base-en-v1.5',
    pooling: 'cls',
    query: '',
    doc: '',
    params: '137M',
  },
  {
    id: 'granite-small-r2',
    repo: 'onnx-community/granite-embedding-small-english-r2-ONNX',
    pooling: 'cls',
    query: '',
    doc: '',
    params: '47M',
  },
  {
    id: 'embeddinggemma',
    repo: 'onnx-community/embeddinggemma-300m-ONNX',
    pooling: 'sentence_embedding',
    query: 'task: search result | query: ',
    doc: 'title: none | text: ',
    params: '308M',
    dtype: 'q4',
  },
  {
    id: 'qwen3-0.6b',
    repo: 'onnx-community/Qwen3-Embedding-0.6B-ONNX',
    pooling: 'last_token',
    query:
      'Instruct: Given a question about our software documentation, retrieve the passage that answers it\nQuery:',
    doc: '',
    params: '596M',
  },
];
export type RerankSpec = { id: string; repo: string; params: string; dtype?: 'q8' | 'fp32' };
export const RERANKERS: RerankSpec[] = [
  { id: 'bge-reranker-base', repo: 'Xenova/bge-reranker-base', params: '278M' },
  { id: 'mxbai-rerank-xsmall', repo: 'mixedbread-ai/mxbai-rerank-xsmall-v1', params: '71M' },
  { id: 'jina-reranker-turbo', repo: 'jinaai/jina-reranker-v1-turbo-en', params: '38M' },
  { id: 'jina-reranker-tiny', repo: 'jinaai/jina-reranker-v1-tiny-en', params: '33M' },
  { id: 'ms-marco-minilm-l6', repo: 'Xenova/ms-marco-MiniLM-L-6-v2', params: '23M' },
  { id: 'ms-marco-tinybert-l2', repo: 'Xenova/ms-marco-TinyBERT-L-2-v2', params: '4M' },
];
