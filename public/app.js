const scanForm = document.getElementById('scanForm');
const repoUrlInput = document.getElementById('repoUrl');
const repoAccessToken = document.getElementById('repoAccessToken');
const scanStatus = document.getElementById('scanStatus');
const repoMeta = document.getElementById('repoMeta');
const structureSection = document.getElementById('structureSection');
const reportSection = document.getElementById('reportSection');
const buildSection = document.getElementById('buildSection');
const summarySection = document.getElementById('summarySection');
const repoNameEl = document.getElementById('repoName');
const workflowSelect = document.getElementById('workflowSelect');
const repoStructure = document.getElementById('repoStructure');
const runTestsButton = document.getElementById('runTestsButton');
const rerunLastSuccessButton = document.getElementById('rerunLastSuccessButton');
const rerunLastFailedButton = document.getElementById('rerunLastFailedButton');
const runWorkflowButton = document.getElementById('runWorkflowButton');
const reportMenuButton = document.getElementById('reportMenuButton');
const reportMenu = document.getElementById('reportMenu');
const ciProvider = document.getElementById('ciProvider');
const ciProviderHint = document.getElementById('ciProviderHint');
const workflowSupportText = document.getElementById('workflowSupport');
const ciConfig = document.getElementById('ciConfig');
const githubConfig = document.getElementById('githubConfig');
const githubToken = document.getElementById('githubToken');
const githubUsername = document.getElementById('githubUsername');
const githubPassword = document.getElementById('githubPassword');
const githubOtp = document.getElementById('githubOtp');
const githubTokenStatus = document.getElementById('githubTokenStatus');
const generatePatButton = document.getElementById('generatePatButton');
const jenkinsConfig = document.getElementById('jenkinsConfig');
const jenkinsUrl = document.getElementById('jenkinsUrl');
const jenkinsJobName = document.getElementById('jenkinsJobName');
const gitlabConfig = document.getElementById('gitlabConfig');
const gitlabUrl = document.getElementById('gitlabUrl');
const gitlabProjectId = document.getElementById('gitlabProjectId');
const gitlabRef = document.getElementById('gitlabRef');
const gitlabToken = document.getElementById('gitlabToken');
const pipelineWebLink = document.getElementById('pipelineWebLink');
const jenkinsUser = document.getElementById('jenkinsUser');
const jenkinsToken = document.getElementById('jenkinsToken');
const runStatus = document.getElementById('runStatus');
const testOutput = document.getElementById('testOutput');
const reportLinks = document.getElementById('reportLinks');
const buildStatus = document.getElementById('buildStatus');
const buildLog = document.getElementById('buildLog');
const logSearchInput = document.getElementById('logSearchInput');
const artifactLinks = document.getElementById('artifactLinks');
const summaryText = document.getElementById('summaryText');
const recentRunsSection = document.getElementById('recentRunsSection');
const runHistoryBody = document.getElementById('runHistoryBody');
const runHistoryEmpty = document.getElementById('runHistoryEmpty');
const aiSummaryButton = document.getElementById('aiSummaryButton');
const aiSummaryHint = document.getElementById('aiSummaryHint');
const aiSummaryPanel = document.getElementById('aiSummaryPanel');
const aiSummaryText = document.getElementById('aiSummaryText');
const aiRootCauseText = document.getElementById('aiRootCauseText');
const aiSuggestedFixText = document.getElementById('aiSuggestedFixText');
const aiClassificationText = document.getElementById('aiClassificationText');
const agentFixButton = document.getElementById('agentFixButton');
const agentFixHint = document.getElementById('agentFixHint');
const agentTracePanel = document.getElementById('agentTracePanel');
const agentTraceList = document.getElementById('agentTraceList');
const agentFixPanel = document.getElementById('agentFixPanel');
const agentFixFile = document.getElementById('agentFixFile');
const agentFixExplanation = document.getElementById('agentFixExplanation');
const agentFixContent = document.getElementById('agentFixContent');
const agentApplyFixButton = document.getElementById('agentApplyFixButton');
const agentApplyStatus = document.getElementById('agentApplyStatus');
const chatWidget = document.getElementById('chatWidget');
const chatToggleButton = document.getElementById('chatToggleButton');
const chatCloseButton = document.getElementById('chatCloseButton');
const chatPanel = document.getElementById('chatPanel');
const chatStatusDot = document.getElementById('chatStatusDot');
const chatStatusLabel = document.getElementById('chatStatusLabel');
const chatMessages = document.getElementById('chatMessages');
const chatHint = document.getElementById('chatHint');
const chatForm = document.getElementById('chatForm');
const chatInput = document.getElementById('chatInput');
const chatSendButton = document.getElementById('chatSendButton');
let currentRepoPath = null;
let currentRepoUrl = null;
let currentFramework = null;
let aiConfigured = false;
let buildLogLines = [];
let currentWorkflowMode = 'github';
let currentWorkflowFilesByProvider = { github: [], jenkins: [], local: [] };
let currentWorkflowFiles = [];
const featuresText = document.getElementById('featuresText');
const missingText = document.getElementById('missingText');
const insightsText = document.getElementById('insightsText');

function getCompatibleWorkflowFiles(provider) {
  if (provider === 'github') {
    return currentWorkflowFilesByProvider.github || [];
  }
  if (provider === 'jenkins') {
    return currentWorkflowFilesByProvider.jenkins || [];
  }
  if (provider === 'gitlab') {
    return currentWorkflowFilesByProvider.gitlab || [];
  }
  return currentWorkflowFilesByProvider.local || currentWorkflowFiles || [];
}

function renderWorkflowOptions(provider, preferredValue) {
  const compatibleFiles = getCompatibleWorkflowFiles(provider);
  const previousValue = preferredValue || workflowSelect.value;

  workflowSelect.innerHTML = '';

  if (!compatibleFiles.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = provider === 'jenkins'
      ? 'No Jenkins-compatible workflow found'
      : 'No compatible GitHub workflow found';
    workflowSelect.appendChild(option);
    workflowSelect.disabled = true;
    runWorkflowButton.disabled = true;
    return [];
  }

  compatibleFiles.forEach((workflow) => {
    const option = document.createElement('option');
    option.value = workflow;
    option.textContent = workflow;
    workflowSelect.appendChild(option);
  });

  const selectedValue = compatibleFiles.includes(previousValue) ? previousValue : compatibleFiles[0];
  workflowSelect.value = selectedValue;
  workflowSelect.disabled = false;
  runWorkflowButton.disabled = false;
  return compatibleFiles;
}

function updateRerunButtonState() {
  if (rerunLastSuccessButton) {
    rerunLastSuccessButton.disabled = !currentRepoPath;
  }
  if (rerunLastFailedButton) {
    rerunLastFailedButton.disabled = !currentRepoPath;
  }
}

