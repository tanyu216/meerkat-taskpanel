# Changelog

All notable changes to Meerkat TaskPanel are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this
project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

## [0.5.7] - 2026-12-24

### Fixed

- **test:** clear residual retired session tokens before TP-0829 scanOrphans test
- **orchestrator,win32:** honor injected process-table seams on win32 and use .mjs for fake taskctl scripts
- **test,docker:** align board-port test expectations with TP-0862 and ignore nested *.log in .dockerignore
- **orchestrator,core:** TP-0862 R2 address review findings — business-strings, atomic heartbeat_waiting cleanup, 30m patrol breaker, narrowed no-delivery recovery, codex exitCode guard, and sessions fallback
- **orchestrator,core,cli:** TP-0862 bounded no-delivery recovery, structured turn_end diagnostics, heartbeat waiting hold, and blocked summary
- **core,skill:** TP-0859 R2 author DEPENDENTS_OPEN notes as BOARD_ACTOR, register listOpenDependents reader, trim skill docs under 248KB, and add patrol test
- **orchestrator,core:** TP-0859 classify dependency_stall, explain blocked todos with candidates, notify open dependents on cancel, and reduce console noise
- **orchestrator:** TP-0854 R2 strip macOS ps env secrets, decouple ping stale_heartbeat from pool beat, fix SIGTERM descendant check, and guard exited resume
- **orchestrator:** TP-0854 classify worker_no_delivery, contextual resume, descendant reaping, and ping stale_heartbeat

## [0.5.6] - 2026-12-21

### Added

- **projects:** implement project status management (TP-0852)

### Changed

- **web:** move project status control to sidebar only and prevent hover menu overlap

### Fixed

- **web:** align archived switcher icon and guard stale project-list reads

## [0.5.5] - 2026-12-20

### Added

- **web:** prefer claimed_by_actor across views and add Activity agent/human badge (TP-0844)

### Fixed

- **ci:** preserve claude summary cost, satisfy actor-kind SQL scan, and clear bounded drain timers
- **agents:** show active claim platform instead of stale/fallback claude in sidebar
- **orchestrator:** shrink delivered resident sessions, reap crash-escaped grandchildren by session token, and drain aborted card heartbeats (TP-0850)
- **orchestrator:** fail closed on legacy managedPids fallback and null descendant pidStart (TP-0847)
- **orchestrator:** harden remaining process-leak boundaries and add 4-layer leak guardrails (TP-0847)
- **orchestrator:** close active sessions on forget/drain/replace, isolate per-session PIDs, reap POSIX groups, and surface excess children in doctor (TP-0843)

## [0.5.4] - 2026-12-18

### Added

- **orchestrator:** real-time agent/model monitoring and drain-on-config-change recycling (TP-0837)

### Fixed

- **orchestrator:** use SUPERVISOR_VERDICT.ABSENT in runtime-watch statSignature
- **orchestrator:** update loop-state tests, llm-routing auto coverage, and mixed-server draining counts (TP-0837)
- **core:** merge existing task meta in holdTask and settleReview (TP-0839)

## [0.5.3] - 2026-12-18

### Fixed

- **orchestrator:** use SUPERVISOR_VERDICT.BUSY in evict_idle_skipped reason
- **orchestrator:** close parked worker sessions and surface leaked process metrics

## [0.5.2] - 2026-12-18

### Added

- **supervisor:** add disk low-water backpressure, ENOSPC circuit breaker and pendingSettlements auto-retry (TP-0828)
- **orchestrator:** controlled orphan-session auto-recovery and escalation cap (TP-0829)
- **supervisor:** add read-only host disk low-watermark monitoring and patrol alerting (TP-0826)

### Fixed

- **orchestrator:** reference QUEUE_STATUS.INTERRUPTED in orphan-recovery event enum
- **orchestrator:** guard shared servers/PIDs, card ownership, live entry survivor flags, and business-strings (TP-0829 r2)
- **supervisor:** resolve business-strings gate and unify host-disk threshold/env helpers (TP-0826)
- **release:** leave bare npm.cmd unquoted in published-smoke on Windows

## [0.5.1] - 2026-12-16

### Fixed

- **docker:** pass --init to reap container zombies and flush docker.mjs stdout on exit

## [0.5.0] - 2026-12-16

### Added

- **stall:** improve board visibility and actionable guidance for stalled cards (TP-0823)
- **orchestrator:** support live hot reload for supervisor runtime config (TP-0819)
- **llm-routing:** add optional match_labels filter dropdown and end-to-end label matching (TP-0816)
- **orchestrator:** unify four-platform model catalog discovery and suppress remapped aliases (TP-0814)
- **steering:** implement Run Steering (BM-12 / TP-0804) end-to-end
- **reviewer:** restore security checklist as mandatory in development review
- **web:** upgrade non-clipping toolbar/action tooltips to daisyUI and enforce anti-clipping guard (TP-0787)
- **web:** unify modals via UiModal, share useFloatingMenu, and align ComboField onto .td-input-flat (TP-0781)
- **web:** unify single-select dropdowns via UiSelect and retire native select / .td-select (TP-0780)
- **web:** unify form, icon and modal close primitives with static and DOM guards (TP-0779)
- **windows:** add Task Scheduler daemon support and cross-platform graceful shutdown (TP-0758)
- **install:** install interactive and role skills across all loop platforms by default (TP-0760)
- **install:** migrate installer to pure Node.js ESM with cross-platform wrappers
- **llm-routing:** implement P4 one-click bootstrap across storage, API/CLI, supervisor, and B28 Web UI (TP-0751)
- **web:** implement B28 routing rules editor, model combobox, B16 provenance, and DOM test leg (TP-0750)
- **orchestrator:** implement P2 CLI model catalog probe, 5-gate semantic router, and 4-adapter model injection (TP-0749)
- **llm-routing:** add 0017 migration, domain pre-filter, HTTP/SSE and CLI contracts (TP-0748)
- **sessions,web:** expose task_identifier and task_title on session reads for Agents runs

### Changed

