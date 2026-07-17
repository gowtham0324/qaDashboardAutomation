const scanForm = document.getElementById('scanForm');
const repoUrlInput = document.getElementById('repoUrl');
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
let currentRepoPath = null;
let currentRepoUrl = null;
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
  workflowSelect.disabled = true;
  runWorkflowButton.disabled = true;
  updateRerunButtonState();
  reportMenu.classList.add('hidden');
  ciConfig.classList.add('hidden');
});

repoUrlInput.addEventListener('input', () => {
  sessionStorage.setItem('qaRepoUrl', repoUrlInput.value.trim());
});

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
      body: JSON.stringify({ repoUrl })
    });
    if (!payload || typeof payload !== 'object') {
      throw new Error('Invalid response from scan endpoint.');
    }

    currentRepoPath = payload.repoPath;
    currentRepoUrl = payload.repoUrl;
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
    scanStatus.textContent = `Error: ${error.message}`;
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
      runStatus.textContent = `Error: ${error.message}`;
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
      buildStatus.textContent = `Error: ${error.message}`;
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
      buildStatus.textContent = `Error: ${error.message}`;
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
    buildStatus.textContent = `Error: ${error.message}`;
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