function renderTree(nodes, container, depth = 0) {
  container.innerHTML = '';
  const list = document.createElement('ul');
  list.classList.add('tree-list');

  nodes.forEach((item) => {
    const node = document.createElement('li');
    node.classList.add('tree-node', item.type);

    if (item.type === 'directory') {
      const details = document.createElement('details');
      if (depth === 0) {
        details.open = true;
      }
      const summaryEl = document.createElement('summary');
      summaryEl.textContent = item.name;
      details.appendChild(summaryEl);

      if (item.children && item.children.length) {
        const childContainer = document.createElement('div');
        childContainer.classList.add('tree-children');
        renderTree(item.children, childContainer, depth + 1);
        details.appendChild(childContainer);
      }

      node.appendChild(details);
    } else {
      node.textContent = item.name;
    }

    list.appendChild(node);
  });

  container.appendChild(list);
  updateRepoStats(nodes);
  tagFileTypes();
}

// function updateSummary(summary) {
//   summaryText.textContent = summary.summary || 'No summary available.';
//   featuresText.textContent = summary.features || 'No features detected.';
//   missingText.textContent = summary.missing || 'Nothing missing detected.';
//   insightsText.textContent = summary.insights || 'No insights available yet.';
// }



// function updateSummary(summary) {
//   // Summary text
//   summaryText.textContent = summary.summary || 'No summary available.';

//   // Features tested → extract only .feature files
//   if (typeof summary.features === 'string') {
//     const featureFiles = summary.features
//       .split(/\s+/) // split on whitespace/newlines
//       .filter(f => f.includes('.feature')); // keep only .feature files

//     featuresText.innerHTML = featureFiles.length
//       ? featureFiles.join('<br>')
//       : 'No features detected.';
//   } else {
//     featuresText.textContent = summary.features || 'No features detected.';
//   }

//   // Missing coverage
//   missingText.textContent = summary.missing || 'Nothing missing detected.';

//   // Actionable insights → split on commas/newlines
//   if (typeof summary.insights === 'string') {
//     insightsText.innerHTML = summary.insights
//       .split(/,|\n/)
//       .map(i => i.trim())
//       .filter(i => i.length > 0)
//       .join('<br>');
//   } else {
//     insightsText.textContent = summary.insights || 'No insights available yet.';
//   }
// }
function updateSummary(summary) {
  // Summary text
  summaryText.textContent = summary.summary || 'No summary available.';

  // Features tested → extract only .feature files and show as bullet points
  if (typeof summary.features === 'string') {
    const featureFiles = summary.features
      .split(/\s+/) // split on whitespace/newlines
      .map(f => f.trim())
      .filter(f => f.includes('.feature')); // keep only .feature files

    if (featureFiles.length > 0) {
      featuresText.innerHTML =
        '<ul style="margin:0;padding-left:20px;list-style-type:disc;">' +
        featureFiles.map(f => `<li style="margin-bottom:4px;">${f}</li>`).join('') +
        '</ul>';
    } else {
      featuresText.textContent = 'No features detected.';
    }
  } else {
    featuresText.textContent = summary.features || 'No features detected.';
  }

  // Missing coverage
  missingText.textContent = summary.missing || 'Nothing missing detected.';

  // Actionable insights → split on commas/newlines and show as bullet points
  if (typeof summary.insights === 'string') {
    const insights = summary.insights
      .split(/,|\n/)
      .map(i => i.trim())
      .filter(i => i.length > 0);

    if (insights.length > 0) {
      insightsText.innerHTML =
        '<ul style="margin:0;padding-left:20px;list-style-type:disc;">' +
        insights.map(i => `<li style="margin-bottom:4px;">${i}</li>`).join('') +
        '</ul>';
    } else {
      insightsText.textContent = 'No insights available yet.';
    }
  } else {
    insightsText.textContent = summary.insights || 'No insights available yet.';
  }
}


function renderRunHistory(runs) {
  if (!recentRunsSection || !runHistoryBody) return;
  recentRunsSection.classList.remove('hidden');
  runHistoryBody.innerHTML = '';

  if (!runs || !runs.length) {
    if (runHistoryEmpty) runHistoryEmpty.classList.remove('hidden');
    return;
  }
  if (runHistoryEmpty) runHistoryEmpty.classList.add('hidden');

  runs.forEach((run) => {
    const row = document.createElement('tr');
    const statusClass = run.status === 'Passed' ? 'passed' : run.status === 'Failed' ? 'failed' : 'error';
    const dateLabel = run.date ? new Date(run.date).toLocaleString() : '—';
    const testsLabel = typeof run.tests === 'number' ? run.tests : '—';

    if (run.reportUrl) {
      row.classList.add('has-report');
    }

    row.innerHTML = `
      <td>#${run.runNumber}</td>
      <td>${dateLabel}</td>
      <td>${testsLabel}</td>
      <td><span class="run-status-pill ${statusClass}">${run.status}</span></td>
    `;

    if (run.reportUrl) {
      row.addEventListener('click', () => {
        window.open(run.reportUrl, '_blank', 'noopener');
      });
    }

    runHistoryBody.appendChild(row);
  });
}

async function loadRunHistory(repoUrl) {
  if (!repoUrl || !recentRunsSection) return;
  try {
    const payload = await fetchJsonOrText(`/api/run-history?repoUrl=${encodeURIComponent(repoUrl)}`);
    renderRunHistory(payload && payload.runs);
  } catch (error) {
    renderRunHistory([]);
  }
}

async function fetchJsonOrText(url, options) {
  const response = await fetch(url, options);
  const text = await response.text();
  let data = null;
  try {
    data = JSON.parse(text);
  } catch (err) {
    data = null;
  }
  if (!response.ok) {
    const message = data && data.error ? data.error : text || `Request failed with status ${response.status}`;
    throw new Error(message.trim());
  }
  return data ?? text;
}

// Shows an error message plus a small "Ask ClassMate" quick-action button, so
// spelling mistakes in a repo URL, or a failed scan/build/run, can be handed
// straight to the AI assistant for an explanation instead of just a raw string.
function renderErrorWithAssistant(el, message) {
  el.textContent = '';
  const textSpan = document.createElement('span');
  textSpan.textContent = `Error: ${message}`;
  el.appendChild(textSpan);
  if (typeof openChatWithMessage === 'function') {
    const askButton = document.createElement('button');
    askButton.type = 'button';
    askButton.className = 'ask-classmate-link';
    askButton.textContent = '🤖 Ask ClassMate';
    askButton.addEventListener('click', () => {
      openChatWithMessage(`I got this error: "${message}". Can you help me understand what went wrong and how to fix it?`);
    });
    el.appendChild(document.createElement('br'));
    el.appendChild(askButton);
  }
}