- **web:** converge ToastRegion, alerts, iconbtn and activity detail onto daisyUI (TP-0786)
- **web:** split DetailDrawer into 9 subcomponents and register UI primitive rules (TP-0783)
- **web:** modularize app.css, add @layer components, purge dead/ghost td-* classes, and enable daisyUI themes:false (TP-0782)
- Optimize meerkat-cli and meerkat-chat skills and contract guards
- **b28,b16:** add Agents Routing rules prototype and fidelity contract (TP-0747)

### Fixed

- **win32:** resolve remaining 13 Windows CI failures (short-name realpath, cmd exit code, taskkill tree, test fixtures)
- **win32,test:** fix 27 POSIX-assuming tests, orchestrator/server win32 hangs, and remove win32 CI exclusions (TP-0821)
- **server,win32:** keep SIGTERM handler armed during shutdown and leave bare cmd.exe batch names unquoted
- **orchestrator,install:** raise antigravity model probe timeout to 20s and include all loop CLI dirs in unit PATH (TP-0812)
- **orchestrator:** evict live handshake-failed JSON-RPC servers and preserve leaked server PID visibility (TP-0800)
- **orchestrator:** isolate child process groups, clean up sessions sets, and evict/rebuild JSON-RPC servers (TP-0800)
- **orchestrator:** clear leaked per-session pids on close failure, persist managedPids, and record leaked server tombstones (TP-0799)
- **orchestrator,core:** close running board sessions across queue dedupe, settlement, redelivery, and terminal-card reap (TP-0806)
- **server:** add orphan guard to taskd and harden CLI test harness cleanup
- **orchestrator,foundation:** harden peripheral child process lifecycles (TP-0801)
- **orchestrator:** escalate SIGKILL on real exit checks, retain leaked pids, and reap/report orphans (TP-0799)
- **web:** eliminate UiModal closed literal, update business-strings baseline, and harden rAF/Escape/scrim guards (TP-0781)
- **web:** remove unused change emit from UiSelect and update .td-select comments (TP-0780)
- **web:** align routing rule form styles and model combobox
- **security:** validate semver and harden win32 cmd.exe spawn in published-smoke
- **cross-platform:** eliminate Windows-breaking POSIX path literal assertions
- **cross-platform:** support Windows paths/commands in worktree-guard, skill-catalog, and test:coverage
- **windows:** wire graceful shutdown before schtasks /End, add RegistrationTrigger, fix win32 notifyReal, unify schtasks XML templates (TP-0758)
- **install:** harden session-start.mjs win32 cmd.exe spawning and clean stale CI/comment refs (TP-0757)
- **llm-routing:** fix store errorTextKey/cancel error preservation, cold-start bootstrap runAsync bridge, and error.routingBootstrapNotFound i18n (TP-0751)
- **orchestrator:** reference ERROR_CODE.ROUTING_RULES_NOT_EMPTY constant in routing-bootstrap (TP-0751)
- **cli:** route llm match orchestrator imports through loop.mjs seam and restore src/cli branch coverage (TP-0756)
- **orchestrator:** address TP-0761 review blocking findings for P2 routing (TP-0749)
- **cross-platform:** harden Windows batch escaping against BatBadBut, fix paths gate fixture and add falsifiable chmodSync tests
- **cross-platform:** Phase 1 runtime compatibility for paths, CLI launch, permissions, atomic writes and CRLF
- **install:** refresh existing interactive team skills on non-primary kinds
- **install:** enforce single loop supervisor on enable and preserve loaded kind on default upgrade
- **install:** include antigravity in --target all and fix multi-segment agentDir home resolution
- **test:** anchor activity.feed.test.mjs NOW to local mid-afternoon (TP-0752)
- **cli:** use yes/no for enabled column in llm rules list (avoid business-string literal)
- **director:** restore decision guardrails and align director prompts with ADR 0027/0038

## [0.4.2] - 2026-12-10

### Added

- **web:** enrich Agents and Waiting views with pulse summaries, default all-agents runs, and pipeline watch
- **web:** categorize and sort Relations tab groups by hierarchy and action priority
- **orchestrator:** implement BM-09 resume/session full lifecycle (TP-0582)
- **orchestrator:** add BM-10 semantic turn watchdog with tool-aware dual budgets, TerminalObserved exemption, and awake-clock (TP-0583)
- **orchestrator:** model adapter capabilities as fail-closed callbacks with opt-in undetectable list (BM-11, TP-0584)
- **web:** B28 Agents view and retire sidebar roster press-to-filter write (TP-0614)
- **server:** add GET /api/v1/tasks/sessions/summary 7d aggregation (TP-0612)
- **storage,orchestrator:** add CAS state machine and dispatch generation fence (BM-08, TP-0581)
- **core,orchestrator:** decouple actor, platform and model for multi-agent same-role execution (TP-0671)
- **orchestrator:** refresh live session active_ms and token usage during long turns (TP-0666)
- **install:** add preflight, post-write reconciliation, self-test, and upgrade red-lines (BM-18, TP-0586)
- **web:** promote waiting view to cross-project global inbox desk (TP-0661)
- **skills:** migrate system architecture design from linus into coding-init
- **tasks:** add atomic issue settle command for single-transaction review settlement
- **tasks:** add atomic issue hold and release commands in single SQLite transactions
- **supervisor:** add antigravity agent platform via agy acp
- **install:** seed MEERKAT_TASKPANEL_RUNTIME_GC in both installer templates (TP-0585)
- **loop:** derive the rework breaker's count from the record rows (TP-0597)
- **loop:** converge dispatch rejections into one branch-pointed code enum (TP-0601, BM-03b)
- **loop:** write the settle analytics into the session close's meta
- **loop:** breaker bounds are constitution — config may tighten, never relax
- **lane:** the decision lane's board surface is an allowlist
- **skills:** origin+hash ledger and dispatch receipts (BM-15, TP-0589)
- **cli:** layered exit codes and a one-line error funnel
- **loop:** runtime-directory GC judged by an advisory lock, not age (TP-0585)
- **orchestrator:** number worker transcript rows with a monotonic, lock-allocated seq
- **storage:** one in-flight run per card (BM-02, TP-0577)
- **orchestrator:** persist the turn terminal state before the queue walks it
- **orchestrator:** classify turn failures into failure_reason and retry infra only (TP-0578, BM-03)
- **install:** wire --notify into the loop units by default
- **cli:** route comment/create/intake long bodies through a file only
- **server:** hot-reload the install-root .env on the running board
- **skills:** rename the setup skill to meerkat-setup
- **skills:** rename the board skill to meerkat-cli
- **coding-init:** make the project type a step-1 fact, never skip the self-check
- **coding-init:** initialize branch management only for development work

