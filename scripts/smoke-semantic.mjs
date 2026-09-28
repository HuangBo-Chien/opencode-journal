// Explicit foreground integration check; downloads a pinned local model once.
// Does not write journal entries or send journal content to a remote API.
import { createProvider, similarity, vector } from '../src/embeddings.mjs';
const provider = createProvider();
const query = vector(await provider.embed('之前怎麼處理子任務的工作階段？'));
const relevant = vector(await provider.embed('不同子任務建立新 session，同一任務修復沿用原本 session。'));
const unrelated = vector(await provider.embed('晚餐食譜包含番茄、雞蛋與白飯。'));
const good = similarity(query, relevant), bad = similarity(query, unrelated);
console.log(JSON.stringify({ model: provider.space, dimensions: query.length, relevant: good, unrelated: bad }));
if (!(good > bad)) throw Error('Chinese semantic ranking check failed');
