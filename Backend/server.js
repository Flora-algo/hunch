import { createServer } from "node:http";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(__dirname, "data");
const CACHE_DIR = process.env.CACHE_DIR || DATA_DIR;
const SEED_QUESTIONS_FILE = join(DATA_DIR, "questions.json");
const GENERATED_QUESTIONS_FILE = join(CACHE_DIR, "generated-questions.json");
const GCS_CACHE_BUCKET = process.env.GCS_CACHE_BUCKET;
const GCS_CACHE_FILE = process.env.GCS_CACHE_FILE || "generated-questions.json";
const PORT = Number(process.env.PORT || 3000);
const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-2.5-flash";
const GEMINI_ENDPOINT = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${GEMINI_API_KEY}`;
const questionCreationJobs = new Map();
const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;
let cloudStorageFilePromise;

const jsonHeaders = {
  "content-type": "application/json; charset=utf-8",
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization"
};

async function loadQuestions() {
  const file = await readFile(SEED_QUESTIONS_FILE, "utf8");
  return JSON.parse(file);
}

async function loadGeneratedQuestions() {
  if (GCS_CACHE_BUCKET) {
    return loadGeneratedQuestionsFromCloudStorage();
  }

  try {
    const file = await readFile(GENERATED_QUESTIONS_FILE, "utf8");
    return JSON.parse(file);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return {};
    }
    throw error;
  }
}

async function saveGeneratedQuestions(questionsByDate) {
  if (GCS_CACHE_BUCKET) {
    await saveGeneratedQuestionsToCloudStorage(questionsByDate);
    return;
  }

  await mkdir(CACHE_DIR, { recursive: true });
  const tempFile = `${GENERATED_QUESTIONS_FILE}.tmp`;
  await writeFile(
    tempFile,
    `${JSON.stringify(questionsByDate, null, 2)}\n`,
    "utf8"
  );
  await rename(tempFile, GENERATED_QUESTIONS_FILE);
}

async function cloudStorageFile() {
  if (!cloudStorageFilePromise) {
    cloudStorageFilePromise = import("@google-cloud/storage").then(({ Storage }) => {
      const storage = new Storage();
      return storage.bucket(GCS_CACHE_BUCKET).file(GCS_CACHE_FILE);
    });
  }

  return cloudStorageFilePromise;
}

async function loadGeneratedQuestionsFromCloudStorage() {
  const file = await cloudStorageFile();

  try {
    const [contents] = await file.download();
    return JSON.parse(contents.toString("utf8"));
  } catch (error) {
    if (error?.code === 404) {
      return {};
    }
    throw error;
  }
}

async function saveGeneratedQuestionsToCloudStorage(questionsByDate) {
  const file = await cloudStorageFile();
  await file.save(`${JSON.stringify(questionsByDate, null, 2)}\n`, {
    contentType: "application/json; charset=utf-8",
    resumable: false
  });
}

function assertISODate(date) {
  if (!isoDatePattern.test(date)) {
    throw new Error("Date must use YYYY-MM-DD format.");
  }
}

function todayISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Shanghai",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function chineseDateLabel(date) {
  const parsed = new Date(`${date}T00:00:00+08:00`);
  if (Number.isNaN(parsed.getTime())) {
    return date;
  }

  const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
  return `${parsed.getMonth() + 1}月${parsed.getDate()}日 · ${weekdays[parsed.getDay()]}`;
}

function sendJSON(response, statusCode, body) {
  response.writeHead(statusCode, jsonHeaders);
  response.end(JSON.stringify(body));
}

function sendNotFound(response) {
  sendJSON(response, 404, {
    error: {
      code: "not_found",
      message: "No matching endpoint or question was found."
    }
  });
}

function publicQuestion(question) {
  const { source, fallbackReason, ...payload } = question;
  return payload;
}

async function getQuestionForDate(date) {
  assertISODate(date);
  const generatedQuestions = await loadGeneratedQuestions();
  const cachedQuestion = generatedQuestions[date];
  if (cachedQuestion) {
    validateQuestion(cachedQuestion);
    return cachedQuestion;
  }

  const questions = await loadQuestions();
  return questions.find((question) => question.date === date) || questions[0];
}

async function getCachedQuestion(date) {
  assertISODate(date);
  const generatedQuestions = await loadGeneratedQuestions();
  const question = generatedQuestions[date];
  if (!question) {
    return null;
  }

  validateQuestion(question);
  return question;
}

async function deleteCachedQuestion(date) {
  assertISODate(date);
  const generatedQuestions = await loadGeneratedQuestions();
  const existed = Boolean(generatedQuestions[date]);
  delete generatedQuestions[date];
  await saveGeneratedQuestions(generatedQuestions);
  return existed;
}

async function cacheQuestion(date, question) {
  assertISODate(date);
  validateQuestion(question);
  const generatedQuestions = await loadGeneratedQuestions();
  generatedQuestions[date] = question;
  await saveGeneratedQuestions(generatedQuestions);
  return question;
}

async function cacheSummary() {
  const generatedQuestions = await loadGeneratedQuestions();
  const entries = Object.entries(generatedQuestions)
    .sort(([left], [right]) => right.localeCompare(left))
    .map(([date, question]) => ({
      date,
      id: question.id,
      title: question.title,
      source: question.source || "unknown",
      hasFallback: Boolean(question.fallbackReason)
    }));

  return {
    count: entries.length,
    dates: entries
  };
}

function parseGeminiJSON(text) {
  const cleaned = text
    .trim()
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/\s*```$/i, "");

  return JSON.parse(cleaned);
}