### Changed

- **web:** reference SESSION_STATUS constants in agents-view (TP-0614)
- **roles:** streamline role skills and add Worker/Reviewer/Director fallback prompts
- **web:** extract DOM-free detail drawer state store from DetailDrawer.vue
- **orchestrator:** split session pool telemetry, drains, and question lane into deep modules
- **orchestrator:** unify locked loop state store and single-owner worker retirement
- **orchestrator:** break passes-runners-board cycle and enforce core DAG
- **orchestrator:** extract acyclic leaf board-port from runtime
- **foundation:** share atomic config-json file store and deepen role-catalog assignment policy
- **orchestrator:** deepen kind-session harness and unify structured cleanExit
- **web:** cross-project waiting-view proposal (prototype + verdict)
- **foundation:** consolidate actor-kind descriptors and drift tests
- **agents-view:** B28 role observability view + retire the roster press-to-filter write
- **server:** bind the label-GC off switch to a named constant

### Fixed

- **web:** bind business-string literals to board-enums constants
- **test:** avoid live-PID collision in loop-state wedgeKillAction test
- **test:** normalize Node 22 PID in apply-guard and vary config-watch size
- **verify:** unblock container gate on Node 22 and align install tests
- **core:** register domain/session-state.mjs in core inventory and domain index (TP-0742)
- **orchestrator:** reconcile BM-11 resumeVerdict into resumeRejected across kind-session, resume-lifecycle, and session (TP-0582)
- **orchestrator:** evict timed-out handles, escalate SIGTERM on hung per-session children, guard late RPC responses, and align BM-10 tests/template (TP-0583)
- **orchestrator:** retire rejected resumeId on mismatch and fail closed on omitted toolsObserved (TP-0582)
- **orchestrator:** avoid board-vocabulary session_closed literal collision in CAPABILITY_REASON (TP-0584)
- **orchestrator:** fail-closed startCardDispatch and guard stale-generation settlement side effects (BM-08, TP-0581)
- **skills:** add antigravity to meerkat-setup AGENT_KINDS and LOOP_KINDS (TP-0709)
- **install:** resolve repo_root via common_dir and harden preflight/reconcile checks (TP-0586)
- **foundation:** hoist TURN_OUTCOME to board-vocabulary to clear business-strings gate
- **orchestrator:** key JSON-RPC server pools by canonical agentEnv identity (TP-0594)
- **cli:** treat macOS write ENOTCONN on closed stdio pipes like EPIPE (TP-0674)
- **test:** restore /meerkat/ regex in acceptance mismatch hint tests (TP-0592)
- **reports:** reject mismatched agent report author on review cards (TP-0568)
- **workflow:** route review_report_not_by_reviewer through reopenOrExhausted (TP-0569)
- **arch:** address phase 1-6 OCR review findings across core, orchestrator, and web
- **arch:** resolve container gate polish items from phases 1-6
- **orchestrator:** declare DELIVERY_OUTCOME in loop-state, bind the delivery-record words (TP-0637)
- **cli:** follow's in-stream ERROR exits by the record's own class
- **test:** restore the /meerkat/ hint assertions the rename sweep rewrote
- **verify:** register config-watch's absent as a do-not-bind local literal
- **business-strings:** bind the label-GC switch word to LABEL_GC_OFF (TP-0605)
- **verify:** raise the business-strings baseline for the label-GC "off" in server/index.mjs
- **loop:** pin the lane's agent as TASKCTL_AGENT on the session process
- **skills:** name the board skill meerkat-cli in generated prose and src prose
- **coding-init:** make the six internal rules agree
- **release:** publish for real and tag the merged release tree

## [0.4.1] - 2026-12-02

### Added

- **cli:** warn when a project's directory is registered without `base_ref` / `merge_ref`, naming the command that declares them
- **board:** read each status column in 100-card pages
- **coding-init:** require the agent entry to read `docs/tech-spec.md` before writing code
- **coding-init:** require named constants or enums over bare string literals

### Changed

- **coding-init:** ask which branch cards start from before writing the project map, defaulting to the checked-out branch
- **meerkat:** ask for the branch beside the directory when registering a project
- **activity:** resolve a task filter with the batched identifier read
- **web:** one task query builder for the board and list

### Fixed

- **board:** close the paging gaps and record the measured bound
- **orchestrator:** block tracked dirty paths only inside the incoming delta (TP-0553)
- **install:** one taskd owner — guard before kinds, lock-aware start (TP-0549)
- **coverage:** isolate nested coverage runs, re-measure a table-less outer run, and accept Node 22's wording for a failed collection

## [0.4.0] - 2026-12-01

### Added

