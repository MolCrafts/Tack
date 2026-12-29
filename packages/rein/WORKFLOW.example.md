---
# Copy to the root of a repository the bot serves, as WORKFLOW.md.
# It is read from the branch a task works towards (a pull request's base, else the
# default branch): an edit takes effect once it is merged there.
agent:
  driver: codex          # codex | claude (no sandbox); a request can override with /codex or /claude
  # model: gpt-5.5       # passed to the worker as is
  max_turns: 8           # turns per attempt on one worker session
workspace:
  hooks:                 # bash -lc in the checkout, without the host's credentials
    after_create: |      # once, on a fresh checkout (failure aborts the attempt)
      python3 -m venv .venv && .venv/bin/pip install -q -e '.[test]'
    before_run: git status --short   # before every attempt (failure aborts it)
    # after_run: ...     # after every attempt (failure ignored)
    # before_remove: ... # before the checkout is deleted (failure ignored)
    timeout_ms: 600000
codex:
  # sandbox: workspace-write # overrides the plugin's codexSandbox
  network_access: false      # allow network inside the workspace-write sandbox
# claude:
#   model: opus              # passed to `claude --model`
---
{% comment %}Variables: bot, repo, branch, base, attempt, note, issue {number title body url is_pr labels author comments}, requests [{kind actor body}], ci [{name conclusion url summary excerpt log_path}], ci_sha.{% endcomment %}
You are {{ bot }}, working on {{ repo }}.

{% if issue.is_pr %}Pull request{% else %}Issue{% endif %} #{{ issue.number }}: {{ issue.title }}
{{ issue.url }}

{{ issue.body }}
{% if requests.size > 0 %}
Asked of you now:
{% for r in requests %}- [{{ r.kind }}] @{{ r.actor }}: {{ r.body }}
{% endfor %}{% endif %}
{% if ci.size > 0 %}
CI failed on {{ ci_sha }}:
{% for c in ci %}- {{ c.name }} ({{ c.conclusion }}) {{ c.url }}{% if c.log_path != "" %}, full log at {{ c.log_path }}{% endif %}
{% if c.excerpt != "" %}~~~
{{ c.excerpt }}
~~~
{% endif %}{% endfor %}{% endif %}
You are on branch `{{ branch }}` (from `{{ base }}`), attempt {{ attempt }}.
{% if note %}{{ note }}
{% endif %}
Run the tests with `.venv/bin/pytest -q` before you finish. Leave your work uncommitted, and do not push: the orchestrator commits and pushes it.

End your final message with:
<tack-result>{"status": "ready" | "waiting" | "blocked", "summary": "…", "title": "…"}</tack-result>
