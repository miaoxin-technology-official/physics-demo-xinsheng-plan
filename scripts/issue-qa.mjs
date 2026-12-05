#!/usr/bin/env node
/**
 * issue-qa.mjs — Issue 答疑机器人（只读 + 联网）
 *
 * 能力：
 *   - 读仓库文件：list_dir / read_file / search_repo（通过 GitHub API，只读）
 *   - 联网：web_search / web_fetch（调用 DeepSeek 官方 Search / Fetch 接口）
 *   - 模型自己决定要不要用工具，最多 8 轮、15 次工具调用
 *
 * 安全：不执行仓库里的任何代码，不写文件，只读 + 发一条 Issue 评论。
 *
 * 环境变量：
 *   GITHUB_TOKEN        必填
 *   GITHUB_REPOSITORY   必填，owner/repo
 *   ISSUE_NUMBER        必填
 *   COMMENT_ID          可选；有则说明是评论触发，答案会带上该评论的上下文
 *   DEEPSEEK_API_KEY    必填
 *   DRY_RUN=1           可选，只打印答案不发评论
 */

import fs from "node:fs";

const TOKEN = process.env.GITHUB_TOKEN || "";
const REPO = process.env.GITHUB_REPOSITORY || "";
const ISSUE_NUMBER = Number(process.env.ISSUE_NUMBER || 0);
const COMMENT_ID = process.env.COMMENT_ID ? Number(process.env.COMMENT_ID) : 0;
const DS_KEY = process.env.DEEPSEEK_API_KEY || "";
const DRY_RUN = process.env.DRY_RUN === "1";

const GH_API = "https://api.github.com";
const DS_API = "https://api.deepseek.com";

if (!TOKEN || !REPO || !ISSUE_NUMBER || !DS_KEY) {
  console.error("缺少 GITHUB_TOKEN / GITHUB_REPOSITORY / ISSUE_NUMBER / DEEPSEEK_API_KEY");
  process.exit(2);
}

const [OWNER, NAME] = REPO.split("/");

/* ---------------- 基础请求 ---------------- */

async function gh(path, init = {}) {
  const res = await fetch(`${GH_API}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${TOKEN}`,
      Accept: "application/vnd.github+json",
      "User-Agent": "dsh-issue-qa",
      "Content-Type": "application/json",
      ...(init.headers || {}),
    },
    signal: AbortSignal.timeout(30000),
  });
  if (!res.ok) throw new Error(`GitHub ${res.status}: ${(await res.text()).slice(0, 200)}`);
  return res.status === 204 ? null : res.json();
}

async function ds(path, body) {
  const res = await fetch(`${DS_API}${path}`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${DS_KEY}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`DeepSeek ${res.status}: ${text.slice(0, 300)}`);
  return JSON.parse(text);
}

const encPath = (p) =>
  p.split("/").filter(Boolean).map(encodeURIComponent).join("/");

/* ---------------- 仓库只读工具 ---------------- */

const repo = await gh(`/repos/${OWNER}/${NAME}`);
const BRANCH = repo.default_branch;

async function listDir(path = "") {
  const clean = String(path || "").replace(/^\/+|\/+$/g, "");
  if (clean.includes("..") || clean.split("/").includes(".git")) throw new Error("路径不允许");
  const data = await gh(
    `/repos/${OWNER}/${NAME}/contents/${encPath(clean)}?ref=${encodeURIComponent(BRANCH)}`,
  );
  const items = Array.isArray(data) ? data : [data];
  return items.slice(0, 500).map((it) => ({
    name: it.name,
    type: it.type === "dir" ? "dir" : "file",
    size: it.size,
  }));
}