- **install:** target the Doubao GUI profile directly for skill hosts (TP-0545)
- **install:** add personal-assistant skill hosts and the Doubao GUI bundle (TP-0545)
- **foundation:** own the cross-layer vocabularies and measure the landing tier
- **intake:** route a remote-project create through intake
- **web/detail:** show the session's workspace — its directory and lane branch
- **verify:** gate business strings at one source with a reviewable baseline
- **loop:** close lane worktrees out and repair half-cleaned ones
- **api:** split the card read into summary and item shapes
- **coding-init:** migrate an earlier run's page name
- **worktrees:** scope the guard with docs/agents/worktree-scope.json
- **worktrees:** name the rules page branch-worktree-workflow
- **coding-init:** render review-scenario entry bullets from Applies to
- **session:** a zeroed cumulative reading never erases a good snapshot (TP-0418)
- **session:** Codex and Pi token telemetry — P3 of the session plan (TP-0418)
- **telemetry:** read Claude's cumulative modelUsage and render the Tokens row (TP-0417)
- **telemetry:** five structured skill sources and a per-dispatch catalog (TP-0419)
- **assignee:** record the assignment snapshot from the role catalog (TP-0441)
- **session:** model, duration and role skill telemetry — P1 of the session plan
- **web:** drawer property grid gains the card's created stamp
- **drawer:** gloss the 后置 group under its title
- **orchestrator:** remind the chat of human-owned stalls
- **drawer:** show the stall watchdog's reason, paths and next step
- **stall:** a symptom-level watchdog for a card that stops progressing
- **runtime-dir:** hide an untracked .meerkat/ from git status locally
- **drawer:** list the review cards auditing this card in Relations
- **drawer:** list the cards this card blocks in the Relations tab
- **loop:** scope wake and poll to this host's projects.json
- **loop:** measure turn age and name the human release path
- **loop:** remove the per-turn wall-clock cap
- **orchestrator:** load the claude role skill inline instead of an opener turn
- **web:** warn on a running session's resume command
- **session:** publish the runtime id and offer a copyable resume command
- **director:** decide by default; reserve the human for unsure strategy, architecture and implementation
- **web:** trim the evolution drawer to goal and progress
- **director:** bounded lens delegation at replan/checkpoint (TP-0366)
- **evolution:** decision packet for replan/checkpoint rows
- **web:** state an evolution's criteria once, in the Acceptance tab (TP-0368)
- **evolution:** let the Director append a criterion (ADR 0037)
- **prototype:** give the evolution one criteria list, in the Acceptance tab (TP-0367)
- **evolution:** rename aim to goal and raise the criteria ceiling to 128
- **evolution:** test the aim against the criteria and diverge at a checkpoint
- **web:** state a card's subtask progress in the drawer
- **web:** move an evolution's earlier increments into Relations
- **server:** declare and enforce the SSE resource bounds (TP-0344)
- **web:** data-driven descendant cards and a card subtask meter
- **web:** show every kind's drawer badge and lead the head with Live
- **web:** epic progress line, review target line and drawer Reviews group (TP-0339)
- **web:** show an epic's subtask progress and a review's audited card (TP-0339)
- **coding-init:** ship the gate layers and a GitLab pipeline
- **install:** seed the fleet cap from the host's vCPU count
- **orchestrator:** lower the default card-session cap to 8
- **orchestrator:** put a landing hold on the card trail
- **evolution:** P7 worker re-read, in-turn self-check and docs/skills closeout
- **web:** ripple the Live dot instead of scaling it
- **orchestrator:** recover a dead worker's row on a 1 s clock (TP-0277)
- **orchestrator:** pause new turns while the host CPU is saturated (TP-0278)
- **web:** breathe the Live dot and repeat the badge in the drawer head
- **sessions:** the board reaps its own dead session rows (TP-0283)
- **observability:** time the skill opener (TP-0279)
- **orchestrator:** decouple planning from turns in the resident pool (TP-0275)
- **evolution:** budget, epochs and observability (TP-0233)
- **board:** mark a card whose session is genuinely live (TP-0260)
- **web:** make review a Kind filter row and drop the review switch (TP-0261)
- **web:** every card states its kind; reopen control is a button (TP-0259)
- **events:** project projection for events follow/tail --project (TP-0257)
- **orchestrator:** raise the default card-session concurrency cap to 16
- **evolution:** the replan phase, its two decision actions and dedicated settle probes (TP-0232)
- **evolution:** gate an APPROVE on frozen criteria and their commands (TP-0231)
- **evolution:** make the second container kind behave like a container (TP-0230)
- **evolution:** web badge, kind filter, create panel, drawer brief and progress
- **acceptance:** derive acceptance_ready on the wire, clients read it
- **roles:** record placements and migrate roles between agent kinds
- **evolution:** intake draft, human freeze and the safety-cap raise
- **evolution:** add the evolution kind, its brief and shape guards
- **relations:** raise parent fan-in cap to 32
- **skill:** judge director decisions by the most correct solution
- **drawer:** give the relations area its own tab
- **drawer:** give prerequisite rows the card-row status shape
- **landing:** keep the verdict across a merge conflict
- **drawer:** show each subtask's status as a card row
- **install:** enable the supervisor by default
- **orchestrator:** land lanes in the project's integration worktree

### Changed

- **loop:** bind foundation-only loop vocabularies and guard them (TP-0540)
- **business-strings:** bind orchestrator duplicates to their sources
- **business-strings:** bind cli and server duplicates to their sources
- **business-strings:** bind core and foundation duplicates to their sources
- **vocabulary:** widen the browser mirror and bind the web call sites
- **vocabulary:** bind the activity event writers to ACTIVITY_EVENT
- **orchestrator:** keep the queue-row literal in the openTriage filter
- **status:** source every status value from the foundation constants
- **loop:** name the shared wire values in foundation (TP-0513)
- **errors:** source every error code from the ERROR_CODE names table
- **loop:** name the close-out card states, cite the terminal enum
- **catalog:** one assignee-range reader; ADR matches the send rule (TP-0441)
- **B16:** session telemetry strip — model, tokens, time, skills
- **skills:** merge the Linus workflow and self-check into work.md
- **skills:** keep the contract and delegate craft
- **reviewer:** verify a non-commit delivery at its locator
- **worker:** generalize the default executor beyond code work
- **director:** one authoritative home per rule
- **create:** one composer, no evolution kind switch (R20)
- **skills:** move the review card contract into the lifecycle layer
- **skills:** move project rules and worktrees into coding-init
- **skills:** move system initialization into coding-init
- **session:** keep the no_plan doc beside its function (TP-0233)
- **evolution:** badge, kind filter, evolution create, drawer and progress
- **jobs:** remove the renamed source files
- **jobs:** drop the product- prefix from the scenario files
- **jobs:** route the role through three scenario files
- **orchestrator:** drop the unused runGit import from board

### Fixed

