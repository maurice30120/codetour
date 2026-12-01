# Critical review skill for Changes Tours

A Changes Tour proposal carries an optional `reviewMode` with exactly two values: `"neutral"` (the default, including when the field is omitted) and `"critical"`. Neutral mode is the historical factual Changes Tour: explain the changes, judge nothing. Critical mode additionally integrates code-review findings into the Tour, following a method shipped with both generation skills.

The mode is generation data only: it lives in the proposal the agent hands to `codetour create-changes-tour` and is never persisted in the `.tour` file. `create-project-tour` and the `.tour` format are unchanged.

## Provenance

The method is inspired by Matt Pocock's [`code-review` skill](https://github.com/mattpocock/skills/blob/main/skills/engineering/code-review/SKILL.md), which is MIT licensed. CodeTour carries its **own text** of the method:

- `packages/copilot-plugin/critical-review/critical-review.md` — the two axes, the finding rules, the smell baseline, the integration into steps and the honesty guarantees. Written for CodeTour, not copied from upstream.
- No upstream file and no license file ship with it. The attribution line lives in the method and in the critical module; the repository stopped vendoring the upstream text and its MIT notice because nothing was read from the licence and nobody maintained the copy (ADR 0041).

`packages/copilot-plugin/critical-review/` is the readable source of truth; `scripts/embed-review-skill.js` copies the method byte for byte into `references/` beside each shipped skill:

- `packages/copilot-plugin/skills/codetour-generate/references/`;
- `packages/pi-plugin/skills/codetour-generate/references/`.

The copies travel inside the plugin, and the plugin files are embedded in the standalone CLI bundle, so the method is present offline in every distribution. A unit test (`src/cli/criticalReviewSkill.test.ts`) fails if a copy diverges from the source, if an `upstream-*` file reappears, or if an embedded plugin copy drifts; the `SKILL.md` files route each path to its module (spec #329).

## How the method reaches the agent

Each skill carries `references/critical-review.md` beside it, and its critical module (`references/changes-tour-critical.md`, spec #329) is the only place that names it. The agent must read it **before writing any step**: a mode that reached it only at the CLI call would be too late, because the CLI validates a finished proposal rather than reviewing it. The shared `SKILL.md` tells the agent not to open the method on a neutral Changes Tour or a Project Tour.

This replaces the MCP resource `codetour://review/critical-instructions` of the previous release: no server serves the method any more, and the skill carries it (ADR 0038).

## What the method requires

The method keeps two separate axes and adapts them to Changes Tours:

- **Standards (always):** documented repository rules are searched first and override the smell baseline. Each finding is labeled `**Standards:**` and classified as a demonstrated violation (citing the documented rule and the code that breaks it) or as a risk / code smell (explicitly heuristic). Anything a tool already guarantees (compiler, formatter, linter, the creation CLI's own validation) is not recycled as a finding.
- **Spec (only when a source is found):** the agent looks for an associated source — a user indication, issue references in commit messages, or a spec file under `docs/`, `specs/`, or `.scratch/` — keeps a verifiable reference, and quotes the exact requirement for each `**Spec:**` finding. If no source exists, the agent does not ask for a spec and does not block: the tour states `Spec axis not evaluated: no spec source was found.`
- **Integration:** every step keeps its factual explanation of the change; findings complement it at the step whose Tour Anchor locates the motivating code. No extra step is created for a suspicion; the two axes are never merged or reranked.
- **Honesty:** defects, requirements, specs, and test results are never invented; tests inferred from reading the change are never presented as executed; with no established defect the tour remains a useful factual explanation.
- **Git authority:** the review runs on the same merge-base comparison the tour describes; the CLI's Git checks, validation, snapshots, and anchor verification always win.
- **Sub-agents:** the two axes preferably run as parallel sub-agents; a client without sub-agent support degrades to running them sequentially in one context — the execution changes, never the rules.

## Limits

- **The mode question belongs to the skill.** The CLI never asks a conversational question; it validates the proposal it receives, including `reviewMode`, and writes the Tour. An agent that receives the neutral/critical choice before its analysis starts passes the mode explicitly; one that does not carries the neutral default — a documented, deliberate behavior, not a failure.
- **Nothing verifies that the agent followed the method.** The CLI validates and persists whatever steps are proposed; the review quality is the generating agent's responsibility, and the skill is the only instruction that carries it.
- **Sequential degradation is the agent's choice.** The method describes when to prefer parallel sub-agents and how to degrade; the CLI does not orchestrate sub-agents itself.
