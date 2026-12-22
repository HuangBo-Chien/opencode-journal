import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Architecture inspired by opencode-loop: lazy local inference, rebuildable
// fingerprinted sidecars, bounded concurrency and a lexical failure path.
export const MODEL = 'Xenova/paraphrase-multilingual-MiniLM-L12-v2';
export const REVISION = '2c4055b12046f11709e9df2c122e59ffbdc2f900';

export function chunks(tokenizer, text) {
  const result = [];
  function split(chars) {
    const value = chars.join('');
    const count = tokenizer.encode(value, { add_special_tokens: true }).length;
    if (count <= 128) { result.push(value); return; }
    if (chars.length < 2) throw Error('UNSPLITTABLE_EMBEDDING_INPUT');
    const middle = Math.floor(chars.length / 2);
    split(chars.slice(0, middle));
    split(chars.slice(middle));
  }
  const chars = Array.from(text);
  for (let i = 0; i < chars.length; i += 256) split(chars.slice(i, i + 256));
  return result;
}

export function vector(value) {
  const result = Array.from(value ?? []);
  if (!result.length || result.length > 4096 || result.some(v => typeof v !== 'number' || !Number.isFinite(v))) throw Error('INVALID_VECTOR');
  const norm = Math.hypot(...result);
  if (!norm) throw Error('INVALID_VECTOR');
  return result.map(v => v / norm);
}
export function similarity(a, b) {
  if (a.length !== b.length) throw Error('VECTOR_DIMENSION_MISMATCH');
  return a.reduce((total, v, i) => total + v * b[i], 0);
}
export function createProvider() {
  let loading, failureUntil = 0;
  return {
    // Changing the model/dtype/chunk policy invalidates previous indexes.
    space: `${MODEL}:${REVISION}:transformers-4.3.0:q8:mean:token-aware-128:mean-l2:v1`,
    async embed(text) {
      if (Date.now() < failureUntil) throw Error('EMBEDDING_COOLDOWN');
      try {
        loading ??= import('@huggingface/transformers').then(({ env, pipeline }) => {
          // Use the pinned snapshot directly when it is complete. Pipeline discovery otherwise
          // queries the remote model catalog even when the snapshot is already cached.
          const snapshot = env.useFSCache && env.cacheDir ? join(env.cacheDir, MODEL, REVISION) : null;
          const required = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/model_quantized.onnx'];
          if (snapshot && required.every(file => existsSync(join(snapshot, file)))) {
            return pipeline('feature-extraction', snapshot, { dtype: 'q8', local_files_only: true });
          }
          return pipeline('feature-extraction', MODEL, { dtype: 'q8', revision: REVISION });
        });
        const extractor = await loading;
        let sum, count = 0;
        // Full coverage, including the tail of Chinese entries; no head-only truncation.
        for (const chunk of chunks(extractor.tokenizer, text)) {
          const output = await extractor(chunk, { pooling: 'mean', normalize: true });
          const v = vector(output.data);
          sum ??= Array(v.length).fill(0);
          for (let j = 0; j < v.length; j++) sum[j] += v[j];
          count++;
        }
        if (!count) throw Error('EMPTY_EMBEDDING');
        return vector(sum);
      } catch (error) {
        loading = undefined;
        failureUntil = Date.now() + 60000;
        throw error;
      }
    },
  };
}
