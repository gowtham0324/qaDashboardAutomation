const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');
const { exec, execFile, spawn } = require('child_process');
const PDFDocument = require('pdfkit');
const { PassThrough } = require('stream');
const yaml = require('js-yaml');
const os = require('os');
const crypto = require('crypto');
const { EventEmitter } = require('events');

// ---------------------------------------------------------------------------
// Lightweight .env loader (avoids adding a dotenv dependency). Reads KEY=VALUE
// pairs from a .env file in the project root, without overriding variables
// that are already set in the real environment.
// ---------------------------------------------------------------------------
function loadEnvFile() {
  const envPath = path.join(__dirname, '.env');
  if (!fs.existsSync(envPath)) return;
  const content = fs.readFileSync(envPath, 'utf8');
  content.split(/\r?\n/).forEach((line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) return;
    const eqIndex = trimmed.indexOf('=');
    if (eqIndex === -1) return;
    const key = trimmed.slice(0, eqIndex).trim();
    let value = trimmed.slice(eqIndex + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  });
}
loadEnvFile();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '10mb' }));

// ---------------------------------------------------------------------------
// Security hardening. This dashboard handles CI/CD credentials (GitHub PATs,
// Jenkins tokens, GitLab tokens) submitted from its own UI, so it has no
// need to accept cross-origin API calls from other websites. CORS is locked
// down to same-origin only (browsers will refuse to let other pages read the
// responses), and a few defensive headers are set on every response.
// ---------------------------------------------------------------------------
app.use(cors({ origin: false }));
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  next();
});

// Secret redaction "firewall": scans any text before it leaves the process
// (JSON responses and streamed log lines) and masks credential-shaped values,
// independent of which route or pipeline runner produced it.
const REDACTED = '***REDACTED***';
const GENERIC_SECRET_PATTERNS = [
  /Bearer\s+[A-Za-z0-9._~+/=-]{8,}/gi,
  /Basic\s+[A-Za-z0-9+/=]{8,}/gi,
  /ghp_[A-Za-z0-9]{20,}/g,
  /gho_[A-Za-z0-9]{20,}/g,
  /github_pat_[A-Za-z0-9_]{20,}/g,
  /glpat-[A-Za-z0-9_-]{10,}/g,
  /sk-[A-Za-z0-9]{20,}/g
];

function redactSecrets(text, extraSecrets = []) {
  if (typeof text !== 'string' || !text) return text;
  let result = text;
  extraSecrets.forEach((secret) => {
    if (typeof secret === 'string' && secret.trim().length >= 4) {
      result = result.split(secret).join(REDACTED);
    }
  });
  GENERIC_SECRET_PATTERNS.forEach((pattern) => {
    result = result.replace(pattern, REDACTED);
  });
  return result;
}

function redactSecretsDeep(value, extraSecrets) {
  if (typeof value === 'string') return redactSecrets(value, extraSecrets);
  if (Array.isArray(value)) return value.map((item) => redactSecretsDeep(item, extraSecrets));
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value)) {
      out[key] = redactSecretsDeep(value[key], extraSecrets);
    }
    return out;
  }
  return value;
}

function collectRequestSecrets(req) {
  const secrets = [];
  const body = (req && req.body) || {};
  ['githubToken', 'jenkinsToken', 'gitlabToken', 'jenkinsUser', 'authToken', 'repoAccessToken'].forEach((key) => {
    if (typeof body[key] === 'string' && body[key].trim()) {
      secrets.push(body[key].trim());
    }
  });
  if (process.env.OPENAI_API_KEY) {
    secrets.push(process.env.OPENAI_API_KEY);
  }
  return secrets;
}

// Wrap res.json so every JSON response is swept for secrets before it is
// sent, regardless of which route produced it (defense-in-depth on top of
// the credential-handling code below).
app.use((req, res, next) => {
  const secrets = collectRequestSecrets(req);
  const originalJson = res.json.bind(res);
  res.json = (body) => originalJson(redactSecretsDeep(body, secrets));
  next();
});

app.use(express.static(path.join(__dirname, 'public')));

const REPO_ROOT = path.join(__dirname, 'repos');
if (!fs.existsSync(REPO_ROOT)) {
  fs.mkdirSync(REPO_ROOT, { recursive: true });
}

function safeRepoName(repoUrl) {
  const name = repoUrl.replace(/^(https?:\/\/|git@|ssh:\/\/)/, '').replace(/[:\/]/g, '_').replace(/\.git$/, '');
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
}

function buildCloneUrl(repoUrl, accessToken) {
  if (!accessToken || typeof accessToken !== 'string') {
    return repoUrl;
  }

  const token = accessToken.trim();
  if (!token) return repoUrl;

  const trimmed = typeof repoUrl === 'string' ? repoUrl.trim() : '';
  if (!trimmed) return trimmed;

  if (/^https?:\/\//i.test(trimmed) || /^ssh:\/\//i.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      const host = url.hostname.toLowerCase();
      if (url.username || url.password) {
        return trimmed;
      }
      if (host.includes('gitlab')) {
        url.username = 'oauth2';
        url.password = token;
        return url.toString();
      }
      if (host.includes('github')) {
        url.username = token;
        url.password = '';
        return url.toString();
      }
      return trimmed;
    } catch (error) {
      // Fall through to the SSH pattern below.
    }
  }

  const sshMatch = trimmed.match(/^git@([^:]+):(.+)$/);
  if (sshMatch) {
    const host = sshMatch[1].toLowerCase();
    const projectPath = sshMatch[2].replace(/^\/+/, '');
    if (host.includes('gitlab')) {
      return `https://oauth2:${token}@${sshMatch[1]}/${projectPath}`;
    }
    if (host.includes('github')) {
      return `https://${token}@${sshMatch[1]}/${projectPath}`;
    }
  }

  return trimmed;
}

function getRepoPath(repoName) {
  return path.join(REPO_ROOT, repoName);
}

async function cleanupOldRepos(maxRepos = 3) {
  const entries = fs.readdirSync(REPO_ROOT, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const fullPath = path.join(REPO_ROOT, entry.name);
      const stats = fs.statSync(fullPath);
      return { name: entry.name, path: fullPath, mtime: stats.mtimeMs };
    })
    .sort((a, b) => a.mtime - b.mtime);

  while (entries.length > maxRepos) {
    const oldest = entries.shift();
    if (oldest) {
      await fs.promises.rm(oldest.path, { recursive: true, force: true });
    }
  }
}
function listDirectory(dir, depth = 2) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  const result = [];

  for (const entry of entries) {
    if (entry.name.startsWith('.') || ['node_modules','dist','build'].includes(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      result.push({
        name: entry.name,
        type: 'directory',
        children: depth > 0 ? listDirectory(fullPath, depth - 1) : []
      });
    } else {
      result.push({ name: entry.name, type: 'file' });
    }
  }
  return result.sort((a, b) => {
    if (a.type === b.type) return 0;
    return a.type === 'directory' ? -1 : 1;
  });
}


function detectFramework(repoPath) {
  const packageJsonPath = path.join(repoPath, 'package.json');
  let packageJson = {};
  if (fs.existsSync(packageJsonPath)) {
    try {
      packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf-8'));
    } catch (err) {
      console.warn('Invalid package.json', err.message);
    }
  }

  const dependencies = Object.assign({}, packageJson.dependencies, packageJson.devDependencies, packageJson.peerDependencies);
  const keys = Object.keys(dependencies || {});
  const files = fs.readdirSync(repoPath).map((name) => name.toLowerCase());
  const hasFile = (name) => files.includes(name.toLowerCase());

  if (keys.some((dep) => dep.includes('playwright')) || hasFile('playwright.config.js') || hasFile('playwright.config.ts')) {
    return 'Playwright';
  }
  if (keys.some((dep) => dep.includes('cypress')) || hasFile('cypress.config.js') || hasFile('cypress.config.ts') || hasFile('cypress.json')) {
    return 'Cypress';
  }
  if (keys.some((dep) => dep.includes('selenium-webdriver')) || keys.some((dep) => dep.includes('webdriverio')) || keys.some((dep) => dep.includes('selenium'))) {
    return 'Selenium';
  }
  if (keys.some((dep) => dep.includes('jest')) || hasFile('jest.config.js') || hasFile('jest.config.ts')) {
    return 'Jest';
  }
  if (keys.some((dep) => dep.includes('mocha')) || keys.some((dep) => dep.includes('chai'))) {
    return 'Mocha';
  }
  return 'Unknown';
}

function detectReports(repoPath) {
  const reportFiles = [];
  const candidates = [
    'allure-results',
    'allure-report',
    'test-results.xml',
    'junit.xml',
    'results.xml',
    'mochawesome-report',
    'playwright-report',
    'cypress/results',
  ];

  function scanDir(dir) {
    if (!fs.existsSync(dir)) return;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        scanDir(fullPath);
      } else {
        const relative = path.relative(repoPath, fullPath);
        if (['junit.xml', 'test-results.xml', 'results.xml'].includes(entry.name.toLowerCase()) || relative.toLowerCase().includes('allure') || relative.toLowerCase().includes('mocha')) {
          reportFiles.push(relative);
        }
      }
    }
  }

  for (const candidate of candidates) {
    const target = path.join(repoPath, candidate);
    if (fs.existsSync(target)) {
      if (fs.statSync(target).isDirectory()) {
        scanDir(target);
      } else {
        reportFiles.push(candidate);
      }
    }
  }

  return [...new Set(reportFiles)];
}

function listWorkflowFiles(repoPath) {
  const workflowFiles = new Set();
  const rootEntries = fs.readdirSync(repoPath, { withFileTypes: true });

  const addIfWorkflow = (relativePath) => {
    const normalized = relativePath.toLowerCase();
    if (/jenkinsfile$/i.test(normalized)
      || /testng\.xml$/i.test(normalized)
      || /^\.github\/workflows\/.*\.ya?ml$/i.test(normalized)
      || /^\.gitlab-ci\.ya?ml$/i.test(normalized)
      || /^\.circleci\/config\.ya?ml$/i.test(normalized)
      || /(^|[\/])azure-pipelines\.ya?ml$/i.test(normalized)
      || /(^|[\/])bitbucket-pipelines\.ya?ml$/i.test(normalized)
      || /(^|[\/])(pipeline|ci)\/.*\.ya?ml$/i.test(normalized)) {
      workflowFiles.add(relativePath);
    }
  };

  for (const entry of rootEntries) {
    const entryPath = path.join(repoPath, entry.name);
    if (entry.isFile()) {
      addIfWorkflow(entry.name);
    }
    if (entry.isDirectory()) {
      const lowerName = entry.name.toLowerCase();
      if (['.github', '.circleci', 'ci', 'pipeline', 'workflows'].includes(lowerName)) {
        const scanDir = (dir, prefix = '') => {
          if (!fs.existsSync(dir)) return;
          for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
            const childPath = path.join(dir, child.name);
            const relative = prefix ? `${prefix}/${child.name}` : child.name;
            if (child.isFile()) {
              addIfWorkflow(relative);
            } else if (child.isDirectory() && prefix.split('/').length < 4) {
              scanDir(childPath, relative);
            }
          }
        };
        scanDir(entryPath, entry.name);
      }
    }
  }

  const githubWorkflowDir = path.join(repoPath, '.github', 'workflows');
  if (fs.existsSync(githubWorkflowDir)) {
    const scanWorkflow = (dir, prefix = '.github/workflows') => {
      for (const child of fs.readdirSync(dir, { withFileTypes: true })) {
        const childPath = path.join(dir, child.name);
        const relative = `${prefix}/${child.name}`;
        if (child.isFile() && /\.ya?ml$/i.test(child.name)) {
          addIfWorkflow(relative);
        } else if (child.isDirectory()) {
          scanWorkflow(childPath, relative);
        }
      }
    };
    scanWorkflow(githubWorkflowDir);
  }

  return Array.from(workflowFiles);
}

function getCompatibleWorkflowFiles(repoPath, provider) {
  const workflowFiles = listWorkflowFiles(repoPath);

  if (provider === 'jenkins') {
    return workflowFiles.filter((file) => isJenkinsPipelineFile(file));
  }

  if (provider === 'gitlab') {
    return workflowFiles.filter((file) => /^\.gitlab-ci\.ya?ml$/i.test(file));
  }

  const githubWorkflowFiles = workflowFiles.filter((file) => /^\.github\/workflows\/.*\.ya?ml$/i.test(file));
  if (provider === 'github') {
    return githubWorkflowFiles;
  }

  return githubWorkflowFiles;
}

function getWorkflowFilePath(repoPath, workflowFile) {
  if (workflowFile.startsWith('.github/')) {
    return path.join(repoPath, workflowFile);
  }
  return path.join(repoPath, '.github', 'workflows', workflowFile);
}

function getWorkflowTriggerSection(workflow) {
  if (!workflow || typeof workflow !== 'object') {
    return undefined;
  }
  if (Object.prototype.hasOwnProperty.call(workflow, 'on')) {
    return workflow.on;
  }
  if (Object.prototype.hasOwnProperty.call(workflow, true)) {
    return workflow[true];
  }
  if (Object.prototype.hasOwnProperty.call(workflow, 'true')) {
    return workflow.true;
  }
  return undefined;
}

