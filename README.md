# QA Automation Dashboard

A Node.js + Express dashboard for scanning test repositories, detecting frameworks, viewing repository structure, running workflows locally, and triggering remote CI for GitHub Actions or Jenkins.

## Features

- Clone and scan Git repositories
- Detect common test frameworks
- Inspect repo structure and generated reports
- Run workflows locally and stream logs
- Trigger GitHub Actions or Jenkins jobs
- Export reports to CSV, Excel, HTML, and PDF

## Run locally

```bash
npm install
npm start
```

Open the app at `http://localhost:4000`.

## Project structure

- `server.js` - backend API and workflow execution
- `public/` - frontend UI, styles, and browser logic
- `repos/` - runtime clone cache for scanned repositories

## Notes

- `repos/` is a runtime folder and should not be committed.
- GitHub workflow triggering requires the workflow to declare `workflow_dispatch` or `repository_dispatch`.
- Prefer a GitHub personal access token for remote triggering; password-based token generation is not reliable across accounts.