function setGithubTokenStatus(message, isError = false) {
  githubTokenStatus.textContent = message;
  githubTokenStatus.style.color = isError ? '#b91c1c' : '#0f5750';
}

function createReportLinks(repoPath, files) {
  reportLinks.innerHTML = '';
  files.forEach((file) => {
    const link = document.createElement('a');
    link.href = `/api/report?repoPath=${encodeURIComponent(repoPath)}&file=${encodeURIComponent(file)}`;
    link.target = '_blank';
    link.textContent = file;
    reportLinks.appendChild(link);
  });
}

function createArtifactLinks(repoPath, files) {
  artifactLinks.innerHTML = '';
  files.forEach((file) => {
    const link = document.createElement('a');
    link.href = `/api/report?repoPath=${encodeURIComponent(repoPath)}&file=${encodeURIComponent(file)}`;
    link.target = '_blank';
    link.textContent = file;
    artifactLinks.appendChild(link);
  });
}

function downloadReport(repoPath, format) {
  const url = `/api/export-report?repoPath=${encodeURIComponent(repoPath)}&format=${encodeURIComponent(format)}`;
  fetch(url)
    .then((response) => {
      if (!response.ok) {
        throw new Error('Unable to generate report.');
      }
      return response.blob();
    })
    .then((blob) => {
      const extension = format === 'excel' ? 'xls' : format;
      const filename = `qa-report.${extension}`;
      const link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = filename;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(link.href), 10000);
    })
    .catch((err) => {
      console.error(err);
      alert('Report export failed.');
    });
}

window.addEventListener('load', () => {
  const savedUrl = sessionStorage.getItem('qaRepoUrl');
  if (savedUrl) {
    repoUrlInput.value = savedUrl;
  }
  const savedToken = sessionStorage.getItem('qaRepoAccessToken');
  if (savedToken && repoAccessToken) {
    repoAccessToken.value = savedToken;
  }
  workflowSelect.disabled = true;
  runWorkflowButton.disabled = true;
  updateRerunButtonState();
  reportMenu.classList.add('hidden');
  ciConfig.classList.add('hidden');
});

repoUrlInput.addEventListener('input', () => {
  sessionStorage.setItem('qaRepoUrl', repoUrlInput.value.trim());
});

if (repoAccessToken) {
  repoAccessToken.addEventListener('input', () => {
    sessionStorage.setItem('qaRepoAccessToken', repoAccessToken.value.trim());
  });
}

ciProvider.addEventListener('change', async () => {
  const choice = ciProvider.value;
  const isGitHub = choice === 'github';
  const isJenkins = choice === 'jenkins';
  const isGitLab = choice === 'gitlab';
  githubConfig.classList.toggle('hidden', !isGitHub);
  jenkinsConfig.classList.toggle('hidden', !isJenkins);
  gitlabConfig.classList.toggle('hidden', !isGitLab);
  ciConfig.classList.toggle('hidden', choice === 'local');
  if (!isGitHub) {
    setGithubTokenStatus('');
  }
  runWorkflowButton.textContent = choice === 'local'
    ? 'Run Workflow'
    : choice === 'github'
      ? 'Trigger GitHub Actions'
      : choice === 'jenkins'
        ? 'Trigger Jenkins Job'
        : 'Trigger GitLab Pipeline';
  ciProviderHint.textContent = choice === 'local'
    ? 'Run the workflow locally in sandboxed Docker.'
    : choice === 'github'
      ? 'Trigger GitHub Actions remotely using a personal access token.'
      : choice === 'jenkins'
        ? 'Trigger a Jenkins job using the provided Jenkins server and credentials.'
        : 'Trigger a GitLab CI pipeline using a personal access token with api scope.';
  if (currentRepoPath) {
    const files = renderWorkflowOptions(choice);
    if (choice === 'github' && files.length) {
      validateWorkflowSupport();
    } else if (choice === 'jenkins' && files.length) {
      setWorkflowSupportMessage('Jenkins-compatible workflow files are shown only.');
    } else if (choice === 'gitlab' && files.length) {
      setWorkflowSupportMessage('GitLab CI file detected. It will be triggered through the GitLab pipeline API.');
    } else if (choice === 'local' && files.length) {
      setWorkflowSupportMessage('Compatible workflow files are shown for the selected provider.');
    } else {
      setWorkflowSupportMessage('No compatible workflow files found for this CI provider.', true);
    }
    updateRerunButtonState();
  }
});


function resetBuildOutput() {
  buildLog.textContent = '';
  buildStatus.textContent = '';
  artifactLinks.innerHTML = '';
}

function setWorkflowSupportMessage(message, isError = false) {
  workflowSupportText.textContent = message;
  workflowSupportText.classList.toggle('hidden', !message);
  workflowSupportText.style.color = isError ? '#b91c1c' : '#0f766e';
}

function setGithubTokenStatus(message, isError = false) {
  githubTokenStatus.textContent = message;
  githubTokenStatus.style.color = isError ? '#b91c1c' : '#0f5750';
}

async function generateGithubToken() {
  const username = githubUsername.value.trim();
  const hasPassword = Boolean(githubPassword.value);
  if (!username || !hasPassword) {
    setGithubTokenStatus('Paste a GitHub PAT in the PAT field. Username and password are not used to generate one here.', true);
    githubToken.focus();
    return;
  }

  setGithubTokenStatus('GitHub no longer supports PAT creation from username and password in this app. Paste a PAT manually in the GitHub PAT field.', true);
  githubToken.focus();
}

async function validateWorkflowSupport() {
  if (currentRepoPath && !getCompatibleWorkflowFiles(ciProvider.value).length) {
    setWorkflowSupportMessage('No compatible workflow files found for this CI provider.', true);
    return;
  }

  if (!currentRepoPath || !workflowSelect.value) {
    setWorkflowSupportMessage('');
    currentWorkflowMode = ciProvider.value === 'local' ? 'local' : 'github';
    return;
  }

  if (ciProvider.value === 'local') {
    currentWorkflowMode = 'local';
    setWorkflowSupportMessage('Select GitHub Actions or Jenkins to validate the selected workflow file.');
    return;
  }

  if (ciProvider.value === 'jenkins') {
    currentWorkflowMode = 'jenkins';
    setWorkflowSupportMessage('Jenkins selected. Jenkinsfile will be triggered through Jenkins instead of GitHub dispatch.');
    return;
  }

  if (ciProvider.value === 'gitlab') {
    currentWorkflowMode = 'gitlab';
    setWorkflowSupportMessage('GitLab selected. The pipeline will be triggered through the GitLab API for the chosen ref.');
    return;
  }

  if (workflowSelect.value.toLowerCase().endsWith('jenkinsfile')) {
    currentWorkflowMode = 'local';
    setWorkflowSupportMessage('Jenkinsfile selected. Switch the CI provider to Jenkins to run this pipeline.', true);
    return;
  }

  try {
    const result = await fetchJsonOrText(`/api/workflow-support?repoPath=${encodeURIComponent(currentRepoPath)}&workflowFile=${encodeURIComponent(workflowSelect.value)}&provider=github`);
    currentWorkflowMode = 'github';
    if (typeof result === 'object' && !result.supported) {
      setWorkflowSupportMessage(result.message || 'Add workflow_dispatch to trigger this workflow from the dashboard.', true);
    } else {
      setWorkflowSupportMessage(result.message || 'Workflow supports GitHub dispatch triggers.');
    }
  } catch (error) {
    currentWorkflowMode = 'github';
    setWorkflowSupportMessage(error.message, true);
  }
}

scanForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  const repoUrl = repoUrlInput.value.trim();
  const repoToken = repoAccessToken ? repoAccessToken.value.trim() : '';
  if (!repoUrl) return;

  scanStatus.textContent = 'Cloning repository and analyzing...';
  repoMeta.classList.add('hidden');
  structureSection.classList.add('hidden');
  reportSection.classList.add('hidden');
  summarySection.classList.add('hidden');
  if (rerunLastSuccessButton) rerunLastSuccessButton.disabled = true;
  if (rerunLastFailedButton) rerunLastFailedButton.disabled = true;
  sessionStorage.setItem('qaRepoUrl', repoUrl);

  try {
    const payload = await fetchJsonOrText('/api/scan', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repoUrl, authToken: repoToken, gitlabToken: repoToken })
    });
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid response from scan endpoint.');
    }

    currentRepoPath = payload.repoPath;
    currentRepoUrl = payload.repoUrl;
    currentFramework = payload.framework || null;
    repoNameEl.textContent = payload.repoName;
    repoUrlInput.value = repoUrl;
    sessionStorage.setItem('qaRepoUrl', repoUrl);
    renderTree(payload.structure, repoStructure);
    createReportLinks(currentRepoPath, payload.reportLinks);
    updateSummary(payload.summary);

    currentWorkflowFiles = payload.workflowFiles || [];
    currentWorkflowFilesByProvider = payload.workflowFilesByProvider || { github: [], jenkins: [], local: currentWorkflowFiles };

    renderWorkflowOptions(ciProvider.value, payload.workflowFilesByProvider?.[ciProvider.value]?.[0]);
    updateRerunButtonState();

    scanStatus.textContent = 'Repository scan completed successfully.';
    repoMeta.classList.remove('hidden');
    structureSection.classList.remove('hidden');
    summarySection.classList.remove('hidden');
    reportSection.classList.add('hidden');
    buildSection.classList.add('hidden');
    await validateWorkflowSupport();
    loadRunHistory(currentRepoUrl);
  } catch (error) {
    renderErrorWithAssistant(scanStatus, error.message);
    updateRerunButtonState();
  }
});

if (runTestsButton) {
  runTestsButton.addEventListener('click', async () => {
    if (!currentRepoPath) return;
    runStatus.textContent = 'Running tests inside Docker sandbox...';
    reportSection.classList.remove('hidden');
    testOutput.textContent = '';
    reportLinks.innerHTML = '';

    try {
      const payload = await fetchJsonOrText('/api/run', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repoPath: currentRepoPath, repoUrl: currentRepoUrl })
      });
      if (!payload || typeof payload !== 'object') {
        throw new Error('Invalid response from run endpoint.');
      }

      runStatus.textContent = 'Test run completed.';
      testOutput.textContent = payload.output || 'No output captured.';
      createReportLinks(currentRepoPath, payload.reportFiles);
      updateSummary(payload.summary);
      loadRunHistory(currentRepoUrl);
    } catch (error) {
      renderErrorWithAssistant(runStatus, error.message);
      loadRunHistory(currentRepoUrl);
    }
  });
}

if (rerunLastSuccessButton) {
  rerunLastSuccessButton.addEventListener('click', async () => {
    if (!currentRepoPath || ciProvider.value !== 'github') {
      buildStatus.textContent = 'Scan a repository and switch to GitHub Actions first.';
      return;
    }
    if (!githubToken.value.trim()) {
      buildStatus.textContent = 'Enter a GitHub token with actions permissions to rerun the last successful build.';
      return;
    }

    buildSection.classList.remove('hidden');
    buildStatus.textContent = 'Finding the last successful GitHub Actions run...';
    buildLogLines = [];
    buildLog.innerHTML = '';
    artifactLinks.innerHTML = '';
    pipelineWebLink.classList.add('hidden');
    pipelineWebLink.innerHTML = '';

    try {
      const trigger = await fetchJsonOrText('/api/github/rerun-latest-success', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoUrl: currentRepoUrl,
          workflowFile: workflowSelect.value,
          githubToken: githubToken.value.trim()
        })
      });

      if (!trigger || !trigger.streamId) {
        throw new Error('Rerun request did not return a stream ID.');
      }

      buildStatus.textContent = 'Rerun requested. Waiting for status updates and live logs...';
      consumePipelineStream(trigger.streamId);
    } catch (error) {
      renderErrorWithAssistant(buildStatus, error.message);
    }
  });
}

if (rerunLastFailedButton) {
  rerunLastFailedButton.addEventListener('click', async () => {
    if (!currentRepoPath || ciProvider.value !== 'github') {
      buildStatus.textContent = 'Scan a repository and switch to GitHub Actions first.';
      return;
    }
    if (!githubToken.value.trim()) {
      buildStatus.textContent = 'Enter a GitHub token with actions permissions to rerun the last failed build.';
      return;
    }

    buildSection.classList.remove('hidden');
    buildStatus.textContent = 'Finding the last failed GitHub Actions run...';
    buildLogLines = [];
    buildLog.innerHTML = '';
    artifactLinks.innerHTML = '';
    pipelineWebLink.classList.add('hidden');
    pipelineWebLink.innerHTML = '';

    try {
      const trigger = await fetchJsonOrText('/api/github/rerun-latest-failed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoUrl: currentRepoUrl,
          workflowFile: workflowSelect.value,
          githubToken: githubToken.value.trim()
        })
      });

      if (!trigger || !trigger.streamId) {
        throw new Error('Rerun request did not return a stream ID.');
      }

      buildStatus.textContent = 'Rerun requested. Waiting for status updates and live logs...';
      consumePipelineStream(trigger.streamId);
    } catch (error) {
      renderErrorWithAssistant(buildStatus, error.message);
    }
  });
}