function isJenkinsPipelineFile(workflowFile) {
  return /(^|[\\/])Jenkinsfile$/i.test(workflowFile) || /Jenkinsfile$/i.test(path.basename(workflowFile));
}

function parseWorkflowCommands(repoPath, workflowFile) {
  try {
    const workflowPath = getWorkflowFilePath(repoPath, workflowFile);
    const content = fs.readFileSync(workflowPath, 'utf8');
    const docs = yaml.loadAll(content);
    const workflow = Array.isArray(docs) ? docs[0] : docs;
    if (!workflow || !workflow.jobs) {
      return [];
    }

    const steps = [];
    for (const jobKey of Object.keys(workflow.jobs)) {
      const job = workflow.jobs[jobKey];
      if (!job || !Array.isArray(job.steps)) {
        continue;
      }
      for (const step of job.steps) {
        if (step && typeof step.run === 'string') {
          const name = typeof step.name === 'string' && step.name.trim() ? step.name.trim() : step.run.trim().split('\n')[0];
          steps.push({
            name,
            command: step.run.trim()
          });
        }
      }
      if (steps.length) {
        break;
      }
    }
    return steps;
  } catch (err) {
    return [];
  }
}

function getWorkflowDispatchInfo(repoPath, workflowFile) {
  try {
    const workflowPath = getWorkflowFilePath(repoPath, workflowFile);
    const content = fs.readFileSync(workflowPath, 'utf8');
    const docs = yaml.loadAll(content);
    const workflow = Array.isArray(docs) ? docs[0] : docs;
    const triggerSection = getWorkflowTriggerSection(workflow);
    if (typeof triggerSection === 'undefined') {
      return { supported: false, reason: 'No workflow trigger section found.' };
    }

    const on = triggerSection;
    if (typeof on === 'string') {
      if (on === 'workflow_dispatch') {
        return { supported: true, type: 'workflow_dispatch' };
      }
      if (on === 'repository_dispatch') {
        return { supported: true, type: 'repository_dispatch', eventType: 'qa_automation_dashboard' };
      }
      return { supported: false, reason: `Workflow trigger uses '${on}', not workflow_dispatch or repository_dispatch.` };
    }

    if (Array.isArray(on)) {
      if (on.includes('workflow_dispatch')) {
        return { supported: true, type: 'workflow_dispatch' };
      }
      if (on.includes('repository_dispatch')) {
        return { supported: true, type: 'repository_dispatch', eventType: 'qa_automation_dashboard' };
      }
      return { supported: false, reason: 'Workflow trigger array does not include workflow_dispatch or repository_dispatch.' };
    }

    if (typeof on === 'object') {
      if (Object.prototype.hasOwnProperty.call(on, 'workflow_dispatch')) {
        return { supported: true, type: 'workflow_dispatch' };
      }
      if (Object.prototype.hasOwnProperty.call(on, 'repository_dispatch')) {
        const dispatchConfig = on.repository_dispatch;
        let eventType = 'qa_automation_dashboard';
        if (dispatchConfig && typeof dispatchConfig === 'object' && Array.isArray(dispatchConfig.types) && dispatchConfig.types.length) {
          eventType = dispatchConfig.types[0];
        }
        return { supported: true, type: 'repository_dispatch', eventType };
      }
      return { supported: false, reason: 'Workflow trigger object does not include workflow_dispatch or repository_dispatch.' };
    }

    return { supported: false, reason: 'Unsupported workflow trigger format.' };
  } catch (err) {
    return { supported: false, reason: `Unable to parse workflow YAML: ${err.message}` };
  }
}

function workflowSupportsDispatch(repoPath, workflowFile) {
  const info = getWorkflowDispatchInfo(repoPath, workflowFile);
  return info.supported;
}

function buildCommandForWorkflow(repoPath, workflowFile) {
  const steps = parseWorkflowCommands(repoPath, workflowFile);
  if (steps.length) {
    return steps.map((step) => {
      const safeLabel = step.name.replace(/"/g, '\\"');
      return `echo "::stage::${safeLabel}"\n${step.command}`;
    }).join('\n\n');
  }
  return 'npm install --no-audit --no-fund && npm test';
}

function hasShell(commandName) {
  return new Promise((resolve) => {
    exec(`${commandName} --version`, (err) => resolve(!err));
  });
}

async function getLocalShellCommand() {
  if (await hasShell('bash')) {
    return { command: 'bash', args: ['-lc'] };
  }
  if (await hasShell('sh')) {
    return { command: 'sh', args: ['-lc'] };
  }
  return null;
}

async function executeWorkflowLocally(repoPath, workflowFile, onLog) {
  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    throw new Error('Repository not found. Run scan first.');
  }

  const workflowFiles = listWorkflowFiles(absoluteRepoPath);
  if (!workflowFiles.length) {
    throw new Error('No workflow files found in repository.');
  }

  const selectedFile = workflowFile && workflowFiles.includes(workflowFile) ? workflowFile : workflowFiles[0];
  const buildCommand = buildCommandForWorkflow(absoluteRepoPath, selectedFile);
  const shell = await getLocalShellCommand();
  const fallbackCommand = `npm install --no-audit --no-fund && npm test`;
  const commandToRun = shell ? buildCommand : fallbackCommand;
  const shellInfo = shell || (process.platform === 'win32'
    ? { command: 'cmd', args: ['/d', '/s', '/c'] }
    : { command: 'sh', args: ['-lc'] });

  const logs = [];
  const emitLog = typeof onLog === 'function'
    ? (line) => {
      const value = redactSecrets(String(line), OPENAI_API_KEY ? [OPENAI_API_KEY] : []);
      logs.push(value);
      onLog(value);
    }
    : (line) => logs.push(redactSecrets(String(line), OPENAI_API_KEY ? [OPENAI_API_KEY] : []));

  emitLog(`Starting build with workflow ${selectedFile}`);
  if (!shell) {
    emitLog('No bash-compatible shell was found. Falling back to a generic repository test command.');
  }
  emitLog(`Executing: ${commandToRun}`);

  const result = await new Promise((resolve, reject) => {
    const child = spawn(shellInfo.command, [...shellInfo.args, commandToRun], {
      cwd: absoluteRepoPath,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    });

    child.stdout.on('data', (chunk) => emitLog(chunk.toString()));
    child.stderr.on('data', (chunk) => emitLog(chunk.toString()));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, workflowFile: selectedFile });
    });
  });

  const artifacts = collectArtifacts(absoluteRepoPath);
  return { ...result, artifacts, logs };
}

function hasDocker() {
  return new Promise((resolve) => {
    exec('docker --version', (err) => resolve(!err));
  });
}

function collectArtifacts(repoPath) {
  const artifacts = [];
  const candidates = ['artifacts', 'dist', 'build', 'coverage', 'reports', 'allure-report', 'test-results.xml', 'junit.xml'];

  for (const candidate of candidates) {
    const target = path.join(repoPath, candidate);
    if (!fs.existsSync(target)) {
      continue;
    }
    if (fs.statSync(target).isDirectory()) {
      const entries = fs.readdirSync(target, { withFileTypes: true });
      for (const entry of entries) {
        artifacts.push(path.relative(repoPath, path.join(target, entry.name)));
      }
    } else {
      artifacts.push(candidate);
    }
  }
  return [...new Set(artifacts)];
}

// ---------------------------------------------------------------------------
// AI-powered log analysis (OpenAI-compatible Chat Completions API). Requires
// OPENAI_API_KEY to be set; falls back to a clear error otherwise so the rest
// of the dashboard keeps working without an API key configured.
// ---------------------------------------------------------------------------
const OPENAI_API_KEY = process.env.OPENAI_API_KEY;
const OPENAI_MODEL = process.env.OPENAI_MODEL || 'gpt-4o-mini';
const OPENAI_BASE_URL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
const MAX_LOG_CHARS = 12000;
const AI_REQUEST_TIMEOUT_MS = Number(process.env.AI_REQUEST_TIMEOUT_MS) || 30000;

function isAiConfigured() {
  return Boolean(OPENAI_API_KEY);
}

// Shared OpenAI-compatible chat completions call with a hard timeout (so a
// hung provider can never wedge a run forever) and a short retry-with-backoff
// on transient failures (429 / 5xx / network errors), used by both the
// one-shot log summarizer and the multi-step agent loop.
async function callOpenAIChat(body, { retries = 1 } = {}) {
  let lastError;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), AI_REQUEST_TIMEOUT_MS);
    try {
      const response = await fetch(`${OPENAI_BASE_URL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OPENAI_API_KEY}` },
        body: JSON.stringify(body),
        signal: controller.signal
      });
      clearTimeout(timer);
      if (!response.ok) {
        const errorText = await response.text().catch(() => '');
        const parsed = safeJsonParse(errorText);
        const providerError = parsed && parsed.error;
        const aiError = buildAiError(response.status, providerError, errorText);
        // Quota/billing and auth issues are never resolved by retrying, so
        // fail fast instead of burning the retry budget on a lost cause.
        const retriable = (response.status === 429 && aiError.code !== 'AI_QUOTA_EXCEEDED') || response.status >= 500;
        if (retriable && attempt < retries) {
          await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
          continue;
        }
        throw aiError;
      }
      return await response.json();
    } catch (error) {
      clearTimeout(timer);
      if (error.code === 'AI_QUOTA_EXCEEDED' || error.code === 'AI_INVALID_KEY') {
        throw error;
      }
      lastError = error.name === 'AbortError'
        ? new Error(`AI provider request timed out after ${AI_REQUEST_TIMEOUT_MS}ms.`)
        : error;
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      throw lastError;
    }
  }
  throw lastError;
}

// Translates a raw OpenAI-compatible error response into a clear, actionable
// message instead of surfacing the raw provider JSON to users.
function buildAiError(status, providerError, rawText) {
  const code = providerError && (providerError.code || providerError.type);
  const message = (providerError && providerError.message) || (rawText || '').slice(0, 300) || `HTTP ${status}`;

  if (code === 'insufficient_quota' || code === 'credit_balance_exhausted') {
    return Object.assign(
      new Error('The OpenAI account behind this API key has no remaining credits/quota. Add billing at https://platform.openai.com/settings/organization/billing, then try again.'),
      { code: 'AI_QUOTA_EXCEEDED' }
    );
  }
  if (status === 401 || code === 'invalid_api_key') {
    return Object.assign(
      new Error('The configured OPENAI_API_KEY was rejected by the AI provider. Double-check the key in your .env file.'),
      { code: 'AI_INVALID_KEY' }
    );
  }
  if (status === 429) {
    return Object.assign(
      new Error('The AI provider is rate-limiting requests right now. Wait a moment and try again.'),
      { code: 'AI_RATE_LIMITED' }
    );
  }
  if (code === 'model_not_found') {
    return Object.assign(
      new Error(`The configured model "${OPENAI_MODEL}" is not available for this API key. Set OPENAI_MODEL to a model your account can access.`),
      { code: 'AI_MODEL_NOT_FOUND' }
    );
  }
  return Object.assign(new Error(`AI provider request failed (${status}): ${message}`), { code: 'AI_PROVIDER_ERROR' });
}

// Maps a thrown AI error to a sensible HTTP status code for API responses.
function aiErrorStatusCode(error) {
  switch (error.code) {
    case 'AI_NOT_CONFIGURED': return 503;
    case 'NO_MESSAGE': return 400;
    case 'NO_LOGS': return 400;
    case 'AI_QUOTA_EXCEEDED': return 402;
    case 'AI_RATE_LIMITED': return 429;
    case 'AI_INVALID_KEY': return 401;
    default: return 500;
  }
}

async function summarizeLogsWithAI({ logs, framework, status, repoName }) {
  if (!isAiConfigured()) {
    const err = new Error('AI summary is not configured. Set OPENAI_API_KEY (and optionally OPENAI_MODEL) as environment variables and restart the server.');
    err.code = 'AI_NOT_CONFIGURED';
    throw err;
  }

  const trimmedLogs = String(logs || '').slice(-MAX_LOG_CHARS);
  if (!trimmedLogs.trim()) {
    const err = new Error('No log output was provided to summarize.');
    err.code = 'NO_LOGS';
    throw err;
  }

  const systemPrompt = 'You are a senior QA automation engineer. You read raw CI/test logs and explain failures in plain English for other engineers. Always respond with strict JSON matching the requested schema, no markdown fences.';
  const userPrompt = `Repository: ${repoName || 'unknown'}
Detected framework: ${framework || 'unknown'}
Run status: ${status || 'unknown'}

Analyze the following test/build log output and respond with JSON of this exact shape:
{
  "summary": "one paragraph plain-English summary of what happened",
  "rootCause": "the most likely root cause of any failure, or 'No failure detected' if the run passed",
  "suggestedFix": "a concrete, actionable next step for the engineer",
  "flaky": true or false (true only if the log suggests a timing/environment/flaky issue rather than a real regression),
  "confidence": "low" | "medium" | "high"
}

Log output:
"""
${trimmedLogs}
"""`;

  const payload = await callOpenAIChat({
    model: OPENAI_MODEL,
    temperature: 0.2,
    response_format: { type: 'json_object' },
    messages: [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: userPrompt }
    ]
  });

  const content = payload && payload.choices && payload.choices[0] && payload.choices[0].message && payload.choices[0].message.content;
  if (!content) {
    throw new Error('AI provider returned an empty response.');
  }

  try {
    return JSON.parse(content);
  } catch (err) {
    return { summary: content, rootCause: null, suggestedFix: null, flaky: null, confidence: null };
  }
}