async function readFile(path, offset = 1, limit = 2000) {
  const clean = String(path || "").replace(/^\/+|\/+$/g, "");
  if (!clean) throw new Error("path 不能为空");
  if (clean.includes("..") || clean.split("/").includes(".git")) throw new Error("路径不允许");
  const data = await gh(
    `/repos/${OWNER}/${NAME}/contents/${encPath(clean)}?ref=${encodeURIComponent(BRANCH)}`,
  );
  if (Array.isArray(data)) throw new Error(`${clean} 是目录，请用 list_dir`);
  if (!data.content) throw new Error("文件过大或不是普通文件");
  const buf = Buffer.from(data.content, "base64");
  if (buf.includes(0)) throw new Error("看起来是二进制文件，已跳过");

  const text = buf.toString("utf8");
  const lines = text.split("\n");
  const total = lines.length;

  const start = Math.max(1, Math.floor(Number(offset)) || 1);
  const count = Math.floor(Number(limit)) > 0 ? Math.floor(Number(limit)) : 2000;
  const end = Math.min(total, start + count - 1);

  if (start > total) throw new Error(`offset=${start} 超出文件行数（共 ${total} 行）`);

  const body = [];
  for (let i = start; i <= end; i += 1) body.push(`${i}\t${lines[i - 1]}`);

  return {
    path: clean,
    totalLines: total,
    from: start,
    to: end,
    content: body.join("\n"),
    hint:
      end < total
        ? `还有 ${total - end} 行，可继续用 offset=${end + 1} 读取`
        : "已到文件末尾",
  };
}

async function searchRepo(query) {
  const q = String(query || "").trim();
  if (!q) throw new Error("query 不能为空");
  const res = await fetch(
    `${GH_API}/search/code?q=${encodeURIComponent(`${q} repo:${OWNER}/${NAME}`)}&per_page=5`,
    {
      headers: {
        Authorization: `Bearer ${TOKEN}`,
        Accept: "application/vnd.github.text-match+json",
        "User-Agent": "dsh-issue-qa",
      },
      signal: AbortSignal.timeout(30000),
    },
  );
  if (!res.ok) throw new Error(`代码搜索失败 ${res.status}`);
  const data = await res.json();
  return (data.items || []).map((it) => ({
    path: it.path,
    fragments: (it.text_matches || []).map((m) => m.fragment.slice(0, 200)),
  }));
}

/* ---------------- 联网工具（DeepSeek 官方 Search / Fetch） ---------------- */

async function webSearch(query, count = 5) {
  const q = String(query || "").trim().slice(0, 128);
  if (!q) throw new Error("query 不能为空");
  const data = await ds("/v1/tools/search", {
    query: q,
    count: Math.min(Math.max(Number(count) || 5, 1), 10),
    need_content: false,
  });
  return (data.results || []).slice(0, 10).map((r) => ({
    title: r.title,
    url: r.url,
    snippet: r.snippet,
    summary: r.summary,
    date: r.date,
  }));
}

