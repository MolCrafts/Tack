---
# Copy to the root of a repository Rein's GitHub bot serves, as WORKFLOW.md.
# It is read from the default branch. Without it the bot only answers when it is mentioned.
watch:
  issues: true           # answer each new issue once
  pull_requests: true    # review the new commits of every open pull request that is no draft
---