// ---------------------------------------------------------------------------
// Agentic AI: a tool-calling loop that lets the model *investigate* a repo
// (list directories, read files, search text) before proposing a concrete
// code fix, instead of guessing from logs alone. All tools here are
// read-only and sandboxed to the scanned repo's clone under REPO_ROOT.
// Applying a proposed fix is a separate, explicit action the user triggers
// (see /api/ai-agent/apply-fix), and it only ever writes into that same
// disposable sandbox clone.
// ---------------------------------------------------------------------------
const AGENT_MAX_STEPS = Number(process.env.AGENT_MAX_STEPS) || 8;
const AGENT_MAX_FILE_CHARS = 6000;
const agentRuns = new Map();

function createAgentRun() {
  const run = {
    id: crypto.randomUUID(),
    emitter: new EventEmitter(),
    steps: [],
    done: false,
    fix: null,
    error: null,
    createdAt: Date.now()
  };
  agentRuns.set(run.id, run);
  return run;
}

function emitAgentStep(run, step) {
  run.steps.push(step);
  run.emitter.emit('step', step);
}

function finishAgentRun(run, { fix, error, stats } = {}) {
  run.done = true;
  run.fix = fix || null;
  run.error = error || null;
  run.stats = stats || null;
  run.emitter.emit('done', { fix: run.fix, error: run.error, stats: run.stats });
}

// Purge finished agent runs after 30 minutes.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, run] of agentRuns.entries()) {
    if (run.done && run.createdAt < cutoff) {
      agentRuns.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

function resolveSafeRepoFile(repoPath, relativePath) {
  const absoluteRepoPath = getRepoPath(repoPath);
  const target = path.resolve(absoluteRepoPath, relativePath || '.');
  const normalizedRoot = path.resolve(absoluteRepoPath) + path.sep;
  if (target !== path.resolve(absoluteRepoPath) && !target.startsWith(normalizedRoot)) {
    throw new Error('Path escapes the repository sandbox.');
  }
  return target;
}

async function agentListDirectory(repoPath, relativePath) {
  try {
    const target = resolveSafeRepoFile(repoPath, relativePath || '.');
    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat || !stat.isDirectory()) {
      return { error: `Not a directory: ${relativePath || '.'}` };
    }
    const rawEntries = await fs.promises.readdir(target, { withFileTypes: true });
    const entries = rawEntries
      .filter((entry) => !entry.name.startsWith('.') && !['node_modules', 'dist', 'build', 'target'].includes(entry.name))
      .map((entry) => ({ name: entry.name, type: entry.isDirectory() ? 'directory' : 'file' }));
    return { path: relativePath || '.', entries };
  } catch (error) {
    return { error: error.message };
  }
}

async function agentReadFile(repoPath, relativePath, cache) {
  try {
    const target = resolveSafeRepoFile(repoPath, relativePath);
    if (cache && cache.has(target)) {
      return { ...cache.get(target), cached: true };
    }
    const stat = await fs.promises.stat(target).catch(() => null);
    if (!stat || !stat.isFile()) {
      return { error: `File not found: ${relativePath}` };
    }
    const content = await fs.promises.readFile(target, 'utf8');
    const result = {
      path: relativePath,
      truncated: content.length > AGENT_MAX_FILE_CHARS,
      content: content.slice(0, AGENT_MAX_FILE_CHARS)
    };
    if (cache) cache.set(target, result);
    return result;
  } catch (error) {
    return { error: error.message };
  }
}

function agentSearchRepo(repoPath, query) {
  const absoluteRepoPath = getRepoPath(repoPath);
  const matches = [];
  const ignoreDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'target', 'allure-results']);

  function walk(dir) {
    if (matches.length >= 25) return;
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      return;
    }
    for (const entry of entries) {
      if (matches.length >= 25) return;
      if (entry.name.startsWith('.') || ignoreDirs.has(entry.name)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        try {
          const content = fs.readFileSync(fullPath, 'utf8');
          const lines = content.split(/\r?\n/);
          lines.forEach((line, index) => {
            if (matches.length >= 25) return;
            if (line.toLowerCase().includes(String(query).toLowerCase())) {
              matches.push({ file: path.relative(absoluteRepoPath, fullPath), line: index + 1, text: line.trim().slice(0, 200) });
            }
          });
        } catch (err) {
          // binary or unreadable file, skip
        }
      }
    }
  }

  walk(absoluteRepoPath);
  return { query, matches };
}

const AGENT_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and folders at a path relative to the repository root. Use this to explore the repo structure.',
      parameters: {
        type: 'object',
        properties: { relativePath: { type: 'string', description: 'Path relative to repo root, e.g. "tests/pages". Use "." for root.' } },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read the text content of a file relative to the repository root.',
      parameters: {
        type: 'object',
        properties: { relativePath: { type: 'string', description: 'Path to the file relative to repo root.' } },
        required: ['relativePath']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search_repo',
      description: 'Search the repository for a text string (e.g. a locator, selector, method, or error message) across all files.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string', description: 'Text to search for.' } },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'propose_fix',
      description: 'Finalize the investigation by proposing a concrete code fix for exactly one file.',
      parameters: {
        type: 'object',
        properties: {
          filePath: { type: 'string', description: 'Path relative to repo root of the file to fix.' },
          explanation: { type: 'string', description: 'Plain-English explanation of the root cause and the fix.' },
          updatedContent: { type: 'string', description: 'The full corrected file content to replace the current file with.' }
        },
        required: ['filePath', 'explanation', 'updatedContent']
      }
    }
  }
];

async function executeAgentTool(repoPath, name, args, cache) {
  switch (name) {
    case 'list_directory':
      return agentListDirectory(repoPath, args.relativePath);
    case 'read_file':
      return agentReadFile(repoPath, args.relativePath, cache);
    case 'search_repo':
      return agentSearchRepo(repoPath, args.query);
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

function safeJsonParse(text) {
  try {
    return JSON.parse(text);
  } catch (err) {
    return null;
  }
}

function summarizeToolResult(name, result) {
  if (name === 'list_directory') {
    return result.entries ? `${result.entries.length} entries in ${result.path}` : result.error;
  }
  if (name === 'read_file') {
    if (result.error) return result.error;
    return `Read ${result.content.length} chars from ${result.path}${result.cached ? ' (cached, no re-fetch needed)' : ''}`;
  }
  if (name === 'search_repo') {
    return result.matches ? `${result.matches.length} matches for "${result.query}"` : result.error;
  }
  return 'ok';
}

async function runAgenticInvestigation(run, { repoPath, logs, framework, status, repoName }) {
  if (!isAiConfigured()) {
    throw Object.assign(new Error('AI agent is not configured. Set OPENAI_API_KEY and restart the server.'), { code: 'AI_NOT_CONFIGURED' });
  }
  if (!repoPath || !fs.existsSync(getRepoPath(repoPath))) {
    throw new Error('Repository not found. Run scan first.');
  }

  const investigationStart = Date.now();
  const fileCache = new Map();
  const trimmedLogs = String(logs || '').slice(-MAX_LOG_CHARS);

  // Pre-fetch the repo root listing ourselves so the model starts with useful
  // context immediately, instead of spending its first step (and an extra
  // round trip to the AI provider) just asking to list the root directory.
  const seedStart = Date.now();
  const rootListing = await agentListDirectory(repoPath, '.');
  emitAgentStep(run, {
    type: 'tool_call',
    name: 'list_directory',
    args: { relativePath: '.' },
    resultSummary: `${summarizeToolResult('list_directory', rootListing)} (pre-loaded)`,
    durationMs: Date.now() - seedStart
  });

  const messages = [
    {
      role: 'system',
      content: 'You are an autonomous QA automation agent. You investigate failing test/build logs by exploring the repository using the provided tools (list_directory, read_file, search_repo) before proposing a fix. You may call multiple tools at once in a single turn when it is more efficient (e.g. reading several candidate files together) instead of one at a time. Always investigate the actual source of the failure (e.g. the failing test file, page object, or locator file) before calling propose_fix. Call propose_fix exactly once, when you are confident in the root cause and fix. If you cannot find a confident fix within your available steps, explain why in plain text instead of calling propose_fix.'
    },
    {
      role: 'user',
      content: `Repository: ${repoName || repoPath}\nDetected framework: ${framework || 'unknown'}\nRun status: ${status || 'unknown'}\n\nRepository root listing (already fetched for you, no need to call list_directory for "."):\n${JSON.stringify(rootListing.entries || rootListing)}\n\nInvestigate this failure and propose a fix:\n"""\n${trimmedLogs}\n"""`
    }
  ];

  emitAgentStep(run, { type: 'start', content: 'Agent started investigating the failure...' });

  let finalFix = null;
  let stepsUsed = 0;
  let toolCallCount = 1; // the pre-loaded root listing counts as one

  for (let step = 0; step < AGENT_MAX_STEPS; step += 1) {
    stepsUsed = step + 1;
    const llmStart = Date.now();
    const payload = await callOpenAIChat({
      model: OPENAI_MODEL,
      temperature: 0.2,
      tools: AGENT_TOOLS,
      tool_choice: 'auto',
      parallel_tool_calls: true,
      messages
    }, { retries: 1 });
    const llmDurationMs = Date.now() - llmStart;

    const message = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
    if (!message) {
      throw new Error('AI provider returned an empty response.');
    }
    messages.push(message);

    const toolCalls = message.tool_calls || [];
    if (!toolCalls.length) {
      emitAgentStep(run, { type: 'thought', content: message.content || 'No further action.', durationMs: llmDurationMs });
      break;
    }

    const fixCall = toolCalls.find((tc) => tc.function.name === 'propose_fix');
    const explorationCalls = toolCalls.filter((tc) => tc.function.name !== 'propose_fix');

    // Run every non-fix tool call the model asked for in this turn concurrently
    // (e.g. reading several files at once) instead of one at a time, so a
    // multi-file investigation step finishes in the time of the slowest single
    // call rather than the sum of all of them.
    if (explorationCalls.length) {
      const executed = await Promise.all(explorationCalls.map(async (toolCall) => {
        const args = safeJsonParse(toolCall.function.arguments) || {};
        const toolStart = Date.now();
        const result = await executeAgentTool(repoPath, toolCall.function.name, args, fileCache);
        return { toolCall, args, result, durationMs: Date.now() - toolStart };
      }));
      toolCallCount += executed.length;
      for (const { toolCall, args, result, durationMs } of executed) {
        emitAgentStep(run, { type: 'tool_call', name: toolCall.function.name, args, resultSummary: summarizeToolResult(toolCall.function.name, result), durationMs });
        messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result).slice(0, 8000) });
      }
    }

    let stop = false;
    if (fixCall) {
      const args = safeJsonParse(fixCall.function.arguments) || {};
      finalFix = args;
      emitAgentStep(run, { type: 'fix_proposed', filePath: args.filePath, explanation: args.explanation });
      messages.push({ role: 'tool', tool_call_id: fixCall.id, content: 'Fix recorded.' });
      stop = true;
    }

    if (stop) break;
  }

  if (!finalFix) {
    emitAgentStep(run, { type: 'thought', content: 'Investigation finished without a confident fix. Manual review recommended.' });
  }

  finishAgentRun(run, {
    fix: finalFix,
    stats: { steps: stepsUsed, toolCalls: toolCallCount, elapsedMs: Date.now() - investigationStart }
  });
}

// ---------------------------------------------------------------------------
// ClassMate: AI Chat Assistant - a lightweight Q&A tool-calling loop for questions about
// how the dashboard's pipelines/repo access work, and about the currently
// scanned repository. Reuses the same read-only, sandboxed repo tools as the
// Agentic Auto-Fix feature, plus a run-history lookup tool.
// ---------------------------------------------------------------------------
const CHAT_MAX_STEPS = 4;
const CHAT_MAX_HISTORY_MESSAGES = 12;

const CHAT_KNOWLEDGE = `You are ClassMate, the built-in AI assistant for the "QA Automation Dashboard". Answer questions about how the dashboard works and about the currently scanned repository, using the following facts plus the tools available to you:

- The dashboard scans a Git repo cloned locally under a sandboxed "repos/" folder, detects the test framework (Playwright, Cypress, Selenium/TestNG/JUnit, etc.) from its files, and can run its tests locally or trigger them remotely.
- Remote pipeline triggers supported: GitHub Actions (workflow_dispatch, requires a GitHub PAT with repo + workflow scope), Jenkins (requires a Jenkins username + API token; the server fetches a CSRF crumb then triggers the job), and GitLab CI (requires a GitLab personal/pipeline trigger token).
- Credentials are entered per-run in the UI, held in server memory only for that run, never written to disk, and auto-purged within 15 minutes. All logs and JSON responses are swept by a secret-redaction filter before being shown.
- Repo access/scanning never leaves the local sandbox folder ("repos/"); path traversal outside a repo's own folder is blocked.
- AI Root Cause Analysis summarizes failing logs into a plain-English summary/root cause/fix/flaky verdict.
- Agentic Auto-Fix runs an autonomous tool-calling agent that explores the repo (list/read/search files) and proposes a concrete one-file code fix, which the user must explicitly apply.
- The server binds to localhost only by default, and CORS is locked to same-origin.
- Test/QA reports can be downloaded: detected report files (e.g. Allure/JUnit/Mochawesome output found in the repo) plus generated export summaries in CSV, Excel, HTML and PDF formats.

When asked about the current repo (its framework, structure, test files, recent run history, or why a run failed), use the list_directory / read_file / search_repo / get_run_history tools to check real data before answering, instead of guessing. When asked for a report, results, or a download (in any format), call get_report_links and reply with the exact URL(s) it returns so the user can click them - never invent or guess a report URL yourself. Keep answers concise and practical, in plain text (no markdown headers), and say clearly if you don't have enough information instead of making things up.`;

