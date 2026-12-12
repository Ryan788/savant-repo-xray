#!/usr/bin/env node
/**
 * savant-repo-xray
 * Pack a whole repository into ONE SubQ Savant request and map its
 * auth paths, architecture and security findings in a single pass.
 *
 * No chunking. No RAG. No retrieval. If the repo does not fit in
 * Savant's 4,194,304-token shared input+output window, this tool
 * fails loudly instead of silently truncating the repo.
 *
 * Node.js stdlib only. No build step. No dependencies.
 *
 * Usage:
 *   node xray.mjs <repo-path> --task auth|arch|security --out <dir>
 *   node xray.mjs <repo-path> --dry-run
 *   node xray.mjs <repo-path> --mock
 *
 * API key: SUBQ_API_KEY environment variable only. It is never
 * logged and never written to any file.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const WINDOW_TOKENS = 4_194_304;
const API_URL = 'https://api.subq.ai/v1/chat/completions';
const MODEL = 'subq-savant-1.4';
const PRICE_INPUT_PER_M = 0.10; // USD per 1M uncached input tokens
const PRICE_CACHED_PER_M = 0.01; // USD per 1M cached input tokens
const PRICE_OUTPUT_PER_M = 0.50; // USD per 1M output tokens (incl. reasoning)

// ---------------------------------------------------------------------------
// CLI args
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const args = { repo: null, task: 'auth', out: 'out', effort: 'high', maxTokens: 100_000, dryRun: false, mock: false };
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--task') args.task = argv[++i];
    else if (a === '--out') args.out = argv[++i];
    else if (a === '--effort') args.effort = argv[++i];
    else if (a === '--max-tokens') args.maxTokens = Number(argv[++i]);
    else if (a === '--dry-run') args.dryRun = true;
    else if (a === '--mock') args.mock = true;
    else if (a === '--help' || a === '-h') { printHelp(); process.exit(0); }
    else if (a.startsWith('--')) fail(`unknown flag: ${a}`);
    else rest.push(a);
  }
  if (rest.length !== 1) fail('expected exactly one <repo-path> argument');
  args.repo = path.resolve(rest[0]);
  if (!['auth', 'arch', 'security'].includes(args.task)) fail(`--task must be auth|arch|security, got: ${args.task}`);
  if (!['low', 'high', 'max'].includes(args.effort)) fail(`--effort must be low|high|max, got: ${args.effort}`);
  if (!Number.isInteger(args.maxTokens) || args.maxTokens < 16_001) {
    fail(`--max-tokens must be an integer above 16000 (Savant reasoning shares the output allowance; a low cap can end the response before any visible answer), got: ${args.maxTokens}`);
  }
  return args;
}

function printHelp() {
  console.log(`savant-repo-xray — map a whole repo in ONE SubQ Savant request.

Usage:
  node xray.mjs <repo-path> [--task auth|arch|security] [--out <dir>]
                 [--effort low|high|max] [--max-tokens N] [--dry-run] [--mock]

Flags:
  --task auth|arch|security   focus of the analysis (default: auth)
  --out <dir>                 output directory (default: out)
  --effort low|high|max       Savant reasoning effort (default: high)
  --max-tokens N              output allowance, must be > 16000 (default: 100000)
  --dry-run                   pack only, print token counts, no API call
  --mock                      run the full pipeline with a canned response, no API call

Environment:
  SUBQ_API_KEY   SubQ API key (required unless --dry-run or --mock)

Pricing (per 1M tokens): input $0.10, cached input $0.01, output $0.50.
Window: 4,194,304 tokens shared between input and output.`);
}

function fail(msg) {
  console.error(`error: ${msg}`);
  process.exit(1);
}

// ---------------------------------------------------------------------------
// Packer
// ---------------------------------------------------------------------------

const ALWAYS_SKIP_DIRS = new Set([
  '.git', 'node_modules', 'dist', 'build', '.next', 'coverage', 'vendor',
  '__pycache__', '.venv', 'venv', 'target', '.idea', '.vscode', 'out',
  '.turbo', '.cache', 'Pods', '.gradle',
]);

const SKIP_FILES = new Set([
  'package-lock.json', 'yarn.lock', 'pnpm-lock.yaml', 'Cargo.lock',
  'Gemfile.lock', 'composer.lock', 'poetry.lock', 'Pipfile.lock',
  'flake.lock', '.DS_Store', 'Thumbs.db',
]);

const BINARY_EXTS = new Set([
  '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.bmp', '.svg',
  '.pdf', '.zip', '.tar', '.gz', '.xz', '.7z', '.mp3', '.mp4', '.wav',
  '.mov', '.avi', '.woff', '.woff2', '.ttf', '.otf', '.eot', '.exe',
  '.dll', '.so', '.dylib', '.bin', '.dat', '.db', '.sqlite', '.wasm',
  '.pyc', '.class', '.o', '.a', '.lockb',
]);

const INCLUDE_EXTS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.jsx', '.mts', '.cts',
  '.py', '.go', '.rs', '.java', '.rb', '.php', '.cs', '.cpp', '.cc',
  '.h', '.hpp', '.c', '.css', '.scss', '.sass', '.less', '.html',
  '.htm', '.json', '.jsonc', '.yaml', '.yml', '.toml', '.md', '.txt',
  '.sh', '.ps1', '.bat', '.sql', '.sol', '.vue', '.svelte', '.lua',
  '.swift', '.kt', '.kts', '.scala', '.pl', '.r', '.dart', '.ex',
  '.exs', '.erl', '.hs', '.ml', '.proto', '.graphql', '.gql',
  '.xml', '.ini', '.cfg', '.conf', '.env.example', '.dockerfile',
]);

const INCLUDE_BASENAMES = new Set([
  'Dockerfile', 'Makefile', 'Gemfile', 'Rakefile', 'Vagrantfile',
  'CMakeLists.txt', 'go.mod', 'go.sum', 'Cargo.toml', 'pyproject.toml',
  'requirements.txt', 'README', 'LICENSE', 'CHANGELOG',
]);

const MAX_FILE_BYTES = 1_000_000;

// Minimal .gitignore support: blank lines, comments, trailing-slash dirs,
// `*` wildcards, leading `/`, and `!` negation are NOT supported (a
// negated file is still skipped). Patterns are matched against the
// repo-relative path and against any path segment.
function loadGitignore(repo) {
  const patterns = [];
  try {
    const raw = fs.readFileSync(path.join(repo, '.gitignore'), 'utf8');
    for (const line of raw.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#') || t.startsWith('!')) continue;
      patterns.push(t.replace(/\/$/, ''));
    }
  } catch { /* no .gitignore: fine */ }
  return patterns;
}