function normalizeQuestion(draft, date) {
  const anchor = Number(String(draft.anchorValue).replace(/[^\d.-]/g, ""));
  const actual = Number(String(draft.actualValue).replace(/[^\d.-]/g, ""));
  const correctDirection = draft.correctDirection === "lower" ? "lower" : "higher";
  const dayNumber = Number(draft.dayNumber || 1);
  const id = draft.id || `${date}-daily`;

  let deltaValue = draft.deltaValue;
  if (!deltaValue && Number.isFinite(anchor) && Number.isFinite(actual) && anchor !== 0) {
    const percent = Math.round(((actual - anchor) / anchor) * 100);
    deltaValue = `${percent > 0 ? "+" : ""}${percent}%`;
  }

  return {
    id,
    date,
    dayNumber,
    dateLabel: draft.dateLabel || chineseDateLabel(date),
    title: String(draft.title || "").trim(),
    anchorValue: String(draft.anchorValue || "").trim(),
    anchorUnit: String(draft.anchorUnit || "").trim(),
    actualValue: String(draft.actualValue || "").trim(),
    actualUnit: String(draft.actualUnit || draft.anchorUnit || "").trim(),
    correctDirection,
    deltaText: draft.deltaText || (correctDirection === "higher" ? "比参考多" : "比参考少"),
    deltaValue: deltaValue || "",
    story: String(draft.story || "").trim(),
    source: GEMINI_MODEL
  };
}

const questionResponseSchema = {
  type: "OBJECT",
  properties: {
    title: { type: "STRING" },
    anchorValue: { type: "STRING" },
    anchorUnit: { type: "STRING" },
    actualValue: { type: "STRING" },
    actualUnit: { type: "STRING" },
    correctDirection: {
      type: "STRING",
      enum: ["higher", "lower"]
    },
    deltaText: { type: "STRING" },
    deltaValue: { type: "STRING" },
    story: { type: "STRING" }
  },
  required: [
    "title",
    "anchorValue",
    "anchorUnit",
    "actualValue",
    "actualUnit",
    "correctDirection",
    "deltaText",
    "deltaValue",
    "story"
  ],
  propertyOrdering: [
    "title",
    "anchorValue",
    "anchorUnit",
    "actualValue",
    "actualUnit",
    "correctDirection",
    "deltaText",
    "deltaValue",
    "story"
  ]
};

function validateQuestion(question) {
  const required = [
    "id",
    "date",
    "dayNumber",
    "dateLabel",
    "title",
    "anchorValue",
    "anchorUnit",
    "actualValue",
    "actualUnit",
    "correctDirection",
    "deltaText",
    "deltaValue",
    "story"
  ];

  const missing = required.filter((key) => question[key] === undefined || question[key] === "");
  if (missing.length > 0) {
    throw new Error(`Gemini question is missing fields: ${missing.join(", ")}`);
  }

  if (!["higher", "lower"].includes(question.correctDirection)) {
    throw new Error("Gemini question has invalid correctDirection");
  }
}

async function callGemini(prompt) {
  if (!GEMINI_API_KEY) {
    throw new Error("Missing GEMINI_API_KEY");
  }

  const geminiResponse = await fetch(GEMINI_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: prompt }]
        }
      ],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: questionResponseSchema,
        temperature: 0.72,
        maxOutputTokens: 1200
      }
    })
  });

  if (!geminiResponse.ok) {
    const text = await geminiResponse.text();
    throw new Error(`Gemini request failed: ${geminiResponse.status} ${text.slice(0, 500)}`);
  }

  const data = await geminiResponse.json();
  const text = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!text) {
    throw new Error("Gemini returned an empty response");
  }

  return parseGeminiJSON(text);
}