- **skill:** keep the container image path out of the Doubao bundle
- **install:** refuse supervisor actions from a non-login install root
- **vocabulary:** leave the intake example ladder literal
- **intake:** let a worker's own intake request wake the owning supervisor
- **orchestrator:** bind queue-row done to QUEUE_STATUS.DONE
- **verify:** skip a shebang line in the business-strings lexer
- **loop:** judge half-cleaned lanes by card state and orphan grace
- **orchestrator:** move an unusable lane slot aside before re-attaching (TP-0493)
- **watchdog:** never judge an epic or evolution container a stall (TP-0495)
- **doctor:** count a missing worker worktree only while its session is open (TP-0494)
- **orchestrator:** re-attach a lane branch left behind by a killed worktree add (TP-0493)
- **web/dom-smoke:** serve the item read's five collections from the fixture
- **web:** stop showing the session cost estimate (TP-0483)
- **session:** keep an interrupted turn's reading and publish telemetry at init
- **comments:** make limit 0 a real no-cap read, and refuse a negative bound
- **web:** keep the drawer's 200-row trail and refresh a closed drawer from the summary read
- **worktrees:** never let a free zone license the scope file
- **orchestrator:** strip an attached input redirect < from a skill read path
- **orchestrator:** do not count redirect targets or sed -i files as skill reads
- **assignee:** write the snapshot on the id path too (TP-0441)
- **web:** the drawer's assignee badge reads the assignment snapshot
- **web:** the card badge reads the assignment snapshot, never the roster
- **orchestrator:** the reopen path no longer repeats the role skill pointer
- **skills:** give the six principles one home and keep their ordering in the lane
- **orchestrator:** bind acceptance items that start with -- in the = form
- **web:** rename the zh review chip to 需验收
- **orchestrator:** admit a project mapped to a repository subdirectory
- **stall:** exempt legitimate waits, keep a page from clearing, label each block
- **landing:** match the process dir at the project's repo-root prefix
- **stall:** do not let the notice reset its own progress clock
- **landing:** the loop's .meerkat/ runtime state never blocks a landing
- **loop:** the ping's only kill is a stuck start
- **director:** restore the triage classification phrase
- **director:** restore phrases pinned by downstream skill tests
- **evolution:** carry the 128 ceiling to the web mirror, prototype and docs
- **web:** the evolution ledger states the round's review verdict
- **orchestrator:** record a reported state-write failure as pool_heartbeat_failed
- **server:** refuse a malformed request target with 400, not 500
- **skills:** a card defaults to todo, backlog only on an explicit hold
- **web:** name the evolution kind 持续改进 in Chinese
- **server:** give taskd the one process-level crash boundary (TP-0333)
- **orchestrator,server:** keep a failed timer callback a record, not a crash (TP-0334)
- **orchestrator:** build the landing-hold case on an untracked file inside the delta (TP-0327)
- **orchestrator:** name the contradictory is_error + subtype=success result (TP-0318)
- **orchestrator:** give every pool_killed record the same phase/age_ms/pool_pid (TP-0319)
- **orchestrator:** clear a lane's build-artifact link before worktree removal
- **skill:** keep the epic page inside its 8k token budget
- **orchestrator:** block a landing only on tracked work or an untracked file the incoming diff writes (TP-0295)
- **web:** make the Live wave a real ring — the box-shadow ripple never moved
- **sessions:** refuse a non-object meta before the pid-start merge (TP-0283)
- **evolution:** validate checkpoint decisions and read a released hold as audit (TP-0233)
- **evolution:** carry the loop's evolution defaults to the planner (TP-0233)
- **evolution:** a released card is not held, and both surfaces count increments (TP-0233)
- **workflow:** treat an absent landing resolution as missing, and keep it in the snapshot (TP-0271)
- **evolution:** the hold replay also closes the review it replaced (TP-0232)
- **evolution:** merge repeated criterion answers by worst status (TP-0231)
- **evolution:** replay a hold whose marker landed but whose move did not (TP-0232)
- **orchestrator:** prune settled landing holds and split the console queue (TP-0256)
- **scaffold:** skip .meerkat/ in the skills-tree guard (TP-0217)
- **sla:** decide the negative predicates on the single-card read (TP-0213)
- **workflow:** count archived terminal resolution attempts (TP-0221)
- **evolution:** one filter reset and a Kind-aware list reload
- **evolution:** keep --criterion inside the baseline lock and CAS
- **install:** report multi-kind and empty record drift correctly
- **doctor:** close a blocker the active snapshot no longer carries
- **workflow:** keep live originals' resolution cards in the decision snapshot
- **doctor:** read the board by need, not in pages
- **sla:** read the rule's scope, not a storage-ordered board page
- **workflow:** plan from a complete decision snapshot, never a capped read
- **acceptance:** mark a shortened frozen criterion instead of cutting it silently
- **acceptance:** name the unmatched key and its closest frozen criterion
- **install:** register launchd units for the next login
- **core:** name a duplicated rollup entry in the stale re-dispatch and hold (TP-0201)
- **workflow:** name the missing rollup gap on an epic re-dispatch (TP-0190)
- **loop:** make a corrupt landing-hold ledger visible and map it for consumers (TP-0175)
- **orchestrator:** fast-forward a primary checkout only when clean
- **loop:** make a dirty landing target a visible hold, not a silent retry (TP-0175)
- **loop:** name the gap when a review verdict cannot be applied
- **orchestrator:** explain an empty dispatch queue, flag unapplied reviews (TP-0178)
- **loop:** bound taskctl output explicitly so a board read stops hitting ENOBUFS

## [0.3.0] - 2026-11-11

### Added

- **create:** one-description create surface with a three-row routing ladder
- **console:** list an external block as operator work
- **loop:** keep the director lane read-only; the director closes every open item at triage
- **domain,web:** a blocked card may move to todo, backlog or canceled
- **cli:** flatten the loop group and split board/loop status
- **reviewer:** scenario-based audit architecture with project scenarios
- **loop:** full tool access per session, with a deny list for the reviewer
- **loop:** restore the reviewer's one-shot independent review subagent
- **web:** name the review card and show its status chip in Acceptance
- **loop:** surface blocked decision holds to the human register
- **foundation:** add the cycle verdict and settled levels; the doctor reports cycle
  verdicts and failing workflow actions
- **loop:** a claim-cycle exit interrupts the turn
- **board:** one automation identity (Board, kind system)
- **loop:** name a lane by task, round and title slug
- **health:** board health, liveness probe and loop visibility
- **skills:** accept any task or plan and audit plans in three passes; file an
  out-of-scope defect as a backlog follow-up
- **web:** render drawer prose fields as Markdown
- **skills:** project epic graphs with generic-layer decoupling
- **supervisor:** open card sessions with a formatted system prompt
- **loop:** keep long-lived units up and back off a failed boot
- **events:** add `--hold` and `--event`, and hold the chat watch in the background
- **list:** server-side filters and offset pagination
- **board:** read a 500-card working set, active-first with a finish-time terminal
- **web:** assignee filter, searchable task menu and task backfill
- **drawer:** kind badge, recursive descendants and relation groups
- **loop:** the ping is the pool's single kill authority; one liveness verdict in six
  states with no startup window
