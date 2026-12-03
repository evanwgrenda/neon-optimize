---
name: setup-optimize
description: >-
  Interactive onboarding interviewer for teams or builders who fork neon-optimize to customize
  default optimization targets, company-specific benchmark commands, or GitHub attribution.
  Activate when the user opens a forked copy of neon-optimize and asks to "set this up",
  "customize this plugin for my team", or "configure neon-optimize".
---

# `setup-optimize` — Team & Fork Customization Interviewer

Customize a forked copy of **Neon Optimize** (`neon-optimize`) for your own GitHub org, team standards, or internal benchmark tooling in 60 seconds.

## Step 1: Interview the User (4 Quick Questions)

Ask concisely using `ask_question` (when available) or a single numbered list:
1. **GitHub Org & Repo:** What GitHub user/org and repo name will host your fork?
2. **Default Stack & Benchmarks:** Does your team standardize on specific frameworks or benchmark tools (e.g., Next.js + Lighthouse, Go `go test -bench`, Python `pytest-benchmark`, k6)?
3. **Mandatory Regression Gates:** Are there non-negotiable checks every optimization must pass (e.g., `pnpm test && pnpm typecheck`, Playwright visual diff, Lighthouse >= 95)?
4. **Default Guardrails:** Any team-specific hard boundaries (e.g., no new dependencies without approval, keep bundle < 150 KB gzip, zero schema migrations)?

## Step 2: Apply Customizations & Verify

1. Update owner/repo metadata in `plugin.json` and `README.md` (replacing `evanwgrenda` and `neon-optimize` with their org/repo).
2. Add any team-specific benchmark patterns to `skills/optimize-app/references/targets-playbook.md` and default hard boundaries to `skills/optimize-app/SKILL.md`.
3. Run smoke verification on both bundled scripts:
   ```bash
   node skills/optimize-app/scripts/detect-stack.mjs .
   node skills/optimize-app/scripts/bench-runner.mjs --help
   ```
4. Confirm everything validates cleanly and offer to commit & push their customized plugin so teammates can run `agy plugin install https://github.com/<org>/<repo>`.