async function webFetch(url) {
  const u = String(url || "").trim();
  if (!/^https?:\/\//i.test(u)) throw new Error("url 必须是 http(s) 地址");
  const data = await ds("/v1/tools/fetch", { url: u });
  return {
    title: data.title || "",
    content: (data.content || "").slice(0, 60000),
  };
}

/* ---------------- 工具定义 ---------------- */

const TOOLS = [
  {
    type: "function",
    function: {
      name: "list_dir",
      description: "列出仓库某个目录下的文件和子目录。path 留空表示仓库根目录。",
      parameters: {
        type: "object",
        properties: { path: { type: "string", description: "目录路径，例如 junior_high/optics" } },
        required: [],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "read_file",
      description:
        "按行读取仓库里的文本文件，返回带行号的内容。默认从第 1 行读 2000 行；文件更长时会提示剩余行数，可用 offset 继续读。适合大文件、HTML、长文档。",
      parameters: {
        type: "object",
        properties: {
          path: { type: "string", description: "文件路径" },
          offset: { type: "integer", description: "起始行号，从 1 开始，默认 1" },
          limit: { type: "integer", description: "读取多少行，默认 2000" },
        },
        required: ["path"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "search_repo",
      description: "在仓库内搜索关键词，返回命中的文件路径和片段。适合找课件、找规范条款。",
      parameters: {
        type: "object",
        properties: { query: { type: "string", description: "关键词" } },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_search",
      description: "联网搜索（DeepSeek 官方搜索），用于查最新的外部资料、课标、教材说明等。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "搜索词" },
          count: { type: "integer", description: "结果条数，1-10，默认 5" },
        },
        required: ["query"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "web_fetch",
      description: "抓取一个网页并返回 Markdown 正文（DeepSeek 官方 Fetch），用于阅读搜索结果或用户给的链接。",
      parameters: {
        type: "object",
        properties: { url: { type: "string", description: "http(s) 链接" } },
        required: ["url"],
      },
    },
  },
];

async function runTool(name, args) {
  switch (name) {
    case "list_dir":
      return await listDir(args.path || "");
    case "read_file":
      return await readFile(args.path, args.offset, args.limit);
    case "search_repo":
      return await searchRepo(args.query);
    case "web_search":
      return await webSearch(args.query, args.count);
    case "web_fetch":
      return await webFetch(args.url);
    default:
      throw new Error(`未知工具 ${name}`);
  }
}

/* ---------------- 上下文 ---------------- */

const issue = await gh(`/repos/${OWNER}/${NAME}/issues/${ISSUE_NUMBER}`);
let commentText = "";
if (COMMENT_ID) {
  const c = await gh(`/repos/${OWNER}/${NAME}/issues/comments/${COMMENT_ID}`);
  commentText = c.body || "";
}

// PR 评论：把改动文件列表带上，便于回答「这个 PR 改了什么」
let prContext = "";
if (issue.pull_request) {
  try {
    const files = await gh(
      `/repos/${OWNER}/${NAME}/pulls/${ISSUE_NUMBER}/files?per_page=100`,
    );
    const list = files
      .slice(0, 50)
      .map((f) => `- ${f.filename}（${f.status}，+${f.additions}/-${f.deletions}）`)
      .join("\n");
    prContext = [
      "",
      `本 PR 改动的文件（共 ${files.length} 个）：`,
      list || "（没有文件改动）",
    ].join("\n");
  } catch (err) {
    prContext = `\n（读取 PR 改动失败：${err.message}）`;
  }
}

const clean = (t) => (t || "").replace(/@deepseek/gi, "").replace(/@infer/gi, "").trim();

const question =
  process.env.QUESTION && DRY_RUN ? String(process.env.QUESTION) : "";

const userText = [
  `Issue 标题：${issue.title}`,
  "",
  "Issue 正文：",
  clean(issue.body) || "（无）",
  prContext,
  ...(commentText ? ["", "本次追问：", clean(commentText)] : []),
  ...(question ? ["", "本次追问：", question] : []),
].join("\n");

const system = [
  "你是「初高中物理演示课件新生计划」的答疑助手，读者是中学物理老师和学生。",
  "",
  "你可以使用工具：",
  "- 仓库只读工具：list_dir、read_file、search_repo；",
  "- 联网工具：web_search、web_fetch（DeepSeek 官方搜索与抓取）。",
  "",
  "规则：",
  "1. 涉及本仓库的问题（投稿流程、目录命名、许可、收录标准、某个课件），先用仓库工具查证，再回答，并给出文件路径。",
  "2. 物理知识问题可以直接回答；需要课标、教材依据或最新信息时再用联网工具。",
  "3. 回答要准确；不确定就说不确定；不要编造文件内容或链接。",
  "4. 不要修改仓库、不要执行仓库里的代码。",
  "5. 用中文，控制在 600 字以内；引用网页时给出链接。",
  "6. 只输出答案本身，不要写「我去查一下」之类过程话术。",
].join("\n");

/* ---------------- 工具调用循环 ---------------- */

const messages = [
  { role: "system", content: system },
  { role: "user", content: userText },
];

let answer = "";
let toolCalls = 0;
const cache = new Map();
const trace = [];

function summarizeTool(name, result) {
  if (result && result.error) return `错误：${String(result.error).slice(0, 150)}`;
  switch (name) {
    case "list_dir":
      return `返回 ${Array.isArray(result) ? result.length : 0} 项`;
    case "read_file":
      return `第 ${result.from}–${result.to} 行（共 ${result.totalLines} 行）`;
    case "search_repo":
      return `命中 ${Array.isArray(result) ? result.length : 0} 个文件`;
    case "web_search":
      return `返回 ${Array.isArray(result) ? result.length : 0} 条结果`;
    case "web_fetch":
      return `${result.title || "无标题"}，${(result.content || "").length} 字符`;
    default:
      return "";
  }
}

for (let round = 0; ; round += 1) {
  const data = await ds("/chat/completions", {
    model: "deepseek-flash",
    temperature: 0.3,
    max_tokens: 1600,
    messages,
    tools: TOOLS,
    tool_choice: "auto",
  });

  const msg = data.choices?.[0]?.message;
  if (!msg) throw new Error("模型没有返回内容");

  messages.push({
    role: "assistant",
    content: msg.content || "",
    ...(msg.tool_calls ? { tool_calls: msg.tool_calls } : {}),
  });

  if (!msg.tool_calls || msg.tool_calls.length === 0) {
    answer = (msg.content || "").trim();
    break;
  }

  for (const call of msg.tool_calls) {
    toolCalls += 1;

    let args = {};
    try {
      args = JSON.parse(call.function.arguments || "{}");
    } catch {
      args = {};
    }

    const cacheKey = `${call.function.name}:${JSON.stringify(args)}`;
    const startedAt = Date.now();

    let result;
    if (cache.has(cacheKey)) {
      result = cache.get(cacheKey);
      console.log(`[tool] ${call.function.name} ${JSON.stringify(args)} cached`);
    } else {
      try {
        result = await runTool(call.function.name, args);
        cache.set(cacheKey, result);
        console.log(`[tool] ${call.function.name} ${JSON.stringify(args)} ok`);
      } catch (err) {
        result = { error: String(err.message || err) };
        cache.set(cacheKey, result);
        console.log(`[tool] ${call.function.name} ${JSON.stringify(args)} error: ${err.message}`);
      }
    }

    trace.push({
      name: call.function.name,
      args,
      summary: summarizeTool(call.function.name, result),
      ms: Date.now() - startedAt,
    });

    messages.push({
      role: "tool",
      tool_call_id: call.id,
      content: JSON.stringify(result).slice(0, 200000),
    });
  }
}

if (!answer) answer = "抱歉，这个问题我暂时没有查到可靠信息，建议在 Issue 里补充细节，或等维护者回复。";

/* ---------------- 工具过程（附在回答下面） ---------------- */

function buildTrace() {
  if (trace.length === 0) return "";
  const totalMs = trace.reduce((sum, t) => sum + t.ms, 0);
  const lines = [];
  lines.push("<details>");
  lines.push(`<summary>🔧 工具调用过程（${trace.length} 次，${(totalMs / 1000).toFixed(1)} 秒）</summary>`);
  lines.push("");
  trace.forEach((item, index) => {
    const args = JSON.stringify(item.args).replace(/`/g, "'");
    const shown = args.length > 200 ? args.slice(0, 200) + "…" : args;
    lines.push(`${index + 1}. \`${item.name}\`（${(item.ms / 1000).toFixed(1)}s）`);
    lines.push(`   - 参数：\`${shown}\``);
    lines.push(`   - 结果：${item.summary}`);
    lines.push("");
  });
  lines.push("</details>");
  return lines.join("\n");
}

const traceText = buildTrace();
const body = traceText ? `${answer}\n\n${traceText}` : answer;

/* ---------------- 发布 ---------------- */

if (DRY_RUN) {
  console.log("===== ANSWER =====");
  console.log(body);
  console.log(`===== tools used: ${toolCalls} =====`);
  process.exit(0);
}

await fetch(`${GH_API}/repos/${OWNER}/${NAME}/issues/${ISSUE_NUMBER}/comments`, {
  method: "POST",
  headers: {
    Authorization: `Bearer ${TOKEN}`,
    Accept: "application/vnd.github+json",
    "Content-Type": "application/json",
    "User-Agent": "dsh-issue-qa",
  },
  body: JSON.stringify({ body }),
  signal: AbortSignal.timeout(30000),
}).then(async (res) => {
  if (!res.ok) throw new Error(`发评论失败 ${res.status}: ${(await res.text()).slice(0, 200)}`);
});

console.log(`已在 #${ISSUE_NUMBER} 发布回答（工具调用 ${toolCalls} 次）`);
