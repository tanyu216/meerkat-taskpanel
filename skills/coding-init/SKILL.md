---
name: coding-init
description: Meerkat TaskPanel command — system initialization. Use after the architecture package is approved to scaffold a project, initialize its documents and agent instructions, install the security toolchain, and wire the full-suite and security CI gates. Human-invoked, never a card role.
disable-model-invocation: true
---

# coding-init — system initialization

Turns an approved architecture package into a running project skeleton. The package is the
input: it names the stack, the directory tree, the contract, the configuration surface, the
technical standard, the gate policy, the release and deploy paths, the community posture and
the agent-instruction content. This command **instantiates** that package; it does not re-decide
it. A missing or contradictory fact is a question to the human or the architecture owner, not a
choice made here.

This command is human-invoked (`/coding-init`). A card does not call it, and this command does
not claim, heartbeat or deliver a card. Board operations, when a card is involved, are the
`meerkat` board skill's contract.

## Steps at a glance

1. Read the architecture package.
2. Scaffold the project.
3. Initialize the project documents.
4. Initialize the agent instructions.
5. Install the security toolchain.
6. Initialize the CI and local gates.
7. Record release and deploy, then verify.

## 1. Read the architecture package

**Purpose.** Know every fact the scaffold must instantiate before writing a file.

**Do.** Read the architecture package and its `## Handoff`: `docs/architecture.md`,
`docs/tech-spec.md`, the stack table, the style ADR, the directory tree, the contract artifact,
the configuration surface, the gate and coverage policy, the release and deploy policy, the
community posture and the agent-instruction content. Resolve every path; a missing path is a
question.

**Essentials.** The fact list and its source path; the open questions.

## 2. Scaffold the project

**Purpose.** Instantiate exactly the recorded stack and tree.

**Do.** Follow `references/scaffold.md`: the tree and entry points, the project standard, the
contract artifacts, the configuration surface, constants and enumerations, logging, build and
manifests, quality tooling, the test harness, the local run, the container path and the version
control ignore rules. On an existing project this step observes and improves in place; a
substitution is a recorded decision.

**Essentials.** Every scaffold row has its artifact or a recorded `n/a — <reason>`.

## 3. Initialize the project documents

**Purpose.** Give the project its one-source-of-truth document set.

**Do.** Follow `references/project-documents.md`: `README.md`, `GLOSSARY.md`, `CONTRIBUTING.md`,
`CHANGELOG.md`, and the community files the posture requires. Add a missing document as a change,
not a rewrite.

**Essentials.** The document set, or the recorded `n/a — <reason>` per absent document.

## 4. Initialize the agent instructions

**Purpose.** Produce the baseline every session reads first.

**Do.** Follow `references/agent-instructions.md`; call the host's `init` step to write
`CLAUDE.md` or `AGENTS.md`. Resolve every command and path against the real tree, and leave the
task entry to the install skill.

**Essentials.** The instruction file, its pointers and the commands it carries; the `init` call.

## 5. Install the security toolchain

**Purpose.** Make the recorded security posture runnable.

**Do.** Follow `references/security-tools.md`: run `<skill-dir>/scripts/security-tools.mjs
--check`, print the plan, install only what is missing (`--install <tool>`), then plan and write
the CI arms (`--ci-plan`, `--ci-write`). Ask before changing the host; an offline host records
`n/a — offline`.

**Essentials.** The arm table (tool, version floor, command, report path, waiver policy), and the
CI arm files or the recorded `n/a`.

## 6. Initialize the CI and local gates

**Purpose.** Make the remote push the final full-suite and security gate.

**Do.** Follow `references/ci-gates.md`: write the full CI (install from the lockfile → lint →
format check → typecheck → tests with the coverage floor → contract checks → build → security
arms), aggregate its jobs into one required check, and keep the local gate to fast static checks.
CI runs on push and pull request to the remote; it is the final gate, not a lane step.

**Essentials.** The CI workflow, its aggregate check, each gate's command and failure probe, and
the local gate path.

## 7. Record release and deploy, then verify

**Purpose.** Leave the project initialized, verifiable and ready for its first change.

**Do.** Follow `references/release-deploy.md` to record the release and deploy paths, or their
`n/a`. Then run `references/self-check.md` in full.

**Essentials.** The release/deploy record; the self-check table with one disposition per row;
the paths and commands the human can re-run.

## Boundaries

- Instantiate the approved package; an architecture or standard change is a question, not an edit.
- Write project files; product behaviour belongs to the implementation owner.
- Show every host-changing plan before it runs; install only what is missing.
- Keep secrets out of files, logs and commands; a credential is a finding.
- Leave the task entry and card mechanics to the install and board skills.
- Record an absent capability as `n/a — <reason>`; an empty file is not a capability.

## Files

```text
skills/coding-init/
├── SKILL.md
├── references/{scaffold,project-documents,agent-instructions,security-tools,
│               ci-gates,release-deploy,self-check}.md
├── scripts/security-tools.mjs
├── scripts/lib/{atomic,entry-guard}.mjs
└── assets/
    ├── security/{toolchain.json,github/{dependency-audit,secret-scan,sast,sbom}.yml}
    └── ci/github-test.yml
```