const CHAT_TOOLS = [
  ...AGENT_TOOLS.filter((tool) => tool.function.name !== 'propose_fix'),
  {
    type: 'function',
    function: {
      name: 'get_run_history',
      description: 'Get recent pipeline run history (status, test counts, date) for the current repository.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_report_links',
      description: 'Get real, clickable download links for the current repository: any detected test report files (Allure/JUnit/Mochawesome/etc.) plus generated export summaries (CSV, Excel, HTML, PDF).',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  }
];

function getReportLinksForRepo(repoPath, baseUrl) {
  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    return { error: 'Repository not found. Ask the user to scan it first.' };
  }
  const detectedFiles = detectReports(absoluteRepoPath);
  const reportFileLinks = detectedFiles.map((file) => ({
    file,
    url: `${baseUrl}/api/report?repoPath=${encodeURIComponent(repoPath)}&file=${encodeURIComponent(file)}`
  }));
  const exportLinks = ['csv', 'excel', 'html', 'pdf'].map((format) => ({
    format,
    url: `${baseUrl}/api/export-report?repoPath=${encodeURIComponent(repoPath)}&format=${format}`
  }));
  return { reportFileLinks, exportLinks };
}

async function executeChatTool(repoPath, repoName, name, args, baseUrl) {
  if (name === 'get_run_history') {
    return { history: getRunHistory(repoName) };
  }
  if (name === 'get_report_links') {
    return getReportLinksForRepo(repoPath, baseUrl);
  }
  return executeAgentTool(repoPath, name, args, null);
}

async function runChatQuery({ message, history, repoPath, repoName, framework, lastRunStatus, baseUrl }) {
  if (!isAiConfigured()) {
    const err = new Error('ClassMate is not configured. Set OPENAI_API_KEY and restart the server.');
    err.code = 'AI_NOT_CONFIGURED';
    throw err;
  }
  if (!message || typeof message !== 'string' || !message.trim()) {
    const err = new Error('message is required.');
    err.code = 'NO_MESSAGE';
    throw err;
  }

  const hasRepo = Boolean(repoPath && fs.existsSync(getRepoPath(repoPath)));
  const contextLines = [
    repoName ? `Current repository: ${repoName}` : 'No repository is currently scanned.',
    framework ? `Detected framework: ${framework}` : null,
    lastRunStatus ? `Last run status: ${lastRunStatus}` : null,
    hasRepo ? null : 'The repo tools are unavailable right now because no repository is scanned in this session.'
  ].filter(Boolean).join('\n');

  const priorMessages = Array.isArray(history)
    ? history
      .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
      .slice(-CHAT_MAX_HISTORY_MESSAGES)
    : [];

  const messages = [
    { role: 'system', content: CHAT_KNOWLEDGE },
    { role: 'system', content: contextLines },
    ...priorMessages,
    { role: 'user', content: message.trim() }
  ];

  for (let step = 0; step < CHAT_MAX_STEPS; step += 1) {
    const payload = await callOpenAIChat({
      model: OPENAI_MODEL,
      temperature: 0.3,
      tools: hasRepo ? CHAT_TOOLS : undefined,
      tool_choice: 'auto',
      messages
    }, { retries: 1 });

    const responseMessage = payload && payload.choices && payload.choices[0] && payload.choices[0].message;
    if (!responseMessage) {
      throw new Error('AI provider returned an empty response.');
    }
    messages.push(responseMessage);

    const toolCalls = responseMessage.tool_calls || [];
    if (!toolCalls.length) {
      return { reply: responseMessage.content || "I don't have a confident answer for that." };
    }

    const executed = await Promise.all(toolCalls.map(async (toolCall) => {
      const args = safeJsonParse(toolCall.function.arguments) || {};
      const result = await executeChatTool(repoPath, repoName, toolCall.function.name, args, baseUrl);
      return { toolCall, result };
    }));
    for (const { toolCall, result } of executed) {
      messages.push({ role: 'tool', tool_call_id: toolCall.id, content: JSON.stringify(result).slice(0, 8000) });
    }
  }

  return { reply: 'I looked into it but could not reach a confident answer within my available steps. Try rephrasing or asking something more specific.' };
}

function summarizeRepo(framework, structure, reportLinks) {
  const sections = [];
  const features = [];
  const missing = [];
  const insights = [];

  if (framework && framework !== 'Unknown') {
    sections.push(`Detected test framework: ${framework}.`);
  } else {
    sections.push('Test framework could not be identified automatically; use repository metadata and package scripts to validate the setup.');
  }

  const flatFiles = [];
  function gatherFiles(nodes, prefix = '') {
    for (const node of nodes) {
      const name = prefix ? `${prefix}/${node.name}` : node.name;
      if (node.type === 'file') {
        flatFiles.push(name);
      } else if (node.type === 'directory') {
        gatherFiles(node.children, name);
      }
    }
  }
  gatherFiles(structure);

  const testPaths = flatFiles.filter((name) => /test|spec|e2e|integration|ui/i.test(name));
  if (testPaths.length) {
    features.push(`The repository includes ${testPaths.length} test-related files such as ${testPaths.slice(0, 5).join(', ')}.`);
  } else {
    features.push('No obvious test files were found in the top-level repository scan. A deeper scan may be required for hidden or unconventional test folders.');
  }

  if (!reportLinks.length) {
    missing.push('No standard test report artifacts were detected after the last run. Consider adding JUnit XML or Allure report generation to surface results in dashboards.');
  } else {
    insights.push(`Reports are available: ${reportLinks.join(', ')}.`);
  }

  if (framework === 'Playwright' && !flatFiles.some((name) => /playwright.config/.test(name))) {
    missing.push('Playwright was identified, but no playwright.config.* file is present in the scanned tree.');
  }
  if (framework === 'Cypress' && !flatFiles.some((name) => /cypress/.test(name))) {
    missing.push('Cypress was detected by package metadata but no cypress folder is visible in the scan.');
  }

  if (testPaths.length && framework === 'Unknown') {
    insights.push('Tests exist, but the framework detection is inconclusive. Review package.json and project scripts to confirm execution commands.');
  }

  if (!flatFiles.some((name) => /coverage|report|results/i.test(name))) {
    insights.push('Test reporting or coverage folders are not visible in the repository snapshot. This can make QA visibility harder for non-technical stakeholders.');
  }

  return {
    summary: sections.join(' '),
    features: features.join(' '),
    missing: missing.length ? missing.join(' ') : 'No immediate missing artifacts detected in the scan.',
    insights: insights.length ? insights.join(' ') : 'The repository contains a reasonable test footprint for the current scan depth.'
  };
}

function buildExportHtml(report) {
  const rows = report.reportFiles.map((file) => `<li>${file}</li>`).join('');
  const structureHtml = buildStructureHtml(report.structure);
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <title>QA Report</title>
  <style>body{font-family:sans-serif;padding:24px;color:#111}h1,h2{color:#1f2937;}ul{margin:0;padding-left:20px;}table{border-collapse:collapse;width:100%;margin-top:16px;}th,td{border:1px solid #d1d5db;padding:8px;text-align:left;}</style>
</head>
<body>
  <h1>QA Report: ${report.repoName}</h1>
  <p><strong>Framework:</strong> ${report.framework}</p>
  <h2>Summary</h2>
  <p>${report.summary.summary}</p>
  <h2>Features Tested</h2>
  <p>${report.summary.features}</p>
  <h2>Missing Coverage</h2>
  <p>${report.summary.missing}</p>
  <h2>Insights</h2>
  <p>${report.summary.insights}</p>
  <h2>Report Files</h2>
  <ul>${rows}</ul>
  <h2>Repo Structure</h2>
  ${structureHtml}
</body>
</html>`;
}

function buildStructureHtml(nodes) {
  if (!nodes || !nodes.length) return '<p>No structure available.</p>';
  const list = nodes.map((item) => {
    if (item.type === 'directory') {
      return `<li><strong>${item.name}/</strong>${buildStructureHtml(item.children)}</li>`;
    }
    return `<li>${item.name}</li>`;
  }).join('');
  return `<ul>${list}</ul>`;
}

function buildExportCsv(report) {
  const escapeValue = (value) => `"${String(value).replace(/"/g, '""')}"`;
  const lines = [
    ['Field', 'Value'],
    ['Repo Name', report.repoName],
    ['Framework', report.framework],
    ['Summary', report.summary.summary],
    ['Features', report.summary.features],
    ['Missing', report.summary.missing],
    ['Insights', report.summary.insights],
    ['Report Files', report.reportFiles.join('; ')]
  ];
  return lines.map((row) => row.map(escapeValue).join(',')).join('\r\n');
}

function buildExportXls(report) {
  const rows = [
    ['Field', 'Value'],
    ['Repo Name', report.repoName],
    ['Framework', report.framework],
    ['Summary', report.summary.summary],
    ['Features', report.summary.features],
    ['Missing', report.summary.missing],
    ['Insights', report.summary.insights],
    ['Report Files', report.reportFiles.join('; ')]
  ];
  const htmlRows = rows.map((row) => `<tr><td>${row[0]}</td><td>${row[1]}</td></tr>`).join('');
  return `<!DOCTYPE html><html><head><meta charset="UTF-8"></head><body><table>${htmlRows}</table></body></html>`;
}

function sendPdfReport(report, res) {
  const doc = new PDFDocument({ size: 'A4', margin: 36 });
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', 'attachment; filename="qa-report.pdf"');
  const stream = new PassThrough();
  doc.pipe(stream);
  doc.fontSize(20).text(`QA Report: ${report.repoName}`, { underline: true });
  doc.moveDown();
  doc.fontSize(12).text(`Framework: ${report.framework}`);
  doc.moveDown();
  doc.fontSize(14).text('Summary');
  doc.fontSize(10).text(report.summary.summary, { paragraphGap: 6 });
  doc.fontSize(14).text('Features Tested');
  doc.fontSize(10).text(report.summary.features, { paragraphGap: 6 });
  doc.fontSize(14).text('Missing Coverage');
  doc.fontSize(10).text(report.summary.missing, { paragraphGap: 6 });
  doc.fontSize(14).text('Actionable Insights');
  doc.fontSize(10).text(report.summary.insights, { paragraphGap: 6 });
  if (report.reportFiles.length) {
    doc.fontSize(14).text('Report Files');
    report.reportFiles.forEach((file) => doc.fontSize(10).text(`• ${file}`));
  }
  doc.end();
  stream.pipe(res);
}

function generateExportReport(repoPath) {
  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    throw new Error('Repository not found. Run scan first.');
  }
  const structure = listDirectory(absoluteRepoPath, 3);
  const framework = detectFramework(absoluteRepoPath);
  const reportLinks = detectReports(absoluteRepoPath);
  const summary = summarizeRepo(framework, structure, reportLinks);
  return {
    repoName: repoPath,
    framework,
    summary,
    reportFiles: reportLinks,
    structure
  };
}

app.get('/api/export-report', (req, res) => {
  const { repoPath, format } = req.query;
  if (!repoPath || typeof repoPath !== 'string') {
    return res.status(400).json({ error: 'Repository path is required.' });
  }
  const safeFormat = (format || 'html').toLowerCase();
  if (!['csv', 'excel', 'html', 'pdf'].includes(safeFormat)) {
    return res.status(400).json({ error: 'Unsupported format. Use csv, excel, html or pdf.' });
  }

  try {
    const report = generateExportReport(repoPath);
    if (safeFormat === 'pdf') {
      return sendPdfReport(report, res);
    }

    let content;
    let contentType;
    let extension = safeFormat;
    if (safeFormat === 'csv') {
      content = buildExportCsv(report);
      contentType = 'text/csv';
    } else if (safeFormat === 'excel') {
      content = buildExportXls(report);
      contentType = 'application/vnd.ms-excel';
      extension = 'xls';
    } else {
      content = buildExportHtml(report);
      contentType = 'text/html';
    }

    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Disposition', `attachment; filename="qa-report.${extension}"`);
    res.send(content);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Export failed.' });
  }
});