- **web:** one agent per sidebar row and searchable assignee/label menus
- **web:** an Activity row opens its tab and focuses the entry

### Changed

- **install:** drop the OpenClaw target for a two-skill IM route
- **web:** remove the drawer's inert Resume control
- **supervisor:** keep the loop's state at the config root
- **tools:** one lane-tool table for adapters and the installer
- **deferrals:** expose the hold decision
- **skill:** rename `reviewer_prompt` to `reviewer_handoff`
- **prompt:** drop the team-role layer and thin the review prompts
- **reviewer:** keep the universal audit floor in SKILL.md
- **skills:** state role prompts and card-session rules as positive actions
- **skill:** route each card operation to its own scenario page; split the card schema,
  the lifecycle reference and `cli.md` by topic
- **review:** complete the review-kind refactor across the fixtures, drawer badge and CLI doc

### Fixed

- **web:** hide archived projects from the rail, switcher and create form; hide
  review-kind rows on the server-paged list
- **health:** name the operator action and the ping's read-only probe
- **create:** name who handles the work in one example only
- **skill:** keep the meerkat bundle inside its budget after the merge
- **rollup:** cite one anchor per done child and cap the epic evidence at the report limit
- **patrol:** never record an alert the transport could not deliver
- **verify:** accept a live busy verdict after EPIPE in the loop soak
- **skills:** keep the director skill's boundary positive; leave the scope-changing
  defect to the decision map
- **cli:** name the reject unit in the remaining help surfaces; honor `--if-version` on
  `issue meta`, `issue update` and `issue assign`
- **loop:** stamp the hold marker at execution time and keep the same-tick hold when the
  action cap splits the pair
- **loop:** count review rejections, not delivery rounds
- **loop:** route a landing conflict back as rework
- **loop:** settle the remaining poll failure paths
- **loop:** park a review after repeated crash recoveries; park cards after stale-claim
  recovery is exhausted
- **loop:** read a handoff round marker that carries its refs; make handoff turn
  timeouts transient
- **loop:** judge unlanded by the delivery round
- **loop:** gate the previous-manager reap on pid and start token
- **loop:** name an unclassified card before a round is spent
- **loop:** reap orphaned children, re-own live claims and bound shutdown
- **foundation:** a long-lived entry survives a closed stderr
- **supervisor:** read the reviewed round from `review_round`
- **skills:** carry the epic acceptance mode in the graph
- **patrol:** settle admission and post-claim failures at their bounds; claim and
  dispatch stale cards as the assignee
- **claim:** cover the unassigned stale_same window, defer a claim whose route moved,
  and keep the assignee's role on stale recovery
- **orchestrator:** pass the container suite on Node 22
- **orchestrator:** continue a rework in the same workspace and session
- **orchestrator:** settle a failed handoff instead of leaving a dead claim
- **web:** settle the settings focus and the prototype's dialog measurement
- **drawer:** close the people rows' edit windows

## [0.2.1] - 2026-11-03

### Added

- **loop:** sign the director lane as Director
- **web:** restrict status editing to the human-facing subset
- **web:** an Activity row opens its tab and focuses the entry

### Fixed

- **docker:** give taskd a writable data volume on a fresh checkout
- **web:** align the list's left edge with the filter bar
- **web:** keep the filter bar's height beside an overflowing view
- **state:** fsync durable json and record process start tokens

## [0.2.0] - 2026-11-03

### Added

- **worktree:** project-owned branch rules and a session lifecycle
- **setup-meerkat:** split setup into six rounds and delegate the instruction entry
- **skill:** keep the watch out of the conversation
- **loop:** remove subagent capability
- **skill:** watch the human queue on an event clock
- **loop:** split card-session failure, status and doctor by lane
- **loop:** run every review card in its own session
- **storage:** drop the project reviewer column
- **project:** remove the project reviewer override
- **install:** remove the deployment reviewer config
- **loop:** resolve the review assignee from the role catalog
- **loop:** make a review card's assignee authoritative
- **install:** place team skills on the primary agent kind
- **skill:** review any delivered card, with shape floors as refinements
- **loop:** route roles by the install kind order and publish a local catalog
- **loop:** load the role skill inline on Codex and Pi
- **loop:** load the lane skill at session open and slim the handoff
- **acceptance:** one card word, off | auto | human
- **setup:** initialize the team contract with the task entry
- **loop:** let the director consume an accepted handoff
- **loop:** bound every cycle and park what cannot advance
- **skill:** audit every card shape with a floor, not a ceiling
- **loop:** hold a worker for the ladder and settle on the release
- **skill:** split the human console out of the director
- **team:** roles are skills, the director decides, installation routes
- **loop:** run each card in its own worker session and resume it by id
- **doctor:** report deferred admission and stale workspaces
- **doctor:** report the cards that keep looping
- **export:** carry the landing markers a card is accepted with
- **doctor:** list the done cards whose lane never landed
- **doctor:** name the acceptances the board refused
- **loop:** manual mode is a human session agenda
- **loop:** expose doctor on the CLI surface and in the docs
- **loop:** add a read-only daily-inspection doctor command
- **crash:** one process-level crash boundary for the loop entries
- **setup-meerkat:** propose which platform runs which role
- **install:** run one loop supervisor per machine by default
- **setup-meerkat:** plan and write the CI job that closes a security arm
- **scripts:** add the loop-acceptance comment repair
- **deliver:** refuse an unanchored `met` before the report is written
- **loop:** add a bounded routing fallback for a card left unowned
- **loop:** report a todo card no scan can claim, and make a team assignee-only
- **skill:** route a team card at creation from the ownership guide
- **security:** add a free security toolchain, CI gates and a reviewer checklist
- **setup-meerkat:** route a session's own work through the team's ownership guide
- **web:** the Acceptance tab can accept or send back
- **cli:** close the tokenizer's switch set and gate --as-human
- **loop:** one worktree per card, and acceptance lands the branch
- **delivery:** a path anchor must name its commit
- **web:** a waiting row opens the drawer on the tab its reason names
- **create:** a human's card names its reporter
- **cli:** add --prefix to project create/ensure and make --id optional
- **web:** guide the create-project prefix and name the 1-4 refusal
- **waiting:** a row states the action and the ask, not only the state
- **prefix:** enforce a 1-4 [A-Z0-9] project prefix on every create path
- **skill:** record a standard technical specification at docs/tech-spec.md
- **acceptance:** review every card; the mode selects the closer
- **skill:** create queues the card, and a plan travels as plan.md
- **order:** make the assignee weight order the only task-list order
- **setup-meerkat:** ask the card scope and own the task entry
- **meerkat:** decide a card's language from the conversation
- **cli:** let issue get include the trail, reports, edges and sessions
- **review:** make a review prove its claims instead of asserting them
- **projects:** keep one local map at the config root, managed by taskctl
- **setup-meerkat:** ship an ownership guide instead of a team decision policy
- **config:** move the per-kind config to the taskctl program root