workflowSelect.addEventListener('change', () => {
  validateWorkflowSupport();
});

reportMenuButton.addEventListener('click', (event) => {
  event.stopPropagation();
  reportMenu.classList.toggle('hidden');
});

document.addEventListener('click', () => {
  reportMenu.classList.add('hidden');
});

const downloadCsvButton = document.getElementById('downloadCsv');
const downloadExcelButton = document.getElementById('downloadExcel');
const downloadHtmlButton = document.getElementById('downloadHtml');
const downloadPdfButton = document.getElementById('downloadPdf');

function bindReportDownloadButtons() {
  if (!downloadCsvButton || !downloadExcelButton || !downloadHtmlButton || !downloadPdfButton) return;

  downloadCsvButton.addEventListener('click', () => {
    if (!currentRepoPath) {
      alert('Please scan a repository first.');
      return;
    }
    reportMenu.classList.add('hidden');
    downloadReport(currentRepoPath, 'csv');
  });

  downloadExcelButton.addEventListener('click', () => {
    if (!currentRepoPath) {
      alert('Please scan a repository first.');
      return;
    }
    reportMenu.classList.add('hidden');
    downloadReport(currentRepoPath, 'excel');
  });

  downloadHtmlButton.addEventListener('click', () => {
    if (!currentRepoPath) {
      alert('Please scan a repository first.');
      return;
    }
    reportMenu.classList.add('hidden');
    downloadReport(currentRepoPath, 'html');
  });

  downloadPdfButton.addEventListener('click', () => {
    if (!currentRepoPath) {
      alert('Please scan a repository first.');
      return;
    }
    reportMenu.classList.add('hidden');
    downloadReport(currentRepoPath, 'pdf');
  });
}

bindReportDownloadButtons();

generatePatButton.addEventListener('click', generateGithubToken);

runWorkflowButton.addEventListener('click', async () => {
  if (!currentRepoPath) return;
  if (!workflowSelect.value) {
    buildStatus.textContent = 'No workflow selected. Please choose a workflow YAML file.';
    return;
  }

  const provider = ciProvider.value;
  const payload = {
    provider,
    repoPath: currentRepoPath,
    repoUrl: currentRepoUrl,
    workflowFile: workflowSelect.value,
    githubToken: githubToken.value.trim(),
    githubUsername: githubUsername.value.trim(),
    githubPassword: githubPassword.value.trim(),
    githubOtp: githubOtp ? githubOtp.value.trim() : undefined,
    jenkinsUrl: jenkinsUrl.value.trim(),
    jenkinsJobName: jenkinsJobName.value.trim(),
    jenkinsUser: jenkinsUser.value.trim(),
    jenkinsToken: jenkinsToken.value.trim(),
    gitlabUrl: gitlabUrl.value.trim(),
    gitlabProjectId: gitlabProjectId.value.trim(),
    gitlabRef: gitlabRef.value.trim() || 'main',
    gitlabToken: gitlabToken.value.trim()
  };

  if (provider === 'github' && currentWorkflowMode !== 'local' && !payload.githubToken && payload.githubUsername && payload.githubPassword) {
    await generateGithubToken();
    payload.githubToken = githubToken.value.trim();
  }

  if (provider === 'github' && currentWorkflowMode !== 'local' && !payload.githubToken) {
    buildStatus.textContent = 'Enter a GitHub token or generate one from credentials to trigger GitHub Actions.';
    return;
  }

  if (provider === 'jenkins' && (!payload.jenkinsUrl || !payload.jenkinsJobName || !payload.jenkinsUser || !payload.jenkinsToken)) {
    buildStatus.textContent = 'Fill all Jenkins fields before triggering the job.';
    return;
  }

  if (provider === 'gitlab' && (!payload.gitlabUrl || !payload.gitlabProjectId || !payload.gitlabToken)) {
    buildStatus.textContent = 'Fill the GitLab URL, project ID and token before triggering the pipeline.';
    return;
  }

  buildSection.classList.remove('hidden');
  buildStatus.textContent = provider === 'local'
    ? 'Starting local workflow run...'
    : `Triggering ${provider === 'github' ? 'GitHub Actions' : provider === 'jenkins' ? 'Jenkins' : 'GitLab CI'} pipeline...`;
  buildLogLines = [];
  buildLog.innerHTML = '';
  artifactLinks.innerHTML = '';
  pipelineWebLink.classList.add('hidden');
  pipelineWebLink.innerHTML = '';

  if (provider === 'local') {
    const eventSource = new EventSource(`/api/build-stream?provider=${encodeURIComponent(provider)}&repoPath=${encodeURIComponent(currentRepoPath)}&workflowFile=${encodeURIComponent(workflowSelect.value)}&repoUrl=${encodeURIComponent(currentRepoUrl || '')}`);
    eventSource.addEventListener('log', (event) => {
      const rawData = event.data.replace(/\r\n/g, '\n');
      const lines = rawData.split('\n').filter((line) => line.trim() !== '');
      lines.forEach((line) => {
        buildLogLines.push(line);
        appendBuildLogLine(line);
      });
      buildLog.scrollTop = buildLog.scrollHeight;
    });

    eventSource.addEventListener('done', (event) => {
      const payload = JSON.parse(event.data);
      buildStatus.textContent = `Workflow build finished with exit code ${payload.code}.`;
      if (payload.artifacts && payload.artifacts.length) {
        createArtifactLinks(currentRepoPath, payload.artifacts);
      } else {
        artifactLinks.textContent = 'No artifacts were detected after build execution.';
      }
      loadRunHistory(currentRepoUrl);
      enableAiSummary(payload.code === 0 ? 'Passed' : 'Failed');
      eventSource.close();
    });

    eventSource.onerror = () => {
      buildStatus.textContent = 'Workflow build connection lost or failed. Refresh and try again.';
      eventSource.close();
    };
    return;
  }

  startRemotePipeline(payload);
});

async function startRemotePipeline(payload) {
  try {
    const trigger = await fetchJsonOrText('/api/pipeline-trigger', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!trigger || !trigger.streamId) {
      throw new Error('Pipeline trigger did not return a stream ID.');
    }

    buildStatus.textContent = 'Pipeline triggered. Waiting for status updates and live logs...';
    consumePipelineStream(trigger.streamId);
  } catch (error) {
    renderErrorWithAssistant(buildStatus, error.message);
  }
}