function gitignoreMatch(relPosix, patterns) {
  const segments = relPosix.split('/');
  for (const pat of patterns) {
    const p = pat.replace(/^\//, '');
    if (relPosix === p) return true;
    if (segments.includes(p)) return true;
    // wildcard, e.g. *.log or build/*
    const re = new RegExp('^' + p.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$');
    if (re.test(relPosix) || segments.some((s) => re.test(s))) return true;
  }
  return false;
}

function walkRepo(repo) {
  const patterns = loadGitignore(repo);
  const files = [];
  const skipped = { dirs: 0, binary: 0, lockfile: 0, tooBig: 0, gitignore: 0, extension: 0 };
  const stack = [repo];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const rel = path.relative(repo, full).split(path.sep).join('/');
      if (e.isDirectory()) {
        if (ALWAYS_SKIP_DIRS.has(e.name) || gitignoreMatch(rel, patterns)) { skipped.dirs++; continue; }
        stack.push(full);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (SKIP_FILES.has(e.name)) { skipped.lockfile++; continue; }
        if (BINARY_EXTS.has(ext)) { skipped.binary++; continue; }
        if (gitignoreMatch(rel, patterns)) { skipped.gitignore++; continue; }
        if (!INCLUDE_EXTS.has(ext) && !INCLUDE_BASENAMES.has(e.name)) { skipped.extension++; continue; }
        let size;
        try { size = fs.statSync(full).size; } catch { continue; }
        if (size > MAX_FILE_BYTES) { skipped.tooBig++; continue; }
        files.push({ full, rel, size });
      }
    }
  }
  files.sort((a, b) => a.rel.localeCompare(b.rel));
  return { files, skipped };
}

