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

const app = express();
app.use(express.json({ limit: '10mb' }));
app.use(cors());
app.use(express.static(path.join(__dirname, 'public')));

const REPO_ROOT = path.join(__dirname, 'repos');
if (!fs.existsSync(REPO_ROOT)) {
  fs.mkdirSync(REPO_ROOT, { recursive: true });
}

function safeRepoName(repoUrl) {
  const name = repoUrl.replace(/^(https?:\/\/|git@|ssh:\/\/)/, '').replace(/[:\/]/g, '_').replace(/\.git$/, '');
  return name.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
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
      const value = String(line);
      logs.push(value);
      onLog(value);
    }
    : (line) => logs.push(String(line));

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
  const { repoUrl } = req.body;
  if (!repoUrl || typeof repoUrl !== 'string') {
    return res.status(400).json({ error: 'Repository URL is required.' });
  }

  const repoName = safeRepoName(repoUrl);
  const repoPath = getRepoPath(repoName);
  const displayName = repoUrl.replace(/\/?$/, '').split('/').pop().replace(/\.git$/i, '');

  try {
    if (fs.existsSync(repoPath)) {
      await fs.promises.rm(repoPath, { recursive: true, force: true });
    }
    await fs.promises.mkdir(repoPath, { recursive: true });

    await new Promise((resolve, reject) => {
      const args = ['clone', '--depth', '1', repoUrl, repoPath];
      execFile('git', args, { timeout: 120000 }, (err, stdout, stderr) => {
        if (err) {
          return reject(new Error(stderr || stdout || err.message));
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
    fs.writeFileSync(RUN_HISTORY_FILE, JSON.stringify(runHistoryStore, null, 2));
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
  run.logs.push(line);
  run.emitter.emit('log', line);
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

// Purge finished runs after 30 minutes so tokens don't linger in memory.
setInterval(() => {
  const cutoff = Date.now() - 30 * 60 * 1000;
  for (const [id, run] of pipelineRuns.entries()) {
    if (run.done && run.createdAt < cutoff) {
      pipelineRuns.delete(id);
    }
  }
}, 10 * 60 * 1000).unref();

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

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});

const PORT = process.env.PORT || 4000;
app.listen(PORT, () => {
  console.log(`QA automation dashboard listening on http://localhost:${PORT}`);
});