app.post('/api/scan', async (req, res) => {
  const { repoUrl, authToken, gitlabToken } = req.body || {};
  if (!repoUrl || typeof repoUrl !== 'string') {
    return res.status(400).json({ error: 'Repository URL is required.' });
  }

  const accessToken = typeof gitlabToken === 'string' ? gitlabToken.trim() : typeof authToken === 'string' ? authToken.trim() : '';
  const cloneUrl = buildCloneUrl(repoUrl, accessToken);
  const repoName = safeRepoName(repoUrl);
  const repoPath = getRepoPath(repoName);
  const displayName = repoUrl.replace(/\/?$/, '').split('/').pop().replace(/\.git$/i, '');

  try {
    if (fs.existsSync(repoPath)) {
      await fs.promises.rm(repoPath, { recursive: true, force: true });
    }
    await fs.promises.mkdir(repoPath, { recursive: true });

    await new Promise((resolve, reject) => {
      const args = ['clone', '--depth', '1', cloneUrl, repoPath];
      execFile('git', args, { timeout: 120000 }, (err, stdout, stderr) => {
        if (err) {
          const message = (stderr || stdout || err.message || '').trim();
          const formatted = message.includes('Authentication failed') || message.includes('401')
            ? 'Git authentication failed. For private GitLab repos, add a valid repo access token in the optional token field or include it in the repo URL.'
            : message || err.message;
          return reject(new Error(formatted));
        }
        resolve();
      });
    });

    await cleanupOldRepos(3);
    const structure = listDirectory(repoPath, 3);
    const framework = detectFramework(repoPath);
    const reportLinks = detectReports(repoPath);
    const summary = summarizeRepo(framework, structure, reportLinks);

    res.json({
      repoName: displayName,
      repoPath: repoName,
      repoUrl,
      framework,
      structure,
      workflowFiles: listWorkflowFiles(repoPath),
      workflowFilesByProvider: {
        github: getCompatibleWorkflowFiles(repoPath, 'github'),
        jenkins: getCompatibleWorkflowFiles(repoPath, 'jenkins'),
        local: getCompatibleWorkflowFiles(repoPath, 'local')
      },
      reportLinks,
      summary,
      metadata: {
        files: structure.length,
        framework,
        rootFiles: structure.filter((item) => item.type === 'file').map((item) => item.name),
      }
    });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Clone failed. Ensure the repository URL is reachable and Git is installed.' });
  }
});

app.get('/api/build-stream', async (req, res) => {
  const { provider, repoPath, workflowFile, repoUrl } = req.query;
  if (!repoPath || typeof repoPath !== 'string') {
    return res.status(400).json({ error: 'Repository path is required.' });
  }
  if (provider && provider !== 'local') {
    return res.status(400).json({ error: 'build-stream only supports local provider.' });
  }

  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    return res.status(404).json({ error: 'Repository not found. Run scan first.' });
  }

  let selectedFile;
  try {
    const workflowFiles = listWorkflowFiles(absoluteRepoPath);
    selectedFile = workflowFile && workflowFiles.includes(workflowFile) ? workflowFile : workflowFiles[0];
  } catch (error) {
    return res.status(400).json({ error: error.message || 'No workflow files found in repository.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();

  const sendEvent = (event, data) => {
    const escaped = String(data).replace(/\n/g, '\\n');
    res.write(`event: ${event}\ndata: ${escaped}\n\n`);
  };

  try {
    const result = await executeWorkflowLocally(repoPath, selectedFile, (line) => sendEvent('log', line));
    recordRunHistory(repoUrl, {
      status: result.code === 0 ? 'Passed' : 'Failed',
      tests: null,
      reportUrl: result.artifacts && result.artifacts.length
        ? `/api/report?repoPath=${encodeURIComponent(repoPath)}&file=${encodeURIComponent(result.artifacts[0])}`
        : null
    });
    sendEvent('done', JSON.stringify({ code: result.code, artifacts: result.artifacts, workflowFile: result.workflowFile }));
    res.end();
  } catch (error) {
    recordRunHistory(repoUrl, { status: 'Error', tests: null, reportUrl: null });
    sendEvent('log', `::error::${error.message}`);
    sendEvent('done', JSON.stringify({ code: 1, artifacts: [], workflowFile: selectedFile || workflowFile || '' }));
    res.end();
  }
});

function hasDocker() {
  return new Promise((resolve) => {
    exec('docker --version', (err) => resolve(!err));
  });
}

function parseGitHubRepo(repoUrl) {
  const cleaned = repoUrl.replace(/\.git$/, '').replace(/^(https?:\/\/|git@)/, '');
  const pathPart = cleaned.includes(':') ? cleaned.split(':')[1] : cleaned.replace(/^.*?\//, '');
  const [owner, repo] = pathPart.split('/');
  return { owner, repo };
}

async function fetchGitHubApi(url, token, options = {}) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    ...(options.headers || {})
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  if (options.body && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }

  const response = await fetch(url, {
    ...options,
    headers
  });

  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = null;
    }
  }

  if (!response.ok) {
    const message = data && data.message ? data.message : text || `${response.status} ${response.statusText}`;
    throw new Error(message);
  }

  return data ?? text;
}

async function getLatestGitHubRunByStatus(repoUrl, token, workflowFile, status) {
  const { owner, repo } = parseGitHubRepo(repoUrl);
  if (!owner || !repo) {
    throw new Error('Unable to parse GitHub owner and repo from URL.');
  }

  const workflowPath = workflowFile ? path.basename(workflowFile) : null;
  const runUrls = [];
  if (workflowPath) {
    runUrls.push(`https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowPath)}/runs?status=${status}&per_page=1`);
  }
  runUrls.push(`https://api.github.com/repos/${owner}/${repo}/actions/runs?status=${status}&per_page=1`);

  for (const apiUrl of runUrls) {
    const payload = await fetchGitHubApi(apiUrl, token);
    const latestRun = payload && Array.isArray(payload.workflow_runs) ? payload.workflow_runs[0] : null;
    if (latestRun) {
      return latestRun;
    }
  }

  return null;
}

async function getLatestSuccessfulGitHubRun(repoUrl, token, workflowFile) {
  return getLatestGitHubRunByStatus(repoUrl, token, workflowFile, 'success');
}

async function getLatestFailedGitHubRun(repoUrl, token, workflowFile) {
  return getLatestGitHubRunByStatus(repoUrl, token, workflowFile, 'failure');
}

async function rerunGitHubWorkflowRun(repoUrl, token, runId) {
  const { owner, repo } = parseGitHubRepo(repoUrl);
  if (!owner || !repo) {
    throw new Error('Unable to parse GitHub owner and repo from URL.');
  }
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/actions/runs/${encodeURIComponent(String(runId))}/rerun`;
  await fetchGitHubApi(apiUrl, token, { method: 'POST' });
}

function getGitDefaultBranch(repoPath) {
  return new Promise((resolve) => {
    exec(`git -C "${repoPath}" rev-parse --abbrev-ref HEAD`, (err, stdout) => {
      if (err || !stdout.trim()) {
        return resolve('main');
      }
      resolve(stdout.trim());
    });
  });
}

async function triggerGitHubWorkflow(repoUrl, repoPath, workflowFile, token, branch) {
  const { owner, repo } = parseGitHubRepo(repoUrl);
  if (!owner || !repo) {
    throw new Error('Unable to parse GitHub owner and repo from URL.');
  }
  const info = getWorkflowDispatchInfo(repoPath, workflowFile);
  if (!info.supported) {
    throw new Error(info.reason || 'Workflow does not support dispatch.');
  }

  if (info.type === 'workflow_dispatch') {
    const workflowId = path.basename(workflowFile);
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowId)}/dispatches`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ ref: branch })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GitHub dispatch failed: ${response.status} ${response.statusText} ${body}`);
    }
    return `GitHub workflow triggered on ${owner}/${repo}@${branch} using ${workflowFile}.`;
  }

  if (info.type === 'repository_dispatch') {
    const apiUrl = `https://api.github.com/repos/${owner}/${repo}/dispatches`;
    const response = await fetch(apiUrl, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ event_type: info.eventType, client_payload: { source: 'qa-automation-dashboard', workflowFile } })
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`GitHub repository_dispatch failed: ${response.status} ${response.statusText} ${body}`);
    }
    return `GitHub repository_dispatch event '${info.eventType}' sent to ${owner}/${repo}.`;
  }

  throw new Error('Unsupported workflow dispatch type.');
}

// ---------------------------------------------------------------------------
// Generic dispatcher: for workflows that do NOT expose workflow_dispatch or
// repository_dispatch, the dashboard maintains a single small helper workflow
// (added once per repo) that always exposes workflow_dispatch. The dashboard
// parses the *target* workflow's `run:` steps locally, packages them as a
// base64-encoded shell script, and passes that script as an input to the
// helper workflow, which checks out the repo and executes it. This lets any
// workflow be triggered on demand without needing a push/merge to add
// workflow_dispatch to every individual CI file.
// ---------------------------------------------------------------------------

const DASHBOARD_DISPATCHER_WORKFLOW_FILE = 'qa-dashboard-dispatcher.yml';
const DASHBOARD_DISPATCHER_WORKFLOW_PATH = `.github/workflows/${DASHBOARD_DISPATCHER_WORKFLOW_FILE}`;

function getDispatcherWorkflowYaml() {
  return `name: QA Dashboard Generic Dispatcher
on:
  workflow_dispatch:
    inputs:
      target_workflow:
        description: 'Workflow file these steps were captured from (for reference only)'
        required: false
        default: ''
      script_b64:
        description: 'Base64-encoded shell script generated by the QA Automation Dashboard'
        required: true
permissions:
  contents: read
  packages: write
jobs:
  run-dashboard-script:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@v4
      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '20'
      - name: Run dashboard-provided script
        shell: bash
        env:
          SCRIPT_B64: \${{ github.event.inputs.script_b64 }}
          TARGET_WORKFLOW: \${{ github.event.inputs.target_workflow }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          GITHUB_ACTOR: \${{ github.actor }}
        run: |
          echo "Running steps captured from: $TARGET_WORKFLOW"
          echo "$SCRIPT_B64" | base64 -d > dashboard-dispatch-script.sh
          chmod +x dashboard-dispatch-script.sh
          bash dashboard-dispatch-script.sh
`;
}

async function ensureDispatcherWorkflowExists(owner, repo, token, branch) {
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${DASHBOARD_DISPATCHER_WORKFLOW_PATH}?ref=${encodeURIComponent(branch)}`;
  const desiredYaml = getDispatcherWorkflowYaml();
  const desiredContent = Buffer.from(desiredYaml, 'utf8').toString('base64');
  let existingSha = null;
  let existingContentBase64 = null;
  try {
    const existing = await fetchGitHubApi(apiUrl, token);
    existingSha = existing && existing.sha;
    existingContentBase64 = existing && typeof existing.content === 'string' ? existing.content.replace(/\n/g, '') : null;
  } catch (err) {
    // Not found (or unreadable) - fall through and create it below.
  }

  if (existingSha && existingContentBase64 === desiredContent) {
    return { created: false, updated: false };
  }

  const createUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${DASHBOARD_DISPATCHER_WORKFLOW_PATH}`;
  await fetchGitHubApi(createUrl, token, {
    method: 'PUT',
    body: JSON.stringify({
      message: existingSha ? 'Update QA Dashboard generic dispatcher workflow' : 'Add QA Dashboard generic dispatcher workflow',
      content: desiredContent,
      branch,
      ...(existingSha ? { sha: existingSha } : {})
    })
  });
  return { created: !existingSha, updated: Boolean(existingSha) };
}

function buildDispatchScriptBase64(repoPath, workflowFile) {
  const script = buildCommandForWorkflow(repoPath, workflowFile);
  const fullScript = `#!/usr/bin/env bash\nset -euo pipefail\n\n${script}\n`;
  const encoded = Buffer.from(fullScript, 'utf8').toString('base64');
  if (encoded.length > 60000) {
    throw new Error('The workflow steps are too large to dispatch through the generic dispatcher. Add workflow_dispatch to this workflow YAML instead.');
  }
  return encoded;
}

async function dispatchViaGenericDispatcher(repoUrl, repoPath, workflowFile, token, branch) {
  const { owner, repo } = parseGitHubRepo(repoUrl);
  if (!owner || !repo) {
    throw new Error('Unable to parse GitHub owner and repo from URL.');
  }
  const { created, updated } = await ensureDispatcherWorkflowExists(owner, repo, token, branch);
  if (created) {
    // Give GitHub Actions a moment to register the newly created workflow before dispatching it.
    await delay(4000);
  }
  const scriptB64 = buildDispatchScriptBase64(repoPath, workflowFile);
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(DASHBOARD_DISPATCHER_WORKFLOW_FILE)}/dispatches`;
  const response = await fetch(apiUrl, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'Content-Type': 'application/json'
    },
    body: JSON.stringify({ ref: branch, inputs: { target_workflow: workflowFile, script_b64: scriptB64 } })
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Generic dispatcher trigger failed: ${response.status} ${response.statusText} ${body}`);
  }
  let message = `Dispatched ${workflowFile}'s steps through the existing dashboard dispatcher workflow on ${owner}/${repo}@${branch}.`;
  if (created) {
    message = `Added the generic dashboard dispatcher workflow and dispatched ${workflowFile}'s steps through it on ${owner}/${repo}@${branch}.`;
  } else if (updated) {
    message = `Updated the dashboard dispatcher workflow to the latest version and dispatched ${workflowFile}'s steps through it on ${owner}/${repo}@${branch}.`;
  }
  return { created, updated, message };
}