function packFiles(repo, files) {
  const parts = [];
  let totalChars = 0;
  for (const f of files) {
    const content = fs.readFileSync(f.full, 'utf8');
    const header = `===== FILE: ${f.rel} =====\n`;
    const block = header + content + '\n';
    parts.push(block);
    totalChars += block.length;
  }
  return { text: parts.join('\n'), totalChars };
}

/** Rough token estimate used for the hard cap: ~4 chars per token. */
const approxTokens = (chars) => Math.ceil(chars / 4);

// ---------------------------------------------------------------------------
// Prompt
// ---------------------------------------------------------------------------

const TASK_FOCUS = {
  auth: 'Pay special attention to authentication and authorization: every login, session, token, API key, permission check, role gate, middleware guard, and trust boundary. Map each auth path end-to-end.',
  arch: 'Pay special attention to architecture: module boundaries, dependency graph, entry points, layering, and where responsibilities blur or duplicate.',
  security: 'Pay special attention to security: injection, secrets handling, unsafe deserialization, path traversal, SSRF, auth bypass, and any place untrusted input reaches a sensitive sink.',
};

function buildPrompt(task, packed, fileList) {
  const instruction = `You are analysing a complete software repository, supplied in full below in a single request. Do NOT assume files exist that are not listed. Cite every claim with file:line from the supplied source.

TASK FOCUS: ${TASK_FOCUS[task]}

Return STRICT JSON only, no markdown fences, no commentary outside the JSON, with exactly these top-level keys:
{
  "entry_points": [{"path": "file:line", "description": "..."}],
  "auth_paths": [{"name": "...", "flow": ["step 1", "step 2"], "files": ["file:line"], "verdict": "protected|partial|unprotected|unclear"}],
  "data_flows": [{"name": "...", "source": "file:line", "sink": "file:line", "description": "..."}],
  "architecture": {"modules": [{"name": "...", "files": ["..."], "responsibility": "..."}], "dependencies": [{"from": "...", "to": "..."}]},
  "security_findings": [{"severity": "high|medium|low|info", "title": "...", "file": "file:line", "detail": "...", "recommendation": "..."}],
  "summary": "markdown summary, max 40 lines, with the most important findings first"
}

Rules:
- If a category has nothing found in the supplied source, use an empty array, never invent entries.
- Prefer precision over coverage: a short verified list beats a long guessed one.
- "summary" is the only free-text markdown field; everything else is structured.

REPOSITORY (${fileList.length} files):
${packed}`;
  return instruction;
}

// ---------------------------------------------------------------------------
// Savant client
// ---------------------------------------------------------------------------

function costUsd(usage) {
  const prompt = usage.prompt_tokens ?? 0;
  const cached = usage.cached_tokens ?? 0;
  const completion = usage.completion_tokens ?? 0;
  const uncached = Math.max(0, prompt - cached);
  return (uncached * PRICE_INPUT_PER_M + cached * PRICE_CACHED_PER_M + completion * PRICE_OUTPUT_PER_M) / 1_000_000;
}