async function generateQuestionDraft(date = todayISO()) {
  const prompt = [
    "你是中文 iOS 小游戏《多还是少》的题目编辑。",
    "请生成一道真实、有趣、适合用户猜“实际值比参考值更多还是更少”的题。",
    "题目要像冷知识，不要涉及医疗诊断、金融建议、违法行为、血腥暴力或政治敏感。",
    "实际值需要是可解释的事实估算，参考值要故意偏低或偏高，但不能离谱到没有游戏性。",
    `今天日期是 ${date}，请把 dateLabel 写成中文短日期。`,
    "只返回 JSON，不要 markdown，不要解释。",
    "JSON 字段必须是：title, anchorValue, anchorUnit, actualValue, actualUnit, correctDirection, deltaText, deltaValue, story。",
    "correctDirection 只能是 higher 或 lower。",
    "title 控制在 22 个中文字符以内，不要包含换行符。",
    "anchorValue 和 actualValue 只写数字加中文数量级，例如 300 亿、7.8 万。",
    "story 控制在 45 个中文字符以内，告诉用户为什么这个答案有意思。"
  ].join("\n");

  return callGemini(prompt);
}

async function generateTodayQuestion(date = todayISO()) {
  const draft = await generateQuestionDraft(date);
  const question = normalizeQuestion(draft, date);
  validateQuestion(question);
  return question;
}

async function getOrCreateTodayQuestion(date = todayISO()) {
  assertISODate(date);

  if (questionCreationJobs.has(date)) {
    return questionCreationJobs.get(date);
  }

  const creationJob = createDailyQuestion(date);
  questionCreationJobs.set(date, creationJob);

  try {
    return await creationJob;
  } finally {
    questionCreationJobs.delete(date);
  }
}

async function createDailyQuestion(date) {
  const cachedQuestion = await getCachedQuestion(date);
  if (cachedQuestion) {
    return cachedQuestion;
  }

  let question;
  try {
    question = await generateTodayQuestion(date);
  } catch (error) {
    const fallback = await getQuestionForDate(date);
    question = {
      ...fallback,
      id: `${date}-daily`,
      date,
      dayNumber: fallback.dayNumber || 1,
      dateLabel: chineseDateLabel(date),
      source: "seed-fallback",
      fallbackReason: error instanceof Error ? error.message : "Gemini request failed"
    };
  }

  return cacheQuestion(date, question);
}

async function regenerateDailyQuestion(date) {
  assertISODate(date);
  const question = await generateTodayQuestion(date);
  return cacheQuestion(date, question);
}

const server = createServer(async (request, response) => {
  try {
    if (request.method === "OPTIONS") {
      response.writeHead(204, jsonHeaders);
      response.end();
      return;
    }

    const url = new URL(request.url, `http://${request.headers.host}`);

    if (request.method === "GET" && url.pathname === "/health") {
      sendJSON(response, 200, { ok: true, service: "hunch-backend" });
      return;
    }

    if (request.method === "GET" && url.pathname === "/api/cache") {
      sendJSON(response, 200, await cacheSummary());
      return;
    }

    if (url.pathname.startsWith("/api/cache/")) {
      const date = decodeURIComponent(url.pathname.replace("/api/cache/", ""));

      if (request.method === "GET") {
        const question = await getCachedQuestion(date);
        if (!question) {
          sendNotFound(response);
          return;
        }
        sendJSON(response, 200, question);
        return;
      }

      if (request.method === "DELETE") {
        const deleted = await deleteCachedQuestion(date);
        sendJSON(response, 200, { ok: true, deleted, date });
        return;
      }
    }

    if (request.method === "GET" && url.pathname === "/api/today") {
      const date = url.searchParams.get("date") || todayISO();
      if (url.searchParams.get("mock") === "1") {
        const question = await getQuestionForDate(date);
        sendJSON(response, 200, publicQuestion(question));
        return;
      }

      const question = await getOrCreateTodayQuestion(date);
      sendJSON(response, 200, publicQuestion(question));
      return;
    }

    if (request.method === "GET" && url.pathname.startsWith("/api/questions/")) {
      const date = decodeURIComponent(url.pathname.replace("/api/questions/", ""));
      const question = await getQuestionForDate(date);
      if (!question) {
        sendNotFound(response);
        return;
      }
      sendJSON(response, 200, publicQuestion(question));
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/admin/question-draft") {
      const date = url.searchParams.get("date") || todayISO();
      const draft = await generateQuestionDraft(date);
      const question = normalizeQuestion(draft, date);
      validateQuestion(question);
      sendJSON(response, 200, { question });
      return;
    }

    if (request.method === "POST" && url.pathname === "/api/admin/regenerate") {
      const date = url.searchParams.get("date") || todayISO();
      const question = await regenerateDailyQuestion(date);
      sendJSON(response, 200, question);
      return;
    }

    sendNotFound(response);
  } catch (error) {
    sendJSON(response, 500, {
      error: {
        code: "server_error",
        message: error instanceof Error ? error.message : "Unknown server error"
      }
    });
  }
});

server.listen(PORT, () => {
  console.log(`Hunch backend listening on http://localhost:${PORT}`);
});