### Changed

- **loop:** remove the board-interface gate
- **actor:** retire the taskd kind — the board writes as system, acceptance by evidence
- **team:** scope the roles and make the self-check prove its claims
- **team:** keep role workflows to task process and quality
- **roles:** make the loop policy authoritative and load ownership.md
- **skills:** rename the board skill to meerkat
- **roles:** drop the stale stateDir parameter type

### Fixed

- **verify:** skip real-git worktree cases in the git-less image
- **loop:** claim an assigned card as its assignee
- **loop:** keep the resident pool alive on an idle board
- **loop:** keep worker sessions out of the lane pool count
- **loop:** land a human-closed lane under the project's merge target
- **loop:** read the wire's project_id in the director lanes
- **loop:** make the worker hold real and settle only on release
- **loop:** count admission deferrals and escalate a looping card
- **admission:** reconcile stale workspaces and refuse a doomed review target
- **workspace:** repair a worktree instead of re-deferring
- **workspace:** probe a rework base instead of trusting it
- **verify:** rebuild the frontend stage on every gate run
- **install:** stop the local hub before the taskd guard restarts the board
- **loop:** one supervisor log at the config root, tagged with actor_kind
- **hub:** replace a hub from another protocol generation and stop it on install
- **loop:** say when an acceptance has no lane to land
- **loop:** route a refused acceptance back as a new round
- **acceptance:** refuse an APPROVE the board can never act on
- **install:** restart the services an install just made stale
- **loop:** settle what is knowable before asking the human
- **loop:** escalate a workflow action that keeps failing
- **loop:** a stand-down is a completed handoff, and history rows are terminal
- **loop:** a container is not a stale worker
- **loop:** cap each log line in the doctor digest
- **loop:** report in_review as facts, not as aged review cards
- **taskd:** close on a failed pointer write and on a server error; derive the shutdown exit code
- **session:** a failed pool start is a recorded return, not an unhandled rejection
- **install:** retry a bootstrap refused while the old job is going away
- **install:** enable reloads a unit whose loaded definition changed
- **install:** keep the recorded human name across a forced reinstall
- **loop:** make every action's note retry-idempotent
- **scripts:** use the canonical entry-point guard in the repair
- **loop:** make the approve action retry-idempotent
- **install:** let the loop's scan set come from the per-kind config, not a unit flag
- **core:** record the claimant as assignee when claiming from the public pool
- **cli:** drain a large --json payload before exiting
- **install:** detect pi-subagents in pi 1.x's npm layout
- **verify:** give install-e2e a command anchor the delivery gate accepts
- **loop:** landing honours the project's declared integration branch
- **loop:** the card brief cannot block its worktree's cleanup
- **web:** the acceptance empty copy names verdicts only
- **web:** board filters must not narrow the waiting queue
- **loop:** admit review cards when the original brief is already watched
- **web:** split the drawer's acceptance criteria from delivery verdicts
- **loop:** let the control turn run the command its prompt names
- **install:** keep the mode when stripping the retired project-map key
- **install:** leave a symlinked legacy skill alone
- **install:** force replaces the installer's files, not the operator's
- **roles:** drop the loop state directory as a roles root
- **ci:** drop the invalid setup-node input
- **release:** hand npm an absolute tarball path

## [0.1.2] - 2026-10-27

### Added

- **An interactive install wizard.** `install.sh`, `npx meerkat-taskpanel` and the global
  npm install now share one wizard. Run it on a terminal with no options (or pass `-i`)
  and it asks for the install root, the install mode (full / skills only / server only),
  the agent kinds, your board name, link-or-copy, and the claim, workflow and optional
  supervisor policies. `--yes`, piped input and `--dry-run` never prompt.
- **A human name for the board.** The wizard records it as `TASKCTL_HUMAN` in the server
  tree's `.env`, and `taskd` uses it as the default actor for requests that carry no
  `X-Taskctl-Actor` header — the browser UI and `curl`.

### Changed

- Fresh installs default the agent name to `Worker` and the reviewer lane to `Reviewer`.
- Published packages now carry an npm provenance attestation: the release pipeline runs
  the full container suite on the tagged tree, builds and installs the tarball, then
  publishes over OIDC trusted publishing.

### Fixed

- `src/foundation/constants.mjs` is bumped with the other manifests, so `taskctl --version`,
  `/health` and `/meta` cannot report a stale version after a release.

## [0.1.1] - 2026-10-27

### Fixed

- The `taskd` keepalive guard now writes its launchd/systemd units under the install root
  (`<home>/.meerkat-taskpanel/scheduling/`) instead of a stray `<home>/taskpanel`
  directory beside it.
- The guard is no longer loaded when a board is already answering `/health` at the runtime
  pointer's address. A second `taskd` on that port only restarted into `EADDRINUSE`; the
  install now leaves the running board alone and reports what it found.

## [0.1.0] - 2026-10-27

First public release.

### Added

- **The board engine** — the domain model, state machine and a single-file SQLite store
  (`node:sqlite`) with append-only numbered migrations. Core invariants — claimability,
  the dependency DAG, the delivery gate and the append-only trail — are enforced by
  database triggers as well as by the application layer.
- **`taskctl`** — the command surface for projects, issues, comments, reports, sessions,
  events, export/watch and the loop. Every write carries an actor kind and a session id,
  and every command can answer `--json`.