async function triggerJenkinsJob(baseUrl, jobName, user, token) {
  const trimmedUrl = baseUrl.replace(/\/+$/, '');
  const encodedJob = jobName.split('/').map((part) => encodeURIComponent(part)).join('/job/');
  const jobUrl = `${trimmedUrl}/job/${encodedJob}/build`;
  const response = await fetch(jobUrl, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`
    }
  });
  if (response.status === 403 || response.status === 401) {
    const crumb = await getJenkinsCrumb(trimmedUrl, user, token);
    const authHeader = `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
    const response2 = await fetch(jobUrl, {
      method: 'POST',
      headers: {
        Authorization: authHeader,
        [crumb.headerName]: crumb.crumb
      }
    });
    if (!response2.ok) {
      const body = await response2.text();
      throw new Error(`Jenkins trigger failed: ${response2.status} ${response2.statusText} ${body}`);
    }
    return `Jenkins job ${jobName} triggered successfully.`;
  }
  if (!response.ok && response.status !== 201 && response.status !== 302) {
    const body = await response.text();
    throw new Error(`Jenkins trigger failed: ${response.status} ${response.statusText} ${body}`);
  }
  return `Jenkins job ${jobName} triggered successfully.`;
}

async function getJenkinsCrumb(baseUrl, user, token) {
  const crumbUrl = `${baseUrl}/crumbIssuer/api/json`;
  const response = await fetch(crumbUrl, {
    headers: {
      Authorization: `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`
    }
  });
  if (!response.ok) {
    throw new Error(`Unable to obtain Jenkins crumb: ${response.status} ${response.statusText}`);
  }
  return response.json();
}

function buildCommandForFramework(framework) {
  switch (framework) {
    case 'Playwright':
      return 'npm install --no-audit --no-fund && npx playwright test --reporter=list';
    case 'Cypress':
      return 'npm install --no-audit --no-fund && npx cypress run';
    case 'Selenium':
      return 'npm install --no-audit --no-fund && npm test';
    case 'Jest':
      return 'npm install --no-audit --no-fund && npx jest --runInBand';
    case 'Mocha':
      return 'npm install --no-audit --no-fund && npx mocha';
    default:
      return 'npm install --no-audit --no-fund && npm test';
  }
}

// ---------------------------------------------------------------------------
// Remote pipeline execution engine: trigger -> poll status -> stream logs ->
// collect report/artifact links, for GitHub Actions, Jenkins, and GitLab CI.
// ---------------------------------------------------------------------------

const pipelineRuns = new Map();

const RUN_HISTORY_FILE = path.join(__dirname, 'data', 'run-history.json');
const MAX_HISTORY_PER_REPO = 5;
let runHistoryStore = {};

function loadRunHistoryStore() {
  try {
    if (fs.existsSync(RUN_HISTORY_FILE)) {
      runHistoryStore = JSON.parse(fs.readFileSync(RUN_HISTORY_FILE, 'utf8')) || {};
    }
  } catch (error) {
    runHistoryStore = {};
  }
}

function saveRunHistoryStore() {
  try {
    fs.mkdirSync(path.dirname(RUN_HISTORY_FILE), { recursive: true });
    // Defense-in-depth: run history entries never include credential fields
    // by construction, but sweep for secret-shaped strings before persisting
    // to disk in case a future change accidentally introduces one.
    const safeJson = redactSecrets(JSON.stringify(runHistoryStore, null, 2));
    fs.writeFileSync(RUN_HISTORY_FILE, safeJson);
  } catch (error) {
    console.error('Failed to persist run history:', error.message);
  }
}

function recordRunHistory(repoUrl, entry) {
  if (!repoUrl || typeof repoUrl !== 'string') return;
  const bucket = runHistoryStore[repoUrl] || { counter: 0, runs: [] };
  bucket.counter += 1;
  bucket.runs.unshift({
    runNumber: bucket.counter,
    date: new Date().toISOString(),
    tests: entry.tests ?? null,
    status: entry.status,
    reportUrl: entry.reportUrl || null
  });
  bucket.runs = bucket.runs.slice(0, MAX_HISTORY_PER_REPO);
  runHistoryStore[repoUrl] = bucket;
  saveRunHistoryStore();
}

function getRunHistory(repoUrl) {
  const bucket = repoUrl && runHistoryStore[repoUrl];
  return bucket ? bucket.runs : [];
}

function parseTestCounts(output) {
  if (!output || typeof output !== 'string') return null;
  const patterns = [
    /(\d+)\s+passed/gi,
    /(\d+)\s+passing/gi,
    /(\d+)\s+failed/gi,
    /(\d+)\s+failing/gi,
    /(\d+)\s+skipped/gi,
    /(\d+)\s+pending/gi
  ];
  const takeLast = (regex) => {
    let match;
    let last = null;
    while ((match = regex.exec(output)) !== null) {
      last = Number(match[1]);
    }
    return last;
  };

  const passed = takeLast(patterns[0]) ?? takeLast(patterns[1]) ?? 0;
  const failed = takeLast(patterns[2]) ?? takeLast(patterns[3]) ?? 0;
  const skipped = takeLast(patterns[4]) ?? takeLast(patterns[5]) ?? 0;
  const total = passed + failed + skipped;
  if (!total) return null;
  return { passed, failed, skipped, total };
}

loadRunHistoryStore();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createPipelineRun(provider) {
  const run = {
    id: crypto.randomUUID(),
    provider,
    status: 'running',
    logs: [],
    artifacts: [],
    webUrl: null,
    done: false,
    error: null,
    credentials: {},
    emitter: new EventEmitter(),
    createdAt: Date.now()
  };
  pipelineRuns.set(run.id, run);
  return run;
}

function appendRunLog(run, line) {
  const knownSecrets = Object.values(run.credentials || {}).filter((value) => typeof value === 'string' && value.trim());
  const safeLine = redactSecrets(String(line), knownSecrets);
  run.logs.push(safeLine);
  run.emitter.emit('log', safeLine);
}

function finishRun(run, status) {
  run.status = status;
  run.done = true;
  const counts = parseTestCounts(run.logs.join('\n'));
  recordRunHistory(run.repoUrl, {
    status: status === 'success' ? 'Passed' : status === 'failure' ? 'Failed' : 'Error',
    tests: counts ? counts.total : null,
    reportUrl: run.webUrl || null
  });
  run.emitter.emit('done', {
    status: run.status,
    artifacts: run.artifacts,
    webUrl: run.webUrl,
    error: run.error
  });
}

// Purge finished runs after 15 minutes so credentials don't linger in memory
// longer than necessary (they are never written to disk or logged).
setInterval(() => {
  const cutoff = Date.now() - 15 * 60 * 1000;
  for (const [id, run] of pipelineRuns.entries()) {
    if (run.done && run.createdAt < cutoff) {
      pipelineRuns.delete(id);
    }
  }
}, 5 * 60 * 1000).unref();

async function locateGitHubRunAfterDispatch(owner, repo, workflowFile, token, branch, sinceIso, maxAttempts = 10) {
  const workflowId = path.basename(workflowFile);
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const payload = await fetchGitHubApi(
      `https://api.github.com/repos/${owner}/${repo}/actions/workflows/${encodeURIComponent(workflowId)}/runs?branch=${encodeURIComponent(branch)}&per_page=5`,
      token
    );
    const runs = (payload && payload.workflow_runs) || [];
    const match = runs.find((candidate) => new Date(candidate.created_at).getTime() >= new Date(sinceIso).getTime() - 5000);
    if (match) {
      return match;
    }
    await delay(3000);
  }
  return null;
}

async function fetchGitHubJobLogText(owner, repo, jobId, token) {
  try {
    const response = await fetch(`https://api.github.com/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28'
      },
      redirect: 'follow'
    });
    if (!response.ok) {
      return '';
    }
    return await response.text();
  } catch (err) {
    return '';
  }
}

async function runGitHubRunLifecycle(run, { owner, repo, runId, token }) {
  const seenSteps = new Set();
  const loggedJobs = new Set();
  let finalRun = null;
  const maxPolls = 360; // ~30 minutes at 5s interval
  for (let i = 0; i < maxPolls; i += 1) {
    finalRun = await fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`, token);
    if (!run.webUrl && finalRun.html_url) {
      run.webUrl = finalRun.html_url;
    }
    const jobsPayload = await fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/jobs`, token);
    const jobs = (jobsPayload && jobsPayload.jobs) || [];

    for (const job of jobs) {
      const jobKey = `${job.id}:${job.status}:${job.conclusion || ''}`;
      if (!loggedJobs.has(jobKey)) {
        loggedJobs.add(jobKey);
        appendRunLog(run, `::stage:: Job "${job.name}" - ${job.status}${job.conclusion ? ` (${job.conclusion})` : ''}`);
      }
      for (const step of job.steps || []) {
        const stepKey = `${job.id}:${step.number}:${step.status}:${step.conclusion || ''}`;
        if (!seenSteps.has(stepKey)) {
          seenSteps.add(stepKey);
          appendRunLog(run, `  step "${step.name}": ${step.status}${step.conclusion ? ` -> ${step.conclusion}` : ''}`);
        }
      }
      if (job.status === 'completed') {
        const logKey = `full-log:${job.id}`;
        if (!seenSteps.has(logKey)) {
          seenSteps.add(logKey);
          const text = await fetchGitHubJobLogText(owner, repo, job.id, token);
          text.split(/\r?\n/).filter((line) => line.trim() !== '').forEach((line) => appendRunLog(run, line));
        }
      }
    }

    if (finalRun.status === 'completed') {
      break;
    }
    await delay(5000);
  }

  const artifactsPayload = await fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}/artifacts`, token);
  const artifacts = (artifactsPayload && artifactsPayload.artifacts) || [];
  run.artifacts = artifacts.map((artifact) => ({
    name: artifact.name,
    downloadUrl: artifact.archive_download_url,
    sizeInBytes: artifact.size_in_bytes
  }));
  run.credentials.githubToken = token;

  const conclusion = (finalRun && finalRun.conclusion) || 'unknown';
  appendRunLog(run, `Run finished with conclusion: ${conclusion}`);
  finishRun(run, conclusion === 'success' ? 'success' : 'failure');
}

async function runGitHubPipeline(run, { repoUrl, repoPath, workflowFile, token, branch }) {
  run.credentials.githubToken = token;
  const { owner, repo } = parseGitHubRepo(repoUrl);
  try {
    const dispatchInfo = getWorkflowDispatchInfo(repoPath, workflowFile);

    if (dispatchInfo.supported) {
      appendRunLog(run, `::stage:: Dispatching workflow ${workflowFile} on ${owner}/${repo}@${branch}`);
      const triggeredAt = new Date().toISOString();
      const message = await triggerGitHubWorkflow(repoUrl, repoPath, workflowFile, token, branch);
      appendRunLog(run, message);

      appendRunLog(run, 'Waiting for GitHub Actions to register the new run...');
      const located = await locateGitHubRunAfterDispatch(owner, repo, workflowFile, token, branch, triggeredAt);
      if (!located) {
        throw new Error('Timed out waiting for the triggered run to appear in GitHub Actions.');
      }
      run.webUrl = located.html_url;
      appendRunLog(run, `Run detected: ${located.html_url}`);

      await runGitHubRunLifecycle(run, { owner, repo, runId: located.id, token });
      return;
    }

    appendRunLog(run, `::stage:: ${workflowFile} does not expose workflow_dispatch or repository_dispatch.`);
    appendRunLog(run, 'Using the QA Dashboard generic dispatcher to run its steps without a push or merge...');
    const triggeredAt = new Date().toISOString();
    const { message } = await dispatchViaGenericDispatcher(repoUrl, repoPath, workflowFile, token, branch);
    appendRunLog(run, message);

    appendRunLog(run, 'Waiting for GitHub Actions to register the new run...');
    const located = await locateGitHubRunAfterDispatch(owner, repo, DASHBOARD_DISPATCHER_WORKFLOW_FILE, token, branch, triggeredAt);
    if (!located) {
      throw new Error('Timed out waiting for the triggered run to appear in GitHub Actions.');
    }
    run.webUrl = located.html_url;
    appendRunLog(run, `Run detected: ${located.html_url}`);

    await runGitHubRunLifecycle(run, { owner, repo, runId: located.id, token });
  } catch (error) {
    appendRunLog(run, `::error::${error.message}`);
    run.error = error.message;
    finishRun(run, 'error');
  }
}

async function waitForGitHubRerunToStart(owner, repo, runId, token, maxAttempts = 15) {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const runPayload = await fetchGitHubApi(`https://api.github.com/repos/${owner}/${repo}/actions/runs/${runId}`, token);
    if (runPayload.status !== 'completed') {
      return true;
    }
    await delay(2000);
  }
  return false;
}

async function runGitHubRerunPipeline(run, { repoUrl, token, workflowFile, status = 'success' }) {
  const { owner, repo } = parseGitHubRepo(repoUrl);
  const statusLabel = status === 'failure' ? 'failed' : 'successful';
  try {
    appendRunLog(run, `::stage:: Locating the last ${statusLabel} GitHub Actions run...`);
    const latestRun = status === 'failure'
      ? await getLatestFailedGitHubRun(repoUrl, token, workflowFile)
      : await getLatestSuccessfulGitHubRun(repoUrl, token, workflowFile);
    if (!latestRun) {
      throw new Error(`No ${statusLabel} GitHub Actions run was found for this repository yet.`);
    }
    run.webUrl = latestRun.html_url;
    appendRunLog(run, `Found run: ${latestRun.name || latestRun.workflow_name || 'GitHub Actions'} (${latestRun.html_url})`);

    appendRunLog(run, 'Requesting a rerun of this build...');
    await rerunGitHubWorkflowRun(repoUrl, token, latestRun.id);
    appendRunLog(run, 'Rerun requested. Waiting for GitHub Actions to restart the run...');

    const restarted = await waitForGitHubRerunToStart(owner, repo, latestRun.id, token);
    if (!restarted) {
      appendRunLog(run, 'GitHub has not reported the rerun as active yet; continuing to poll for the latest status.');
    }

    await runGitHubRunLifecycle(run, { owner, repo, runId: latestRun.id, token });
  } catch (error) {
    appendRunLog(run, `::error::${error.message}`);
    run.error = error.message;
    finishRun(run, 'error');
  }
}