function consumePipelineStream(streamId) {
  const eventSource = new EventSource(`/api/pipeline-stream?streamId=${encodeURIComponent(streamId)}`);

  eventSource.addEventListener('meta', (event) => {
    const meta = JSON.parse(event.data);
    if (meta.webUrl) {
      pipelineWebLink.classList.remove('hidden');
      pipelineWebLink.innerHTML = `Pipeline: <a href="${meta.webUrl}" target="_blank" rel="noreferrer">${meta.webUrl}</a>`;
    }
  });

  eventSource.addEventListener('log', (event) => {
    const rawData = event.data.replace(/\\n/g, '\n');
    const lines = rawData.split('\n').filter((line) => line.trim() !== '');
    lines.forEach((line) => {
      buildLogLines.push(line);
      appendBuildLogLine(line);
    });
    buildLog.scrollTop = buildLog.scrollHeight;
  });

  eventSource.addEventListener('done', (event) => {
    const result = JSON.parse(event.data);
    if (result.webUrl) {
      pipelineWebLink.classList.remove('hidden');
      pipelineWebLink.innerHTML = `Pipeline: <a href="${result.webUrl}" target="_blank" rel="noreferrer">${result.webUrl}</a>`;
    }
    buildStatus.textContent = result.status === 'success'
      ? 'Pipeline completed successfully.'
      : result.status === 'error'
        ? `Pipeline could not complete: ${result.error || 'Unknown error.'}`
        : `Pipeline finished with status: ${result.status}.`;

    renderPipelineArtifactLinks(result.streamId, result.artifacts || []);
    loadRunHistory(currentRepoUrl);
    enableAiSummary(result.status === 'success' ? 'Passed' : result.status === 'error' ? 'Error' : 'Failed');
    eventSource.close();
  });

  eventSource.onerror = () => {
    buildStatus.textContent = 'Pipeline log connection lost or failed. Refresh and try again.';
    eventSource.close();
  };

  return eventSource;
}

function renderPipelineArtifactLinks(streamId, artifacts) {
  artifactLinks.innerHTML = '';
  if (!artifacts.length) {
    artifactLinks.textContent = 'No report/artifact files were published by this pipeline run.';
    return;
  }
  artifacts.forEach((artifact, index) => {
    const link = document.createElement('a');
    link.href = `/api/pipeline-artifact?streamId=${encodeURIComponent(streamId)}&index=${index}`;
    link.textContent = artifact.name;
    link.target = '_blank';
    artifactLinks.appendChild(link);
  });
}

logSearchInput.addEventListener('input', () => {
  filterBuildLog();
});


function appendBuildLogLine(line) {
  const entry = document.createElement('div');
  entry.classList.add('log-line');
  const trimmed = line.trim();

  if (trimmed.startsWith('::stage::')) {
    entry.classList.add('log-stage');
    entry.textContent = trimmed.replace(/^::stage::/, '').trim();
  } else if (trimmed.startsWith('::error::')) {
    entry.classList.add('log-error');
    entry.textContent = trimmed.replace(/^::error::/, '').trim();
  } else if (trimmed.startsWith('::warning::')) {
    entry.classList.add('log-warning');
    entry.textContent = trimmed.replace(/^::warning::/, '').trim();
  } else {
    entry.textContent = line;
  }
  buildLog.appendChild(entry);
}

function filterBuildLog() {
  const query = logSearchInput.value.trim().toLowerCase();
  buildLog.innerHTML = '';
  const lines = buildLogLines.filter((line) => !query || line.toLowerCase().includes(query));
  lines.forEach((line) => appendBuildLogLine(line));
}

// ---------------------------------------------------------------------------
// AI Root Cause Analysis: sends the collected build/pipeline log lines to the
// backend, which calls an LLM (OpenAI-compatible API) and returns a plain-
// English summary, root cause, suggested fix, and flaky classification.
// ---------------------------------------------------------------------------
let lastRunStatus = null;

async function checkAiStatus() {
  try {
    const status = await fetchJsonOrText('/api/ai-status');
    aiConfigured = Boolean(status && status.configured);
    aiSummaryHint.textContent = aiConfigured
      ? `AI analysis powered by ${status.model}.`
      : 'AI analysis is not configured. Set OPENAI_API_KEY on the server to enable it.';
    if (chatStatusDot) {
      chatStatusDot.classList.toggle('online', aiConfigured);
      chatStatusDot.classList.toggle('offline', !aiConfigured);
      chatStatusDot.title = aiConfigured ? `ClassMate is online, powered by ${status.model}` : 'ClassMate is not configured';
    }
    if (chatStatusLabel) {
      chatStatusLabel.textContent = aiConfigured ? 'Connected' : 'Not connected';
      chatStatusLabel.classList.toggle('online', aiConfigured);
      chatStatusLabel.classList.toggle('offline', !aiConfigured);
    }
    if (chatHint) {
      chatHint.textContent = aiConfigured
        ? 'Ask ClassMate about pipeline triggers, repo access, or the currently scanned repo.'
        : 'ClassMate is not configured. Set OPENAI_API_KEY on the server to enable it.';
    }
    if (chatInput) chatInput.disabled = !aiConfigured;
    if (chatSendButton) chatSendButton.disabled = !aiConfigured;
  } catch (error) {
    aiConfigured = false;
    aiSummaryHint.textContent = 'Could not reach the AI status endpoint.';
    if (chatStatusDot) {
      chatStatusDot.classList.remove('online');
      chatStatusDot.classList.add('offline');
    }
    if (chatStatusLabel) {
      chatStatusLabel.textContent = 'Not connected';
      chatStatusLabel.classList.remove('online');
      chatStatusLabel.classList.add('offline');
    }
    if (chatHint) chatHint.textContent = 'Could not reach ClassMate right now.';
    if (chatInput) chatInput.disabled = true;
    if (chatSendButton) chatSendButton.disabled = true;
  }
}

function enableAiSummary(status) {
  lastRunStatus = status;
  aiSummaryPanel.classList.add('hidden');
  aiSummaryButton.disabled = buildLogLines.length === 0;
  if (agentFixButton) {
    agentFixButton.disabled = buildLogLines.length === 0;
  }
  if (agentTracePanel) agentTracePanel.classList.add('hidden');
  if (agentFixPanel) agentFixPanel.classList.add('hidden');
}