- **`taskd`** — the loopback HTTP/SSE service behind the board UI and remote callers, with
  a single-writer lock, token and CIDR access control, bounded write contention
  (`503 DB_BUSY` with `Retry-After`) and a graceful, bounded shutdown that ends SSE
  streams with a named `shutdown` frame.
- **The board UI** — a read-only kanban over the same state: the board, the task drawer
  (details, comments, reports, activity and attachments), question answering, and epic
  roll-up visibility. The only human write paths are comments and answers.
- **Dependencies and epics** — `depends_on` DAG edges for parallel and blocked work,
  parent edges for epic roll-up, and `--check-blockers` on claim. An epic is accepted
  through its roll-up report, which must name every child and be current.
- **The delivery gate** — `in_review` requires a report for the current delivery round;
  the one waiver (`--no-report --reason …`) is recorded as `report_waived`. `done` checks
  the report against the card's frozen acceptance baseline, with one acceptance mode and a
  direct-accept path (`deliver --to done`) for cards whose mode allows it.
- **Review cards** — review is an ordinary `kind=task` card carrying an immutable
  `review_of_id` / `review_round` identity, with a card-derived lifecycle policy,
  per-project review policy and auto-accept, a reviewer lane, and refusal of reopen,
  parent/child and review-of-review writes.
- **Questions and re-queue** — a blocked agent leaves a `question`; any human comment
  resumes the card for a fresh worker, with a decision-driven re-queue and a time
  contract.
- **Sessions and continuity** — deterministic session ids derived from
  `task + owner + segment`, opaque session metadata, natural-key close, and a global
  session list.
- **The append-only record** — comments, reports and activities cannot be edited or
  deleted, with a board-wide activity cursor, lossless paging and `Last-Event-ID` replay
  over SSE.
- **One local event hub per board** — `taskctl events hub` owns the host's single SSE
  connection and fans it out to watchers and the loop subscriber. `export watch` keeps a
  card brief fresh, registers with the hub, stops when every card is done, and is bounded
  by `--ttl` (default 120 minutes).
- **The `.meerkat/<identifier>/` process directory** — an exported card brief, kept fresh
  by the hub watch, plus per-task notes and downloaded attachments.
- **`meerkat-loop`** — the external scheduler: a free 60-second ping, a bounded
  600-second continue turn (SLA patrol → workflow → poll), a resident session pool with a
  configurable concurrency cap, a reviewer lane, and event-driven dispatch. It speaks only
  `taskctl` and declares `task-interface v1` compatibility (`taskctl loop compat`).
- **SLA and workflow alerts** — SLA thresholds configured from `.env` and published on the
  API; a notify-only patrol; de-duplicated workflow alerts with a ledger.
- **Installers and distribution** — `install.sh` targets `claude`, `openclaw`, `codex`,
  `pi`, `server` and `all` (every agent kind plus the server), merge-style and
  idempotent, with `--prefix`, `--link`, `--force`, `--dry-run`, `--no-automation`,
  `--skip-node-check`, and supervisor `enable` / `status` / `disable`.
- **npm/npx distribution** — `npx meerkat-taskpanel` installs the server, `taskctl` and
  every agent skill; the tarball carries the built `web/dist`, so the install needs no
  build step and no network.
- **`setup-meerkat`** — installation detection and repair, plus an optional team setup
  (role workflows, native agent definitions, plan-file conventions) built around an
  adversarial decision round.
- **Markdown export** — `taskctl export md` writes one canonical card per task, with
  modern acceptance criteria.

### Changed

- The platform concept is consistently called an **actor kind**; *host* now means the
  machine, throughout the CLI, board and docs.
- Configuration is **one `.env` at the install root**, read by both `taskctl` and `taskd`
  (the process environment wins key by key, CLI flags win over both, and `--env-file` /
  `MEERKAT_TASKPANEL_ENV_FILE` selects another file). **Breaking:** `<dataDir>/taskd.env`
  is no longer read.
- `--target all` now means every agent kind **plus** the server; `--no-server` keeps an
  agent-only install.
- Identity is required on every command that talks to the board (`--actor-kind`,
  `--agent`); the local read `taskctl status` reads the runtime pointer instead.
- The loop's live transport is the local event hub rather than a direct stream, and its
  poll registers the card brief **before** the claim.
- Logging is leveled (`debug` / `info` / `warn` / `error`) with a logfmt text line;
  `taskd` owns and rotates `<dataDir>/logs/taskd.log`.
- The board skill no longer carries periodic reporting or statistics: the append-only
  record is the history, and reporting is a client-side consumer of
  `issue list --json --include-archived`.
- Review is a marker on an ordinary task card, not a card kind; the separate deploy kind
  is retired in favour of one acceptance mode.

### Removed

- OpenCode and Cursor support.
- The legacy one-shot wake glue and the review compatibility layer.
- The `ready` / `failed` status aliases and the writerless `## Progress` section in
  Markdown export.
- References to external protocol documents.

### Fixed

- A reviewer's verdict is read at the review card's own round, and a closed review no
  longer hides the original card.
- Review-card creation invariants (the original must be `in_review`) and relation writes
  that would make a review card a parent or a child.
- SLA patrol correctness gaps, and a truncated `original_unseen` verdict is marked
  undecidable instead of silently passing.
- The activity cursor is lossless and indexed; the event hub preserves deferred
  registrations and promotes detached reuse.
- Drawer lists are newest-first with precise relative times, an awaiting card opens where
  the answer is written, and the create dialog's status value is left-aligned.
- `issue get` shows the card title.
- The subscriber unit points at the event hub instead of a direct stream.

[0.1.1]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.1.1
[0.1.2]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.1.2
[0.2.0]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.2.0
[0.2.1]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.2.1
[0.3.0]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.3.0
[0.4.0]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.4.0
[0.4.1]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.4.1
[0.4.2]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.4.2
[0.5.0]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.0
[0.5.1]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.1
[0.5.2]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.2
[0.5.3]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.3
[0.5.4]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.4
[0.5.5]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.5
[0.5.6]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.6
[0.5.7]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.5.7
[Unreleased]: https://github.com/tanyu216/meerkat-taskpanel/compare/v0.5.7...HEAD
[0.1.0]: https://github.com/tanyu216/meerkat-taskpanel/releases/tag/v0.1.0
