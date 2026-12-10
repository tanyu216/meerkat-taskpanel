# Waiting: the director, a human, or blocked

This page is complete for the waiting branches; do not read the other scenario pages.

## A question for the director

A question for the **director** is an agent `question` comment plus a bounded hold:
`issue wait <ref> --question <id>`. `answered` continues in the same turn (re-claim if the
card is back in `todo`); `escalated`, `moved`, `timeout` and `error` end the turn. Once a
release (`in_progress → todo`) or a human answer (`awaiting → todo`) leaves the claim cycle,
the session and transcript are discarded and the next claim starts a **fresh worker**
(ADR 0017) — record durable context on the card or under `.meerkat/<id>/` before parking.

## A question for a person

A question for a person is **`awaiting`**, not `blocked` and not a chat message:
`issue move <ref> awaiting --awaiting-reason E3 --question "…"`. The reason is one of
`E1`–`E5`:

| Code | The matter |
|---|---|
| `E1` | business strategy / scope |
| `E2` | the acceptance baseline |
| `E3` | design / aesthetic direction |
| `E4` | security / data safety |
| `E5` | technical architecture and the implementation approach |

**Any human comment** re-queues the card (`awaiting → todo`) without a new delivery round;
leaving the claim cycle starts a fresh worker (ADR 0017). Only a direct `awaiting → in_progress`
resume stays in the same claim.

## Blocked

`blocked` is for everything else; `--blocked-reason` is optional. The literals are
[`../schema/blocked-reason.md#blocked_reason--what-a-blocked-card-is-waiting-for`](../schema/blocked-reason.md#blocked_reason--what-a-blocked-card-is-waiting-for).

<!-- read-next:begin -->
- [`../schema/blocked-reason.md#blocked_reason--what-a-blocked-card-is-waiting-for`](../schema/blocked-reason.md#blocked_reason--what-a-blocked-card-is-waiting-for)
- [`../lifecycle/transitions.md#1-the-vocabulary`](../lifecycle/transitions.md#1-the-vocabulary)
<!-- read-next:end -->
