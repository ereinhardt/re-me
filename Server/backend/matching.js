const p = require("path");
const { readFileSync, existsSync, statSync } = require("fs");
const ort = require("onnxruntime-node");
const { SentencePieceProcessor } = require("@sctg/sentencepiece-js");
const { loadContact } = require("./users-storage");

// Incoming messages are embedded with the question encoder, the replies in
// the CSV with the response encoder.
const MODEL_DIR = p.join(
  __dirname,
  "../models/universal-sentence-encoder-multilingual-dialogue",
);
// Full-precision model ("int8" starts twice as fast, but its best reply
// differs in ~9 % of cases).
const MODEL_VARIANT = "none";
// Only the first 256 of 512 dimensions are used (half the memory, ~3 % worse).
const EMBEDDING_DIM = 256;
const RETRIEVAL_TOP_K = 3;

// Context: the last messages of the conversation are searched together with
// the current one. The current message counts MSG_WEIGHT times as much.
// The last replies sent are not suggested again.
const CONTEXT_MSGS = 5;
const MSG_WEIGHT = 2.0;
// Older messages belong to an earlier conversation and are not used as context.
const CONTEXT_MAX_AGE_SECONDS = 3 * 60 * 60;
// Messages from the server itself, not part of the conversation.
const SYSTEM_TEXTS = new Set([
  "Bad Server-Response!",
  "Users message limit reached. Try again tomorrow.",
]);

// Start and end token ids.
const BOS_ID = 1;
const EOS_ID = 2;

const MESSAGE_INDEX_PATH = p.join(
  __dirname,
  "../message-data/message_index.csv",
);

// Set once by initMatching().
let tokenizer = null;
let questionEncoder = null;
let responseEncoder = null;
// [{ content, timestamp, id, q: Int8Array, norm }]
let messageIndex = null;

// Reads the CSV (quoted fields may contain commas, line breaks and "").
// Skips the header row.
function parseCsv(csvText) {
  const text = csvText.replace(/\r\n?/g, "\n");
  const records = [];
  let record = [];
  let field = "";
  let quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') field += c;
      else if (text[i + 1] === '"') field += text[++i];
      else quoted = false;
    } else if (c === '"') {
      quoted = true;
    } else if (c === ",") {
      record.push(field);
      field = "";
    } else if (c === "\n") {
      record.push(field);
      records.push(record);
      record = [];
      field = "";
    } else {
      field += c;
    }
  }
  if (field || record.length) {
    record.push(field);
    records.push(record);
  }

  const rows = [];
  for (const parts of records.slice(1)) {
    if (parts.length < 3) continue;
    rows.push({
      content: parts[0].trim(),
      timestamp: parts[1].trim(),
      id: parts[2].trim(),
    });
  }
  return rows;
}

// Embedding (one text per call)
function tokenize(text) {
  return Int32Array.from([BOS_ID, ...tokenizer.encodeIds(text), EOS_ID]);
}

function idsTensor(ids) {
  return new ort.Tensor("int32", ids, [ids.length]);
}

async function embedQuestion(text) {
  const ids = tokenize(text);
  const { outputs } = await questionEncoder.run({ input_ids: idsTensor(ids) });
  return outputs.data.subarray(0, EMBEDDING_DIM);
}

async function embedResponse(text) {
  // The CSV has no context per message, so the text itself is used.
  const ids = tokenize(text);
  const { outputs } = await responseEncoder.run({
    input_ids: idsTensor(ids),
    context_ids: idsTensor(ids),
  });
  return outputs.data.subarray(0, EMBEDDING_DIM);
}

// MARK: - int8 quantization

// Scales a vector to whole numbers from -127 to 127 (a quarter of the memory).
function quantizeVector(vec) {
  let maxAbs = 0;
  for (let i = 0; i < vec.length; i++) {
    const a = Math.abs(vec[i]);
    if (a > maxAbs) maxAbs = a;
  }
  const scale = maxAbs > 0 ? maxAbs / 127 : 1;
  const q = new Int8Array(vec.length);
  for (let i = 0; i < vec.length; i++) {
    let v = Math.round(vec[i] / scale);
    if (v > 127) v = 127;
    else if (v < -127) v = -127;
    q[i] = v;
  }
  return q;
}

// Length of a vector, computed once per message.
function int8Norm(q) {
  let s = 0;
  for (let i = 0; i < q.length; i++) s += q[i] * q[i];
  return Math.sqrt(s);
}