async function jenkinsRequest(url, user, token, options = {}) {
  const authHeader = `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`;
  return fetch(url, {
    ...options,
    headers: {
      Authorization: authHeader,
      ...(options.headers || {})
    }
  });
}

async function triggerJenkinsJobForPipeline(baseUrl, jobName, user, token) {
  const trimmedUrl = baseUrl.replace(/\/+$/, '');
  const encodedJob = jobName.split('/').map((part) => encodeURIComponent(part)).join('/job/');
  const jobUrl = `${trimmedUrl}/job/${encodedJob}/build`;
  let response = await jenkinsRequest(jobUrl, user, token, { method: 'POST' });
  if (response.status === 403 || response.status === 401) {
    const crumb = await getJenkinsCrumb(trimmedUrl, user, token);
    response = await jenkinsRequest(jobUrl, user, token, {
      method: 'POST',
      headers: { [crumb.headerName]: crumb.crumb }
    });
  }
  if (!response.ok && response.status !== 201 && response.status !== 302) {
    const body = await response.text();
    throw new Error(`Jenkins trigger failed: ${response.status} ${response.statusText} ${body}`);
  }
  const queueLocation = response.headers.get('location');
  if (!queueLocation) {
    throw new Error('Jenkins did not return a queue item location for this build.');
  }
  return queueLocation;
}

async function waitForJenkinsBuildNumber(queueLocation, user, token, maxAttempts = 30) {
  const queueApiUrl = `${queueLocation.replace(/\/+$/, '')}/api/json`;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const response = await jenkinsRequest(queueApiUrl, user, token);
    if (response.ok) {
      const data = await response.json();
      if (data.executable && data.executable.number) {
        return data.executable.number;
      }
      if (data.cancelled) {
        throw new Error('Jenkins build was cancelled while queued.');
      }
    }
    await delay(2000);
  }
  throw new Error('Timed out waiting for Jenkins to start the queued build.');
}

async function runJenkinsPipeline(run, { jenkinsUrl, jenkinsJobName, jenkinsUser, jenkinsToken }) {
  run.credentials.jenkinsUser = jenkinsUser;
  run.credentials.jenkinsToken = jenkinsToken;
  const trimmedUrl = jenkinsUrl.replace(/\/+$/, '');
  const encodedJob = jenkinsJobName.split('/').map((part) => encodeURIComponent(part)).join('/job/');
  try {
    appendRunLog(run, `::stage:: Triggering Jenkins job ${jenkinsJobName}`);
    const queueLocation = await triggerJenkinsJobForPipeline(trimmedUrl, jenkinsJobName, jenkinsUser, jenkinsToken);
    appendRunLog(run, 'Build queued. Waiting for Jenkins to assign a build number...');
    const buildNumber = await waitForJenkinsBuildNumber(queueLocation, jenkinsUser, jenkinsToken);
    run.webUrl = `${trimmedUrl}/job/${encodedJob}/${buildNumber}/`;
    appendRunLog(run, `Build #${buildNumber} started: ${run.webUrl}`);

    let start = 0;
    let building = true;
    const maxPolls = 720; // ~30 minutes at 2.5s interval
    for (let i = 0; i < maxPolls && building; i += 1) {
      const progressiveUrl = `${trimmedUrl}/job/${encodedJob}/${buildNumber}/logText/progressiveText?start=${start}`;
      const response = await jenkinsRequest(progressiveUrl, jenkinsUser, jenkinsToken);
      if (response.ok) {
        const text = await response.text();
        if (text) {
          text.split(/\r?\n/).filter((line) => line.trim() !== '').forEach((line) => appendRunLog(run, line));
        }
        const textSizeHeader = response.headers.get('x-text-size');
        if (textSizeHeader) {
          start = Number(textSizeHeader);
        }
        building = response.headers.get('x-more-data') === 'true';
      }
      if (building) {
        await delay(2500);
      }
    }

    const buildStatusResponse = await jenkinsRequest(
      `${trimmedUrl}/job/${encodedJob}/${buildNumber}/api/json?tree=result,building,artifacts[fileName,relativePath]`,
      jenkinsUser,
      jenkinsToken
    );
    const buildStatus = buildStatusResponse.ok ? await buildStatusResponse.json() : {};
    const artifacts = buildStatus.artifacts || [];
    run.artifacts = artifacts.map((artifact) => ({
      name: artifact.fileName,
      downloadUrl: `${trimmedUrl}/job/${encodedJob}/${buildNumber}/artifact/${artifact.relativePath}`,
      relativePath: artifact.relativePath
    }));
    run.credentials.jenkinsUser = jenkinsUser;
    run.credentials.jenkinsToken = jenkinsToken;

    const result = buildStatus.result || 'UNKNOWN';
    appendRunLog(run, `Build finished with result: ${result}`);
    finishRun(run, result === 'SUCCESS' ? 'success' : 'failure');
  } catch (error) {
    appendRunLog(run, `::error::${error.message}`);
    run.error = error.message;
    finishRun(run, 'error');
  }
}

async function gitlabRequest(gitlabUrl, apiPath, token, options = {}) {
  const trimmedUrl = gitlabUrl.replace(/\/+$/, '');
  const response = await fetch(`${trimmedUrl}/api/v4${apiPath}`, {
    ...options,
    headers: {
      'PRIVATE-TOKEN': token,
      ...(options.headers || {})
    }
  });
  const text = await response.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch (err) {
      data = null;
    }
  }
  if (!response.ok) {
    const message = data && data.message ? JSON.stringify(data.message) : text || `${response.status} ${response.statusText}`;
    throw new Error(`GitLab API error: ${message}`);
  }
  return data;
}

async function gitlabRawRequest(gitlabUrl, apiPath, token) {
  const trimmedUrl = gitlabUrl.replace(/\/+$/, '');
  try {
    const response = await fetch(`${trimmedUrl}/api/v4${apiPath}`, {
      headers: { 'PRIVATE-TOKEN': token }
    });
    if (!response.ok) {
      return '';
    }
    return await response.text();
  } catch (err) {
    return '';
  }
}

async function runGitLabPipeline(run, { gitlabUrl, gitlabProjectId, gitlabToken, gitlabRef }) {
  run.credentials.gitlabToken = gitlabToken;
  const encodedProject = encodeURIComponent(gitlabProjectId);
  try {
    appendRunLog(run, `::stage:: Triggering GitLab pipeline for project ${gitlabProjectId} on ref ${gitlabRef}`);
    const pipeline = await gitlabRequest(gitlabUrl, `/projects/${encodedProject}/pipeline?ref=${encodeURIComponent(gitlabRef)}`, gitlabToken, { method: 'POST' });
    run.webUrl = pipeline.web_url;
    appendRunLog(run, `Pipeline #${pipeline.id} created: ${pipeline.web_url}`);

    const traceOffsets = new Map();
    let finalStatus = pipeline.status;
    const maxPolls = 360; // ~30 minutes at 5s interval
    for (let i = 0; i < maxPolls; i += 1) {
      const current = await gitlabRequest(gitlabUrl, `/projects/${encodedProject}/pipelines/${pipeline.id}`, gitlabToken);
      finalStatus = current.status;
      const jobs = (await gitlabRequest(gitlabUrl, `/projects/${encodedProject}/pipelines/${pipeline.id}/jobs`, gitlabToken)) || [];

      for (const job of jobs) {
        const trace = await gitlabRawRequest(gitlabUrl, `/projects/${encodedProject}/jobs/${job.id}/trace`, gitlabToken);
        const previousLength = traceOffsets.get(job.id) || 0;
        if (trace && trace.length > previousLength) {
          const newText = trace.slice(previousLength);
          traceOffsets.set(job.id, trace.length);
          newText.split(/\r?\n/).filter((line) => line.trim() !== '').forEach((line) => appendRunLog(run, `[${job.name}] ${line}`));
        }
      }

      if (['success', 'failed', 'canceled', 'skipped'].includes(finalStatus)) {
        break;
      }
      await delay(5000);
    }

    const jobs = (await gitlabRequest(gitlabUrl, `/projects/${encodedProject}/pipelines/${pipeline.id}/jobs`, gitlabToken)) || [];
    run.artifacts = jobs
      .filter((job) => job.artifacts_file)
      .map((job) => ({
        name: `${job.name}-artifacts.zip`,
        downloadUrl: `${gitlabUrl.replace(/\/+$/, '')}/api/v4/projects/${encodedProject}/jobs/${job.id}/artifacts`
      }));
    run.credentials.gitlabToken = gitlabToken;

    appendRunLog(run, `Pipeline finished with status: ${finalStatus}`);
    finishRun(run, finalStatus === 'success' ? 'success' : 'failure');
  } catch (error) {
    appendRunLog(run, `::error::${error.message}`);
    run.error = error.message;
    finishRun(run, 'error');
  }
}

app.post('/api/run', async (req, res) => {
  const { repoPath, repoUrl } = req.body;
  if (!repoPath || typeof repoPath !== 'string') {
    return res.status(400).json({ error: 'Repository path is required.' });
  }

  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    return res.status(404).json({ error: 'Repository not found. Run scan first.' });
  }

  const framework = detectFramework(absoluteRepoPath);
  const command = buildCommandForFramework(framework);
  const dockerAvailable = await hasDocker();

  if (!dockerAvailable) {
    return res.status(503).json({ error: 'Docker is not available on this host. Install Docker to run tests inside a sandbox.' });
  }

  try {
    const sandboxCmd = `docker run --rm -v "${absoluteRepoPath}:/repo" -w /repo node:20-bullseye sh -c '${command}'`;
    const { output, execError } = await new Promise((resolve) => {
      exec(sandboxCmd, { maxBuffer: 1024 * 1024 * 4, timeout: 900000 }, (err, stdout, stderr) => {
        resolve({ output: (stdout || '') + (stderr || ''), execError: err || null });
      });
    });

    const reportFiles = detectReports(absoluteRepoPath);
    const summary = summarizeRepo(framework, listDirectory(absoluteRepoPath, 3), reportFiles);
    const counts = parseTestCounts(output);

    // A non-zero exit code is expected when tests fail. Only treat this as a
    // hard error when we couldn't even parse a pass/fail summary from the
    // output (e.g. Docker itself failed to run, install failed, etc.).
    if (execError && !counts) {
      recordRunHistory(repoUrl, { status: 'Error', tests: null, reportUrl: null });
      return res.status(500).json({ error: output.trim() || execError.message || 'Test execution failed.' });
    }

    recordRunHistory(repoUrl, {
      status: counts ? (counts.failed > 0 ? 'Failed' : 'Passed') : (execError ? 'Error' : 'Passed'),
      tests: counts ? counts.total : null,
      reportUrl: reportFiles.length
        ? `/api/report?repoPath=${encodeURIComponent(repoPath)}&file=${encodeURIComponent(reportFiles[0])}`
        : null
    });

    res.json({
      framework,
      output,
      reportFiles,
      summary,
      repoPath
    });
  } catch (error) {
    recordRunHistory(repoUrl, { status: 'Error', tests: null, reportUrl: null });
    res.status(500).json({ error: error.message || 'Test execution failed.' });
  }
});

app.get('/api/run-history', (req, res) => {
  const { repoUrl } = req.query;
  if (!repoUrl || typeof repoUrl !== 'string') {
    return res.status(400).json({ error: 'repoUrl is required.' });
  }
  return res.json({ runs: getRunHistory(repoUrl) });
});



app.get('/api/report', (req, res) => {
  const file = req.query.file;
  const repoPath = req.query.repoPath;
  if (!file || !repoPath) {
    return res.status(400).json({ error: 'repoPath and file parameters are required.' });
  }
  const absoluteRepoPath = getRepoPath(repoPath);
  const requested = path.normalize(path.join(absoluteRepoPath, file));
  if (!requested.startsWith(absoluteRepoPath) || !fs.existsSync(requested)) {
    return res.status(404).json({ error: 'Report file not found.' });
  }
  res.sendFile(requested);
});

app.get('/api/workflow-support', async (req, res) => {
  const { repoPath, workflowFile, provider } = req.query;
  if (!repoPath || typeof repoPath !== 'string') {
    return res.status(400).json({ error: 'repoPath is required.' });
  }
  if (!workflowFile || typeof workflowFile !== 'string') {
    return res.status(400).json({ error: 'workflowFile is required.' });
  }
  if (!provider || provider !== 'github') {
    return res.status(400).json({ error: 'Unsupported provider. Only github is supported for workflow support validation.' });
  }
  const absoluteRepoPath = getRepoPath(repoPath);
  if (!fs.existsSync(absoluteRepoPath)) {
    return res.status(404).json({ error: 'Repository not found. Scan the repo before checking workflow support.' });
  }

  if (provider === 'jenkins') {
    return res.json({
      supported: true,
      message: 'Jenkins provider selected. Jenkinsfile will be handled by Jenkins, not GitHub dispatch.'
    });
  }

  const supported = workflowSupportsDispatch(absoluteRepoPath, workflowFile);
  if (supported) {
    return res.json({ supported: true, mode: 'github', message: 'Workflow supports GitHub dispatch triggers.' });
  }
  return res.json({
    supported: true,
    mode: 'dispatcher',
    message: 'This workflow does not expose workflow_dispatch or repository_dispatch. It will run through the QA Dashboard generic dispatcher instead (no push or merge required).'
  });
});