if (aiSummaryButton) {
  aiSummaryButton.addEventListener('click', async () => {
    if (!buildLogLines.length) {
      aiSummaryHint.textContent = 'No build logs available yet. Run a workflow first.';
      return;
    }

    aiSummaryButton.disabled = true;
    aiSummaryButton.textContent = 'Analyzing...';
    aiSummaryHint.textContent = '';

    try {
      const payload = await fetchJsonOrText('/api/ai-log-summary', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          logs: buildLogLines.join('\n'),
          framework: currentFramework,
          status: lastRunStatus,
          repoName: currentRepoUrl
        })
      });

      const result = payload.result || {};
      aiSummaryText.textContent = result.summary || 'No summary returned.';
      aiRootCauseText.textContent = result.rootCause || 'Not available.';
      aiSuggestedFixText.textContent = result.suggestedFix || 'Not available.';
      const classificationParts = [];
      if (typeof result.flaky === 'boolean') {
        classificationParts.push(result.flaky ? 'Likely flaky' : 'Likely a real failure');
      }
      if (result.confidence) {
        classificationParts.push(`confidence: ${result.confidence}`);
      }
      aiClassificationText.textContent = classificationParts.join(' · ') || 'Not available.';
      aiClassificationText.className = result.flaky ? 'ai-flaky' : 'ai-not-flaky';
      aiSummaryPanel.classList.remove('hidden');
    } catch (error) {
      aiSummaryHint.textContent = `Error: ${error.message}`;
    } finally {
      aiSummaryButton.disabled = false;
      aiSummaryButton.textContent = '🤖 AI Root Cause Analysis';
    }
  });
}

checkAiStatus();
// Live connection status: re-check periodically so the Connected/Not connected
// label and dot stay accurate without requiring a page reload.
setInterval(checkAiStatus, 30000);

// Auto-open ClassMate once when the dashboard first loads so users notice it.
window.addEventListener('load', () => {
  if (chatPanel && chatPanel.classList.contains('hidden')) {
    chatPanel.classList.remove('hidden');
    if (!chatMessages.childElementCount) appendChatGreeting();
  }
});

// ---------------------------------------------------------------------------
// Agentic Auto-Fix: kicks off a server-side tool-calling agent that explores
// the sandbox repo (list/read/search) and streams its investigation steps
// live, then proposes a concrete file fix that can be applied with one click.
// ---------------------------------------------------------------------------
let latestAgentFix = null;

function appendAgentTraceStep(step) {
  const li = document.createElement('li');
  li.classList.add('agent-trace-item');

  let icon = '🤖';
  let text = '';
  const timing = typeof step.durationMs === 'number' ? ` (${step.durationMs}ms)` : '';
  if (step.type === 'start') {
    icon = '🚀';
    text = step.content;
  } else if (step.type === 'tool_call') {
    icon = step.name === 'list_directory' ? '📁' : step.name === 'read_file' ? '📄' : step.name === 'search_repo' ? '🔎' : '🛠️';
    text = `${step.name}(${JSON.stringify(step.args || {})}) → ${step.resultSummary || ''}${timing}`;
  } else if (step.type === 'fix_proposed') {
    icon = '✅';
    text = `Proposed fix for ${step.filePath}: ${step.explanation}`;
  } else if (step.type === 'thought') {
    icon = '💭';
    text = `${step.content}${timing}`;
  }

  const iconSpan = document.createElement('span');
  iconSpan.classList.add('agent-trace-icon');
  iconSpan.textContent = icon;

  const textSpan = document.createElement('span');
  textSpan.classList.add('agent-trace-text');
  textSpan.textContent = text;

  li.appendChild(iconSpan);
  li.appendChild(textSpan);
  agentTraceList.appendChild(li);
  agentTraceList.scrollTop = agentTraceList.scrollHeight;
}

if (agentFixButton) {
  agentFixButton.addEventListener('click', async () => {
    if (!buildLogLines.length || !currentRepoPath) {
      agentFixHint.textContent = 'No build logs available yet. Run a workflow first.';
      return;
    }

    agentFixButton.disabled = true;
    agentFixButton.textContent = 'Investigating...';
    agentFixHint.textContent = '';
    agentTraceList.innerHTML = '';
    agentTracePanel.classList.remove('hidden');
    agentFixPanel.classList.add('hidden');
    latestAgentFix = null;

    const resetButton = () => {
      agentFixButton.disabled = false;
      agentFixButton.textContent = '🧑‍💻 Agentic Auto-Fix';
    };

    try {
      const trigger = await fetchJsonOrText('/api/ai-agent/investigate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: currentRepoPath,
          logs: buildLogLines.join('\n'),
          framework: currentFramework,
          status: lastRunStatus,
          repoName: currentRepoUrl
        })
      });

      if (!trigger || !trigger.streamId) {
        throw new Error('Agent did not return a stream ID.');
      }

      const eventSource = new EventSource(`/api/ai-agent/stream?streamId=${encodeURIComponent(trigger.streamId)}`);

      eventSource.addEventListener('step', (event) => {
        appendAgentTraceStep(JSON.parse(event.data));
      });

      eventSource.addEventListener('done', (event) => {
        const result = JSON.parse(event.data);
        const statsText = result.stats
          ? ` (Completed in ${(result.stats.elapsedMs / 1000).toFixed(1)}s across ${result.stats.steps} step${result.stats.steps === 1 ? '' : 's'}, ${result.stats.toolCalls} tool call${result.stats.toolCalls === 1 ? '' : 's'})`
          : '';
        if (result.error) {
          agentFixHint.textContent = `Error: ${result.error}`;
        } else if (result.fix) {
          latestAgentFix = result.fix;
          agentFixFile.textContent = `File: ${result.fix.filePath}`;
          agentFixExplanation.textContent = result.fix.explanation;
          agentFixContent.textContent = result.fix.updatedContent;
          agentFixPanel.classList.remove('hidden');
          agentApplyStatus.textContent = '';
          agentFixHint.textContent = `Investigation complete.${statsText}`;
        } else {
          agentFixHint.textContent = `Agent finished without a confident fix. Manual review recommended.${statsText}`;
        }
        resetButton();
        eventSource.close();
      });

      eventSource.onerror = () => {
        agentFixHint.textContent = 'Agent connection lost or failed.';
        resetButton();
        eventSource.close();
      };
    } catch (error) {
      agentFixHint.textContent = `Error: ${error.message}`;
      resetButton();
    }
  });
}

if (agentApplyFixButton) {
  agentApplyFixButton.addEventListener('click', async () => {
    if (!latestAgentFix || !currentRepoPath) return;
    agentApplyFixButton.disabled = true;
    agentApplyStatus.textContent = 'Applying...';
    try {
      await fetchJsonOrText('/api/ai-agent/apply-fix', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repoPath: currentRepoPath,
          filePath: latestAgentFix.filePath,
          content: latestAgentFix.updatedContent
        })
      });
      agentApplyStatus.textContent = `Applied to ${latestAgentFix.filePath} in the sandbox repo. Re-run the workflow to verify.`;
    } catch (error) {
      agentApplyStatus.textContent = `Error: ${error.message}`;
    } finally {
      agentApplyFixButton.disabled = false;
    }
  });
}

// ---------------------------------------------------------------------------
// ClassMate: AI Chat Assistant - a floating chat widget that answers questions about how
// the dashboard's pipelines/repo access work, and about the currently scanned
// repo (framework, structure, recent run history) using a server-side AI
// tool-calling loop. Conversation history is kept client-side and replayed
// with each request so the assistant retains context across turns.
// ---------------------------------------------------------------------------
let chatHistory = [];
let chatBusy = false;

