# 0048 — The decision lane's board surface is an allowlist

- **Status:** Accepted (2026-12-04)
- **Context:** ADR 0023 made the director lane read-only at the *file-tool* level
  (`Edit`/`Write` denied) and left its board authority a prompt rule: the skill says the lane
  decides and releases, but every `taskctl` verb — `issue claim`, `issue deliver`,
  `issue heartbeat`, `project map set`, `role sync`, the loop verbs — stays executable from
  the decision session. The board has no per-agent ACL (the actor layer records a kind and an
  id, and `human` is the only reserved word), so "做工即协议违反" had no enforcement and no
  observability: a decision turn that drifted into doing the work wrote the board as any
  worker would, and only the transcript would tell.
- **Decision:** The pool pins `TASKCTL_LANE=director` on the decision lane's session
  environment at spawn — the same environment fact `TASKCTL_AGENT` has been since TP-0567 —
  and the CLI front door (`src/cli/index.mjs`, before any board contact) reads it and refuses
  every command outside `LANE_BOARD_VERBS.director` (`src/foundation/role-tools.mjs`) with a
  new `LANE_VERB_FORBIDDEN` error. The allowlist is fail-closed and carries exactly the
  decision surface audited from the loop's question prompt and the `director` skill:
  the reads (`issue get/list`, `comment list`, `relation list`, `intake get/list`,
  `project dir`, `role list`) and the decision writes (`issue create/update/meta/move/assign`,
  `comment add`, `relation add`, `intake complete/fail`). The refusal names the lane and the
  command; the loop's existing settled/unsettled verification treats a turn whose writes were
  refused as unsettled, so the drift ends in a retry and a parked row, visible. The
  `director` skill states the protocol clause beside it: a decision turn decides,
  records and releases, and implementing the work inside the decision turn breaks the
  protocol.
- **Why:** The whitelist lands on the two faces that already existed — the lane surface
  (`role-tools.mjs`, ADR 0023's home) and the session environment identity (TP-0567) — so
  there is one mechanism, not a second permission system. Fail-closed is the safe direction
  for a guardrail: a missing read breaks a decision turn loudly in a lane whose charter is to
  ask, while a fail-open deny list would admit the next work verb by drift. Two contract pins
  keep the faces honest: every allowlist entry must resolve in the command registry, and
  every `taskctl` verb the director prompt names must be inside the allowlist.
- **Consequences:**
  - A decision turn that tries to claim, deliver, heartbeat, edit the machine project map or
    sync the role catalog is refused with `LANE_VERB_FORBIDDEN`, with the lane and the
    command in `details`. The refusal precedes any board contact, so it never depends on the
    board being up.
  - The lens children (ADR 0036) inherit the session environment, so they run under the same
    surface — consistent with their charter: they return candidates, the parent writes.
  - The reviewer lane keeps its board needs (claim, deliver, heartbeat on review cards) and
    is *not* keyed in; the table is per-lane, so a reviewer row can join later without a
    second mechanism. The reviewer's existing restriction stays the file-tool deny.
  - A human terminal and a non-loop director conversation carry no lane pin and keep the
    whole board: the guardrail covers the loop's decision lane, where the drift the card
    names happens unsupervised. Like every environment pin, a caller that strips
    `TASKCTL_LANE` from its own environment steps outside the gate — the same posture as
    ADR 0023's tool deny, a guard against drift, not a wall against an adversary.
  - Multiplexed JSON-RPC director lanes (Codex and Antigravity) get the pin too:
    `createJsonRpcAdapter` keys its server pool by canonical `agentEnv` identity (sorted
    entries including `TASKCTL_AGENT` and `TASKCTL_LANE`), so a director server never shares a
    process with unpinned or differently-keyed lanes, narrowing what prompt-only tool
    boundaries left open.
  - A new `taskctl` command defaults to *outside* the decision surface; the contract test
    fails the allowlist sweep only when a command is renamed out from under an existing
    entry, so additions need a deliberate whitelist decision.
- **Alternatives:**
  - **Actor-level verb ACL in the domain layer.** Rejected: it touches every command's
    signature to carry a lane the board does not model — the role-routing architecture change
    the card excludes — to guard a face the CLI front door already chokes.
  - **A write-verb deny list.** Rejected: fail-open in the wrong direction; the next work
    verb ships allowed until someone classifies it.
  - **Prompt-only (status quo).** Rejected: it is exactly the default habit the card
    upgrades; a protocol with no refusal path is not a protocol.