app.post('/api/github/pat', async (req, res) => {
  return res.status(501).json({
    error: 'GitHub PAT creation from username and password is not supported here. Paste a PAT in the GitHub PAT field or create one in GitHub settings with workflow scope.'
  });
});

async function handleRerunLatestByStatus(req, res, status) {
  const { repoUrl, workflowFile, githubToken } = req.body;
  const statusLabel = status === 'failure' ? 'failed' : 'successful';
  if (!repoUrl || typeof repoUrl !== 'string') {
    return res.status(400).json({ error: 'repoUrl is required.' });
  }
  if (!githubToken || typeof githubToken !== 'string') {
    return res.status(400).json({ error: 'GitHub token is required.' });
  }

  try {
    const run = createPipelineRun('github');
    run.repoUrl = repoUrl;
    runGitHubRerunPipeline(run, { repoUrl, token: githubToken, workflowFile: typeof workflowFile === 'string' ? workflowFile : '', status });
    return res.json({ streamId: run.id });
  } catch (error) {
    return res.status(500).json({ error: error.message || `Unable to rerun the latest ${statusLabel} GitHub Actions build.` });
  }
}

app.post('/api/github/rerun-latest-success', (req, res) => handleRerunLatestByStatus(req, res, 'success'));
app.post('/api/github/rerun-latest-failed', (req, res) => handleRerunLatestByStatus(req, res, 'failure'));

async function handleTriggerCi(req, res) {
  const { provider, repoPath, repoUrl, workflowFile, githubToken, jenkinsUrl, jenkinsJobName, jenkinsUser, jenkinsToken } = req.body;

  if (!provider || !['github', 'jenkins'].includes(provider)) {
    return res.status(400).json({ error: 'Unsupported CI provider. Use github or jenkins.' });
  }
  if (!repoPath || typeof repoPath !== 'string' || !repoUrl || typeof repoUrl !== 'string') {
    return res.status(400).json({ error: 'Repository path and URL are required.' });
  }
  if (!workflowFile || typeof workflowFile !== 'string') {
    return res.status(400).json({ error: 'Workflow file is required.' });
  }

  try {
    if (provider === 'github') {
      const absoluteRepoPath = getRepoPath(repoPath);
      if (!githubToken || typeof githubToken !== 'string') {
        return res.status(400).json({ error: 'GitHub token is required.' });
      }
      const branch = await getGitDefaultBranch(absoluteRepoPath);
      const workflowName = workflowFile.replace(/^\.github\/workflows\//i, '');
      const info = getWorkflowDispatchInfo(absoluteRepoPath, workflowName);
      const message = info.supported
        ? await triggerGitHubWorkflow(repoUrl, absoluteRepoPath, workflowName, githubToken, branch)
        : (await dispatchViaGenericDispatcher(repoUrl, absoluteRepoPath, workflowName, githubToken, branch)).message;
      return res.json({ message, logs: [message] });
    }

    if (!jenkinsUrl || !jenkinsJobName || !jenkinsUser || !jenkinsToken) {
      return res.status(400).json({ error: 'All Jenkins configuration fields are required.' });
    }
    const message = await triggerJenkinsJob(jenkinsUrl, jenkinsJobName, jenkinsUser, jenkinsToken);
    return res.json({ message, logs: [message] });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'CI trigger failed.' });
  }
}

app.post('/api/trigger-ci', handleTriggerCi);
app.post('/trigger-ci', handleTriggerCi);

// ---------------------------------------------------------------------------
// Full remote pipeline flow: trigger -> poll status -> live logs -> reports.
// POST /api/pipeline-trigger starts the run and returns a streamId immediately
// (credentials never travel over the SSE URL). GET /api/pipeline-stream then
// streams backlog + live log lines and a final "done" event with report links.
// ---------------------------------------------------------------------------

app.post('/api/pipeline-trigger', async (req, res) => {
  const { provider, repoPath, repoUrl, workflowFile } = req.body || {};
  if (!provider || !['github', 'jenkins', 'gitlab'].includes(provider)) {
    return res.status(400).json({ error: 'Unsupported CI provider. Use github, jenkins or gitlab.' });
  }

  try {
    if (provider === 'github') {
      const { githubToken } = req.body;
      if (!repoPath || !repoUrl || !workflowFile) {
        return res.status(400).json({ error: 'Repository path, URL and workflow file are required.' });
      }
      if (!githubToken || typeof githubToken !== 'string') {
        return res.status(400).json({ error: 'GitHub token is required.' });
      }
      const absoluteRepoPath = getRepoPath(repoPath);
      if (!fs.existsSync(absoluteRepoPath)) {
        return res.status(404).json({ error: 'Repository not found. Scan the repo before triggering a pipeline.' });
      }

      const branch = await getGitDefaultBranch(absoluteRepoPath);
      const workflowName = workflowFile.replace(/^\.github\/workflows\//i, '');
      const run = createPipelineRun('github');
      run.repoUrl = repoUrl;
      runGitHubPipeline(run, { repoUrl, repoPath: absoluteRepoPath, workflowFile: workflowName, token: githubToken, branch });
      return res.json({ streamId: run.id });
    }

    if (provider === 'jenkins') {
      const { jenkinsUrl, jenkinsJobName, jenkinsUser, jenkinsToken } = req.body;
      if (!jenkinsUrl || !jenkinsJobName || !jenkinsUser || !jenkinsToken) {
        return res.status(400).json({ error: 'All Jenkins configuration fields are required.' });
      }
      const run = createPipelineRun('jenkins');
      run.repoUrl = repoUrl;
      runJenkinsPipeline(run, { jenkinsUrl, jenkinsJobName, jenkinsUser, jenkinsToken });
      return res.json({ streamId: run.id });
    }

    const { gitlabUrl, gitlabProjectId, gitlabToken, gitlabRef } = req.body;
    if (!gitlabUrl || !gitlabProjectId || !gitlabToken) {
      return res.status(400).json({ error: 'GitLab URL, project ID and token are required.' });
    }
    const run = createPipelineRun('gitlab');
    run.repoUrl = repoUrl;
    runGitLabPipeline(run, { gitlabUrl, gitlabProjectId, gitlabToken, gitlabRef: gitlabRef || 'main' });
    return res.json({ streamId: run.id });
  } catch (error) {
    return res.status(500).json({ error: error.message || 'Unable to start the pipeline run.' });
  }
});

app.get('/api/pipeline-stream', (req, res) => {
  const { streamId } = req.query;
  const run = streamId && pipelineRuns.get(streamId);
  if (!run) {
    return res.status(404).json({ error: 'Pipeline run not found. It may have expired.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();

  const sendEvent = (event, data) => {
    const payload = typeof data === 'string' ? data : JSON.stringify(data);
    const escaped = payload.replace(/\n/g, '\\n');
    res.write(`event: ${event}\ndata: ${escaped}\n\n`);
  };

  if (run.webUrl) {
    sendEvent('meta', { webUrl: run.webUrl });
  }
  run.logs.forEach((line) => sendEvent('log', line));

  if (run.done) {
    sendEvent('done', { status: run.status, artifacts: run.artifacts, webUrl: run.webUrl, error: run.error, streamId: run.id });
    return res.end();
  }

  const onLog = (line) => sendEvent('log', line);
  const onDone = (payload) => {
    sendEvent('done', { ...payload, streamId: run.id });
    cleanup();
    res.end();
  };
  const cleanup = () => {
    run.emitter.removeListener('log', onLog);
    run.emitter.removeListener('done', onDone);
  };

  run.emitter.on('log', onLog);
  run.emitter.on('done', onDone);
  req.on('close', cleanup);
});

app.get('/api/pipeline-artifact', async (req, res) => {
  const { streamId, index } = req.query;
  const run = streamId && pipelineRuns.get(String(streamId));
  if (!run) {
    return res.status(404).json({ error: 'Pipeline run not found. It may have expired.' });
  }
  const artifact = run.artifacts[Number(index)];
  if (!artifact) {
    return res.status(404).json({ error: 'Artifact not found.' });
  }

  try {
    let headers = {};
    if (run.provider === 'github') {
      headers = { Authorization: `Bearer ${run.credentials.githubToken}`, Accept: 'application/vnd.github+json' };
    } else if (run.provider === 'jenkins') {
      headers = { Authorization: `Basic ${Buffer.from(`${run.credentials.jenkinsUser}:${run.credentials.jenkinsToken}`).toString('base64')}` };
    } else if (run.provider === 'gitlab') {
      headers = { 'PRIVATE-TOKEN': run.credentials.gitlabToken };
    }

    const response = await fetch(artifact.downloadUrl, { headers, redirect: 'follow' });
    if (!response.ok) {
      return res.status(response.status).json({ error: `Unable to download artifact: ${response.status} ${response.statusText}` });
    }
    res.setHeader('Content-Type', response.headers.get('content-type') || 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${artifact.name}"`);
    const buffer = Buffer.from(await response.arrayBuffer());
    res.send(buffer);
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to download artifact.' });
  }
});

app.get('/api/ai-status', (req, res) => {
  res.json({ configured: isAiConfigured(), model: OPENAI_MODEL });
});

app.post('/api/ai-log-summary', async (req, res) => {
  const { logs, framework, status, repoName } = req.body || {};
  if (!logs || typeof logs !== 'string') {
    return res.status(400).json({ error: 'logs (string) is required.' });
  }

  try {
    const result = await summarizeLogsWithAI({ logs, framework, status, repoName });
    res.json({ result, model: OPENAI_MODEL });
  } catch (error) {
    res.status(aiErrorStatusCode(error)).json({ error: error.message });
  }
});

app.post('/api/ai-agent/investigate', (req, res) => {
  const { repoPath, logs, framework, status, repoName } = req.body || {};
  if (!repoPath || typeof repoPath !== 'string') {
    return res.status(400).json({ error: 'repoPath is required.' });
  }
  if (!logs || typeof logs !== 'string') {
    return res.status(400).json({ error: 'logs (string) is required.' });
  }
  if (!isAiConfigured()) {
    return res.status(503).json({ error: 'AI agent is not configured. Set OPENAI_API_KEY and restart the server.' });
  }

  const run = createAgentRun();
  res.json({ streamId: run.id });

  runAgenticInvestigation(run, { repoPath, logs, framework, status, repoName }).catch((error) => {
    finishAgentRun(run, { error: error.message });
  });
});

app.get('/api/ai-agent/stream', (req, res) => {
  const { streamId } = req.query;
  const run = agentRuns.get(streamId);
  if (!run) {
    return res.status(404).json({ error: 'Agent run not found.' });
  }

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  if (res.flushHeaders) res.flushHeaders();

  const sendEvent = (event, data) => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  run.steps.forEach((step) => sendEvent('step', step));
  if (run.done) {
    sendEvent('done', { fix: run.fix, error: run.error, stats: run.stats });
    return res.end();
  }

  const onStep = (step) => sendEvent('step', step);
  const onDone = (payload) => {
    sendEvent('done', payload);
    cleanup();
    res.end();
  };
  function cleanup() {
    run.emitter.off('step', onStep);
    run.emitter.off('done', onDone);
  }
  run.emitter.on('step', onStep);
  run.emitter.on('done', onDone);

  req.on('close', cleanup);
});

app.post('/api/ai-agent/apply-fix', (req, res) => {
  const { repoPath, filePath, content } = req.body || {};
  if (!repoPath || typeof repoPath !== 'string' || !filePath || typeof filePath !== 'string' || typeof content !== 'string') {
    return res.status(400).json({ error: 'repoPath, filePath and content are required.' });
  }
  try {
    const target = resolveSafeRepoFile(repoPath, filePath);
    if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
      return res.status(404).json({ error: `File not found: ${filePath}` });
    }
    fs.writeFileSync(target, content, 'utf8');
    res.json({ success: true, filePath });
  } catch (error) {
    res.status(500).json({ error: error.message || 'Failed to apply fix.' });
  }
});

app.post('/api/ai-chat', async (req, res) => {
  const { message, history, repoPath, repoName, framework, lastRunStatus } = req.body || {};
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  try {
    const result = await runChatQuery({ message, history, repoPath, repoName, framework, lastRunStatus, baseUrl });
    res.json(result);
  } catch (error) {
    res.status(aiErrorStatusCode(error)).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

const PORT = process.env.PORT || 4000;
// Bind to localhost only by default. This dashboard triggers CI builds and
// briefly holds CI credentials in memory, so it should not be reachable from
// other devices on the network unless explicitly opted into via HOST=0.0.0.0.
const HOST = process.env.HOST || '127.0.0.1';
app.listen(PORT, HOST, () => {
  console.log(`QA automation dashboard listening on http://${HOST}:${PORT}`);
});


