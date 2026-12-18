# TriageGhost

Atlassian Forge app for Jira triage, built for Codegeist 2026 (Apps for Software Teams).

- **Duplicate detection** with confidence scores and shared keywords
- **Label suggestions** with the reason for each suggestion
- **Grounded fix plans** built from resolved issues
- **Stale escalation** for issues that have gone quiet

Available in the Jira issue panel, as an assignable Rovo agent, and as read-only MCP tools.

Demo video: https://youtu.be/XJngQASjdkk

Privacy: see [PRIVACY.md](PRIVACY.md). TriageGhost stores no personal data.

## Development
```bash
npm test
forge deploy
forge install
```