async function callSavant({ prompt, effort, maxTokens, apiKey }) {
  const started = Date.now();
  const res = await fetch(API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
    body: JSON.stringify({
      model: MODEL,
      messages: [
        { role: 'system', content: 'You are a precise repository analyst. Return strict JSON only.' },
        { role: 'user', content: prompt },
      ],
      reasoning_effort: effort,
      max_tokens: maxTokens,
      stream: true,
      stream_options: { include_usage: true },
    }),
  });
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`Savant API HTTP ${res.status}: ${body.slice(0, 500)}`);
  }
  // Streaming SSE: satu respons 920k-token bisa berjalan > 5 menit; fetch non-stream
  // kena bodyTimeout undici (300 detik) dan berakhir "fetch failed".
  let ttftMs = null;
  let content = '';
  let finishReason = null;
  let usageData = null;
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (ttftMs === null) ttftMs = Date.now() - started;
    buf += dec.decode(value, { stream: true });
    const lines = buf.split('\n');
    buf = lines.pop() ?? '';
    for (const line of lines) {
      const s = line.trim();
      if (!s.startsWith('data:')) continue;
      const payload = s.slice(5).trim();
      if (!payload || payload === '[DONE]') continue;
      let j;
      try { j = JSON.parse(payload); } catch { continue; }
      const ch = j.choices?.[0];
      if (ch) {
        if (ch.delta?.content) content += ch.delta.content;
        if (ch.finish_reason) finishReason = ch.finish_reason;
      }
      if (j.usage) usageData = j.usage;
    }
  }
  const totalMs = Date.now() - started;
  if (!content) throw new Error(`Savant response had no content (finish_reason: ${finishReason ?? 'unknown'})`);
  const u = usageData ?? {};
  const usage = {
    prompt_tokens: u.prompt_tokens ?? null,
    completion_tokens: u.completion_tokens ?? null,
    total_tokens: u.total_tokens ?? null,
    reasoning_tokens: u.completion_tokens_details?.reasoning_tokens ?? null,
    cached_tokens: u.prompt_tokens_details?.cached_tokens ?? null,
  };
  return { content, finishReason, usage, ttftMs: ttftMs ?? 0, totalMs };
}

// ---------------------------------------------------------------------------
// Mock (canned response, no API call, clearly labelled)
// ---------------------------------------------------------------------------

function mockResult(packedFiles, task) {
  const entry = packedFiles.find((f) => /package\.json$/.test(f.rel)) ?? packedFiles[0];
  return {
    entry_points: entry ? [{ path: entry.rel, description: 'MOCK: first packed file, not a verified entry point.' }] : [],
    auth_paths: [],
    data_flows: [],
    architecture: {
      modules: [{ name: 'mock-module', files: packedFiles.slice(0, 5).map((f) => f.rel), responsibility: 'MOCK: placeholder module listing, not a real analysis.' }],
      dependencies: [],
    },
    security_findings: [{
      severity: 'info', title: 'MOCK RESULT', file: 'n/a',
      detail: 'This is a canned mock response used to test the pipeline without calling the Savant API. No real findings are present.',
      recommendation: 'Run a real Savant request to get real findings.',
    }],
    summary: `## Mock report (${task})\n\nThis report was generated with \`--mock\`. It exercises the packer, JSON validation, markdown and HTML report generation, and usage accounting, but **contains no real Savant analysis**. Run without \`--mock\` (with \`SUBQ_API_KEY\` set) for real results.`,
  };
}

// ---------------------------------------------------------------------------
// Report generation
// ---------------------------------------------------------------------------