function appendChatMessage(role, text) {
  const bubble = document.createElement('div');
  bubble.classList.add('chat-message', role);
  renderChatMessageContent(bubble, text);
  chatMessages.appendChild(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return bubble;
}

// Renders message text as safe DOM nodes, turning any http(s) URLs into real
// clickable links (e.g. report/export download links returned by ClassMate)
// without ever using innerHTML on AI-generated or user-provided text.
function renderChatMessageContent(bubble, text) {
  const urlPattern = /https?:\/\/[^\s<>"')]+/g;
  let lastIndex = 0;
  let match;
  while ((match = urlPattern.exec(text)) !== null) {
    if (match.index > lastIndex) {
      bubble.appendChild(document.createTextNode(text.slice(lastIndex, match.index)));
    }
    const trimmed = match[0].replace(/[.,;:!?)]+$/, '');
    const trailing = match[0].slice(trimmed.length);
    const anchor = document.createElement('a');
    anchor.href = trimmed;
    anchor.textContent = trimmed;
    anchor.target = '_blank';
    anchor.rel = 'noopener noreferrer';
    bubble.appendChild(anchor);
    if (trailing) bubble.appendChild(document.createTextNode(trailing));
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    bubble.appendChild(document.createTextNode(text.slice(lastIndex)));
  }
}

// Builds the greeting bubble via safe DOM nodes (not innerHTML) so the
// highlighted keywords render as real bold text without risking XSS from
// unescaped HTML — unlike appendChatMessage, which always treats message
// text as plain text since it may contain AI-generated or user-typed content.
function appendChatGreeting() {
  const bubble = document.createElement('div');
  bubble.classList.add('chat-message', 'assistant');
  const bold = (word) => {
    const strong = document.createElement('strong');
    strong.textContent = word;
    return strong;
  };
  bubble.append(
    document.createTextNode("Hi, I'm ClassMate! Ask me about "),
    bold('PIPELINE FLOW'),
    document.createTextNode(', '),
    bold('REPO ACCESS'),
    document.createTextNode(' related, or the currently scanned '),
    bold('REPO'),
    document.createTextNode('.')
  );
  chatMessages.appendChild(bubble);
  chatMessages.scrollTop = chatMessages.scrollHeight;
  return bubble;
}

if (chatToggleButton && chatPanel) {
  chatToggleButton.addEventListener('click', () => {
    const opening = chatPanel.classList.contains('hidden');
    chatPanel.classList.toggle('hidden');
    if (opening && !chatMessages.childElementCount) {
      appendChatGreeting();
    }
    if (opening) chatInput.focus();
  });
}

if (chatCloseButton && chatPanel) {
  chatCloseButton.addEventListener('click', () => {
    chatPanel.classList.add('hidden');
  });
}

// Opens the ClassMate panel (if closed) and sends it a message programmatically.
// Used by the "Ask ClassMate" quick-action shown next to scan/build/run errors,
// so a repo URL typo or a failed run can be handed straight to the assistant.
function openChatWithMessage(message) {
  if (!chatPanel) return;
  if (chatPanel.classList.contains('hidden')) {
    chatPanel.classList.remove('hidden');
  }
  if (!chatMessages.childElementCount) {
    appendChatGreeting();
  }
  sendChatMessage(message);
}

async function sendChatMessage(message) {
  if (!message || chatBusy) return;

  if (!aiConfigured) {
    appendChatMessage('error', 'ClassMate is not configured. Set OPENAI_API_KEY on the server to enable it.');
    return;
  }

  chatBusy = true;
  chatInput.disabled = true;
  chatSendButton.disabled = true;
  appendChatMessage('user', message);
  const thinkingBubble = appendChatMessage('thinking', 'Thinking...');

  try {
    const payload = await fetchJsonOrText('/api/ai-chat', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        message,
        history: chatHistory,
        repoPath: currentRepoPath,
        repoName: currentRepoUrl,
        framework: currentFramework,
        lastRunStatus
      })
    });

    thinkingBubble.remove();
    const reply = (payload && payload.reply) || "I don't have a confident answer for that.";
    appendChatMessage('assistant', reply);
    chatHistory.push({ role: 'user', content: message });
    chatHistory.push({ role: 'assistant', content: reply });
  } catch (error) {
    thinkingBubble.remove();
    appendChatMessage('error', `Error: ${error.message}`);
  } finally {
    chatBusy = false;
    chatInput.disabled = !aiConfigured;
    chatSendButton.disabled = !aiConfigured;
    chatInput.focus();
  }
}

if (chatForm) {
  chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const message = chatInput.value.trim();
    if (!message || chatBusy) return;
    chatInput.value = '';
    sendChatMessage(message);
  });
}

function updateRepoStats(structure) {
  const nodes = Array.isArray(structure) ? structure : structure.result || [];
  const flat = flattenTree(nodes);

  const totalFiles = flat.filter(n => n.type === 'file').length;
  const totalFolders = flat.filter(n => n.type === 'directory').length;

  // ✅ Only count .feature and .spec.js files
  const testFiles = flat.filter(n => 
    n.type === 'file' && (
      n.name.toLowerCase().endsWith('.feature') ||
      n.name.toLowerCase().endsWith('.spec.js')
    )
  ).length;

  document.getElementById('totalFilesCount').textContent = totalFiles;
  document.getElementById('totalFoldersCount').textContent = totalFolders;
  document.getElementById('testFilesCount').textContent = testFiles;
}


function flattenTree(nodes) {
  if (!Array.isArray(nodes)) return [];
  return nodes.flatMap(node => {
    if (node.type === 'directory') {
      return [node, ...flattenTree(node.children || [])];
    }
    return [node];
  });
}

function tagFileTypes() {
  document.querySelectorAll('.tree-node.file').forEach(node => {
    const name = node.textContent.toLowerCase();
    if (name.includes('test') || name.includes('spec') || name.includes('e2e')) {
      node.dataset.type = 'test';
    } else if (name.includes('config') || name.includes('.json') || name.includes('.yaml')) {
      node.dataset.type = 'config';
    } else {
      node.dataset.type = 'file';
    }
  });
}

// Expand/Collapse controls
const expandBtn = document.getElementById('expandAllButton');
const collapseBtn = document.getElementById('collapseAllButton');

if (expandBtn && collapseBtn) {
  expandBtn.addEventListener('click', () => {
    document.querySelectorAll('#repoStructure details').forEach(d => d.open = true);
  });

  collapseBtn.addEventListener('click', () => {
    document.querySelectorAll('#repoStructure details').forEach(d => d.open = false);
  });
}