// Cosine similarity between the query and a message (1 = same direction).
function cosineSimilarity(query, queryNorm, row) {
  const q = row.q;
  let dot = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) dot += query[i] * q[i];
  const denom = queryNorm * row.norm;
  return denom === 0 ? 0 : dot / denom;
}

function normalize(vec) {
  let s = 0;
  for (let i = 0; i < vec.length; i++) s += vec[i] * vec[i];
  const n = Math.sqrt(s) || 1;
  return vec.map((x) => x / n);
}

// Search vector: current message mixed with the history (one message per
// line). The first message of a conversation is used alone.
async function embedQuery(message, history) {
  const qMsg = normalize(await embedQuestion(message));
  if (history.length <= 1) return qMsg;
  const qCtx = normalize(await embedQuestion(history.join("\n")));
  return normalize(qMsg.map((x, i) => MSG_WEIGHT * x + qCtx[i]));
}

// The k most similar messages, compares against all of them.
function topK(rows, queryVector, k) {
  let s = 0;
  for (let i = 0; i < EMBEDDING_DIM; i++) s += queryVector[i] * queryVector[i];
  const queryNorm = Math.sqrt(s);
  return rows
    .map((row) => ({ row, score: cosineSimilarity(queryVector, queryNorm, row) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, k);
}

// Loads the model and embeds all messages from the CSV. Called once on start.
async function initMatching() {
  console.log(`Loading embedding model: ${MODEL_DIR} (${MODEL_VARIANT})`);
  tokenizer = new SentencePieceProcessor();
  await tokenizer.load(p.join(MODEL_DIR, "spm.model"));
  questionEncoder = await ort.InferenceSession.create(
    p.join(MODEL_DIR, `question_encoder_${MODEL_VARIANT}.onnx`),
  );
  responseEncoder = await ort.InferenceSession.create(
    p.join(MODEL_DIR, `response_encoder_${MODEL_VARIANT}.onnx`),
  );

  const csvText = readFileSync(MESSAGE_INDEX_PATH, { encoding: "utf8" });
  const rows = parseCsv(csvText);
  const total = rows.length;
  console.log(`Embedding ${total} messages from message_index.csv ...`);

  const indexedRows = [];
  for (const row of rows) {
    const q = quantizeVector(await embedResponse(row.content));
    indexedRows.push({
      content: row.content,
      timestamp: row.timestamp,
      id: row.id,
      q,
      norm: int8Norm(q),
    });
  }

  messageIndex = indexedRows;
  console.log("Matching initialisation complete.");
}

// The RETRIEVAL_TOP_K best replies to the message, best first.
async function getMessageSuggestions(initial_message, sender) {
  if (!messageIndex) {
    throw new Error(
      "Matching is not initialised yet. Call initMatching() first.",
    );
  }

  console.log(`Match request for ${sender}: ${initial_message}`);

  // The history already ends with the current message. Failed messages and
  // server messages are left out.
  const messages = loadContact(sender).messages.filter(
    (m) => !m.failed && !SYSTEM_TEXTS.has(m.text),
  );
  const history = messages
    .slice(-CONTEXT_MSGS)
    .filter((m) => Date.now() / 1000 - Number(m.timestamp) <= CONTEXT_MAX_AGE_SECONDS)
    .map((m) => m.text);
  const used = new Set(
    messages
      .filter((m) => m.type === "outgoing")
      .slice(-CONTEXT_MSGS)
      .map((m) => m.text),
  );

  const queryEmbedding = await embedQuery(initial_message, history);
  const candidates = topK(
    messageIndex.filter((row) => !used.has(row.content)),
    queryEmbedding,
    RETRIEVAL_TOP_K,
  );
  if (candidates.length < RETRIEVAL_TOP_K) {
    throw new Error("Not enough candidate messages retrieved from vector index");
  }
  return candidates.map(({ row }, i) => ({
    [`message-content-${i + 1}`]: row.content,
    [`timestamp-${i + 1}`]: row.timestamp,
    [`message-id-${i + 1}`]: row.id,
  }));
}

// Number of messages in the CSV (for the settings page), re-read only when
// the file changes.
let messageCount = { mtimeMs: null, count: 0 };
function countMessages() {
  if (!existsSync(MESSAGE_INDEX_PATH)) return 0;
  const { mtimeMs } = statSync(MESSAGE_INDEX_PATH);
  if (mtimeMs !== messageCount.mtimeMs) {
    const csvText = readFileSync(MESSAGE_INDEX_PATH, { encoding: "utf8" });
    messageCount = { mtimeMs, count: parseCsv(csvText).length };
  }
  return messageCount.count;
}

module.exports = {
  initMatching,
  getMessageSuggestions,
  countMessages,
};