function esc(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function resultToMarkdown(result, meta) {
  const lines = [];
  lines.push(`# Repo X-Ray — ${esc(meta.repoName)}`);
  lines.push('');
  lines.push(`- Task: \`${meta.task}\` · Mode: \`${meta.mode}\` · Model: \`${MODEL}\``);
  lines.push(`- Packed files: ${meta.packedFiles} · Approx prompt tokens: ${meta.approxPromptTokens.toLocaleString()} / ${WINDOW_TOKENS.toLocaleString()}`);
  if (meta.usage?.prompt_tokens != null) {
    lines.push(`- Actual tokens: prompt ${meta.usage.prompt_tokens}, completion ${meta.usage.completion_tokens}, reasoning ${meta.usage.reasoning_tokens ?? 'n/a'}, cached ${meta.usage.cached_tokens ?? 0}`);
    lines.push(`- Cost: $${meta.costUsd?.toFixed(4) ?? '?'} · TTFT: ${meta.ttftMs} ms · Total: ${meta.totalMs} ms`);
  }
  lines.push('');
  lines.push(result.summary ?? '_No summary returned._');
  lines.push('');
  lines.push('## Auth paths');
  lines.push('');
  for (const a of result.auth_paths ?? []) {
    lines.push(`- **${a.name}** [${a.verdict}] — ${(a.files ?? []).join(', ')}`);
    for (const s of a.flow ?? []) lines.push(`  - ${s}`);
  }
  if (!(result.auth_paths ?? []).length) lines.push('_None found in the supplied source._');
  lines.push('');
  lines.push('## Security findings');
  lines.push('');
  for (const f of result.security_findings ?? []) {
    lines.push(`- **[${f.severity}] ${f.title}** (${f.file}) — ${f.detail} Recommendation: ${f.recommendation}`);
  }
  if (!(result.security_findings ?? []).length) lines.push('_None found._');
  lines.push('');
  lines.push('## Entry points');
  lines.push('');
  for (const e of result.entry_points ?? []) lines.push(`- \`${e.path}\` — ${e.description}`);
  lines.push('');
  return lines.join('\n');
}

function resultToHtml(result, meta) {
  const rows = (result.auth_paths ?? []).map((a) => `<tr><td>${esc(a.name)}</td><td>${esc(a.verdict)}</td><td>${esc((a.files ?? []).join(', '))}</td><td>${esc((a.flow ?? []).join(' → '))}</td></tr>`).join('\n');
  const findings = (result.security_findings ?? []).map((f) => `<li><strong>[${esc(f.severity)}] ${esc(f.title)}</strong> <code>${esc(f.file)}</code><br>${esc(f.detail)}<br><em>Recommendation: ${esc(f.recommendation)}</em></li>`).join('\n');
  const entries = (result.entry_points ?? []).map((e) => `<li><code>${esc(e.path)}</code> — ${esc(e.description)}</li>`).join('\n');
  const modules = (result.architecture?.modules ?? []).map((m) => `<li><strong>${esc(m.name)}</strong> — ${esc(m.responsibility)} <code>${esc((m.files ?? []).join(', '))}</code></li>`).join('\n');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><title>Repo X-Ray — ${esc(meta.repoName)}</title>
<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;line-height:1.5}table{border-collapse:collapse;width:100%}th,td{border:1px solid #ccc;padding:.4rem;text-align:left;vertical-align:top}code{background:#f0f0f0;padding:.1rem .3rem}.badge{display:inline-block;background:#eee;border-radius:4px;padding:.1rem .5rem}</style>
</head><body>
<h1>Repo X-Ray — ${esc(meta.repoName)}</h1>
<p><span class="badge">task: ${esc(meta.task)}</span> <span class="badge">mode: ${esc(meta.mode)}</span> <span class="badge">model: ${esc(MODEL)}</span></p>
<p>Packed files: ${meta.packedFiles} · Approx prompt tokens: ${meta.approxPromptTokens.toLocaleString()} / ${WINDOW_TOKENS.toLocaleString()}${meta.usage?.prompt_tokens != null ? ` · Actual prompt tokens: ${meta.usage.prompt_tokens} · Completion: ${meta.usage.completion_tokens} · Reasoning: ${meta.usage.reasoning_tokens ?? 'n/a'} · Cached: ${meta.usage.cached_tokens ?? 0} · Cost: $${meta.costUsd?.toFixed(4) ?? '?'}` : ''}</p>
<h2>Summary</h2><pre>${esc(result.summary ?? '')}</pre>
<h2>Auth paths</h2><table><tr><th>Name</th><th>Verdict</th><th>Files</th><th>Flow</th></tr>${rows || '<tr><td colspan="4">None found in the supplied source.</td></tr>'}</table>
<h2>Security findings</h2><ul>${findings || '<li>None found.</li>'}</ul>
<h2>Entry points</h2><ul>${entries || '<li>None found.</li>'}</ul>
<h2>Architecture</h2><ul>${modules || '<li>None found.</li>'}</ul>
<p><small>Generated by savant-repo-xray. ${meta.mode === 'mock' ? 'MOCK RESULT — no real Savant analysis.' : ''}</small></p>
</body></html>
`;
}

function validateResult(obj) {
  const required = ['entry_points', 'auth_paths', 'data_flows', 'architecture', 'security_findings', 'summary'];
  for (const k of required) if (!(k in obj)) throw new Error(`result JSON missing required key: ${k}`);
  if (!Array.isArray(obj.entry_points) || !Array.isArray(obj.auth_paths) || !Array.isArray(obj.data_flows) || !Array.isArray(obj.security_findings)) {
    throw new Error('result JSON: entry_points/auth_paths/data_flows/security_findings must be arrays');
  }
  if (typeof obj.summary !== 'string') throw new Error('result JSON: summary must be a string');
  return obj;
}

function parseJsonStrict(content) {
  const trimmed = content.trim();
  const fenced = trimmed.match(/^```(?:json)?\s*\n([\s\S]*?)\n```$/);
  return JSON.parse(fenced ? fenced[1] : trimmed);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const repo = args.repo;
  if (!fs.existsSync(repo) || !fs.statSync(repo).isDirectory()) fail(`repo path is not a directory: ${repo}`);
  const mode = args.dryRun ? 'dry-run' : args.mock ? 'mock' : 'live';
  const outDir = path.resolve(args.out);
  fs.mkdirSync(outDir, { recursive: true });

  // 1. Pack
  const { files, skipped } = walkRepo(repo);
  const { text: packed, totalChars } = packFiles(repo, files);
  const prompt = buildPrompt(args.task, packed, files);
  const promptChars = prompt.length;
  const approxPromptTokens = approxTokens(promptChars);
  const budget = WINDOW_TOKENS - args.maxTokens;
  const fits = approxPromptTokens <= budget;

  console.log(`repo:            ${repo}`);
  console.log(`packed files:    ${files.length}`);
  console.log(`packed chars:    ${totalChars.toLocaleString()} (prompt chars: ${promptChars.toLocaleString()})`);
  console.log(`approx tokens:   ${approxPromptTokens.toLocaleString()} prompt / ${WINDOW_TOKENS.toLocaleString()} window`);
  console.log(`reserved output: ${args.maxTokens.toLocaleString()} tokens (max_tokens)`);
  console.log(`budget:          prompt must be <= ${budget.toLocaleString()} tokens — ${fits ? 'FITS' : 'OVER CAP'}`);
  console.log(`skipped:         ${JSON.stringify(skipped)}`);

  // Hard cap: fail loudly, never silently truncate.
  if (!fits) {
    const usage = { mode, task: args.task, model: MODEL, window_tokens: WINDOW_TOKENS, max_tokens: args.maxTokens, packed_files: files.length, packed_chars: totalChars, prompt_chars: promptChars, approx_prompt_tokens: approxPromptTokens, budget_tokens: budget, fits: false, error: 'OVER_CAP' };
    fs.writeFileSync(path.join(outDir, 'usage.json'), JSON.stringify(usage, null, 2));
    fail(`OVER CAP: prompt is ~${approxPromptTokens.toLocaleString()} tokens, budget is ${budget.toLocaleString()} (window ${WINDOW_TOKENS.toLocaleString()} minus reserved output ${args.maxTokens.toLocaleString()}). Reduce the repo, raise nothing silently, or split the analysis into separate repos. Counts saved to ${path.join(outDir, 'usage.json')}`);
  }

  fs.writeFileSync(path.join(outDir, 'pack.txt'), packed);
  fs.writeFileSync(path.join(outDir, 'prompt.txt'), prompt);
  fs.writeFileSync(path.join(outDir, 'prompt-preview.txt'), prompt.slice(0, 4000));

  if (args.dryRun) {
    const estCost = ((approxPromptTokens * PRICE_INPUT_PER_M) / 1_000_000).toFixed(4);
    const usage = { mode, task: args.task, model: MODEL, window_tokens: WINDOW_TOKENS, max_tokens: args.maxTokens, packed_files: files.length, packed_chars: totalChars, prompt_chars: promptChars, approx_prompt_tokens: approxPromptTokens, budget_tokens: budget, fits: true, estimated_input_cost_usd_at_approx_tokens: Number(estCost), note: 'dry-run: no API call made; token count is chars/4 estimate, actual usage comes from the API response' };
    fs.writeFileSync(path.join(outDir, 'usage.json'), JSON.stringify(usage, null, 2));
    console.log(`dry-run only:    no API call. Estimated input cost at approx tokens: $${estCost} (output/reasoning extra).`);
    console.log(`wrote:           ${outDir}/pack.txt, prompt.txt, prompt-preview.txt, usage.json`);
    return;
  }

  // 2. Get a response: mock or live Savant
  let content; let usageApi = null; let ttftMs = null; let totalMs = null; let finishReason = null;
  if (args.mock) {
    const mock = mockResult(files, args.task);
    content = JSON.stringify(mock, null, 2);
    finishReason = 'mock';
    ttftMs = 0; totalMs = 0;
    usageApi = { prompt_tokens: approxPromptTokens, completion_tokens: 0, total_tokens: approxPromptTokens, reasoning_tokens: 0, cached_tokens: 0, note: 'mock: token counts are the chars/4 estimate, not API usage' };
  } else {
    const apiKey = process.env.SUBQ_API_KEY;
    if (!apiKey) fail('SUBQ_API_KEY is not set. Export it (never paste it in chat or commit it) or use --dry-run / --mock.');
    console.log(`calling Savant:  ${MODEL} (effort=${args.effort}, max_tokens=${args.maxTokens}) — this can take ~45s to first token at large context...`);
    const res = await callSavant({ prompt, effort: args.effort, maxTokens: args.maxTokens, apiKey });
    content = res.content; usageApi = res.usage; ttftMs = res.ttftMs; totalMs = res.totalMs; finishReason = res.finishReason;
    console.log(`savant done:     finish_reason=${finishReason}, TTFT=${ttftMs} ms, total=${totalMs} ms`);
    console.log(`usage:           prompt=${usageApi.prompt_tokens}, completion=${usageApi.completion_tokens}, reasoning=${usageApi.reasoning_tokens ?? 'n/a'}, cached=${usageApi.cached_tokens ?? 0}`);
  }

  // 3. Validate + save everything
  fs.writeFileSync(path.join(outDir, 'raw-response.txt'), content);
  let result;
  try {
    result = validateResult(parseJsonStrict(content));
  } catch (e) {
    const usage = { mode, task: args.task, model: MODEL, window_tokens: WINDOW_TOKENS, max_tokens: args.maxTokens, packed_files: files.length, packed_chars: totalChars, prompt_chars: promptChars, approx_prompt_tokens: approxPromptTokens, usage: usageApi, ttft_ms: ttftMs, total_ms: totalMs, finish_reason: finishReason, error: `INVALID_JSON: ${e.message}` };
    fs.writeFileSync(path.join(outDir, 'usage.json'), JSON.stringify(usage, null, 2));
    fail(`Savant response was not valid strict JSON: ${e.message}. Raw response saved to ${path.join(outDir, 'raw-response.txt')}`);
  }
  const cost = usageApi ? costUsd(usageApi) : 0;
  const meta = { repoName: path.basename(repo), task: args.task, mode, packedFiles: files.length, approxPromptTokens, usage: usageApi, costUsd: cost, ttftMs, totalMs };
  fs.writeFileSync(path.join(outDir, 'result.json'), JSON.stringify(result, null, 2));
  fs.writeFileSync(path.join(outDir, 'report.md'), resultToMarkdown(result, meta));
  fs.writeFileSync(path.join(outDir, 'report.html'), resultToHtml(result, meta));
  const usage = { mode, task: args.task, model: MODEL, effort: args.effort, window_tokens: WINDOW_TOKENS, max_tokens: args.maxTokens, packed_files: files.length, packed_chars: totalChars, prompt_chars: promptChars, approx_prompt_tokens: approxPromptTokens, budget_tokens: budget, fits: true, usage: usageApi, cost_usd: Number(cost.toFixed(6)), ttft_ms: ttftMs, total_ms: totalMs, finish_reason: finishReason };
  fs.writeFileSync(path.join(outDir, 'usage.json'), JSON.stringify(usage, null, 2));
  console.log(`cost:            $${cost.toFixed(4)} (input $0.10/1M, cached $0.01/1M, output $0.50/1M)`);
  console.log(`wrote:           ${outDir}/result.json, report.md, report.html, raw-response.txt, usage.json`);
}

main().catch((e) => { console.error(`error: ${e.message}`); process.exit(1); });
