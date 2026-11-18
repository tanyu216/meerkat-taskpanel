# Release and deploy

Release publishes a version; deploy runs it somewhere. They are separate paths and each records
its own `n/a — <reason>`.

## Release

- Build the artifact once and publish exactly the bytes that passed CI.
- A published version is immutable; fix forward under a new version.
- Cut a tag only from the mainline, and only when the version, the release notes and the artifact
  agree.
- Record the version carriers and the changelog policy; a feature branch does not write the
  changelog unless the recorded policy says so.

## Deploy

- Promote the same artifact from a release tag or the mainline; do not rebuild it.
- Secrets live in the deploy environment, never in the repository.
- Every deploy has a healthcheck, a recorded rollback and a post-deploy check that proves the
  running system, not the pipeline, serves the new version.
- A rollback names its trigger, who decides and the exact previous artifact.
- A rollback of the artifact is not a rollback of the data: a release that changes stored data
  records its own recovery step.
- The post-deploy check names the command or service definition it starts and the entry point
  that command runs.

## Record

Write the release and deploy paths into the standard or the architecture package, each with its
`n/a` when absent. A deploy path without a healthcheck, rollback and post-deploy check is not a
deploy path.

## Done when

Both paths are recorded or `n/a`, the artifact identity is fixed, and the rollback and recovery
steps name who decides and what runs.
