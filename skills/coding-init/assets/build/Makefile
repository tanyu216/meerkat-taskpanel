# <project> — the local build entry.
#
# One entry for the day-to-day commands: `make <target>`.
# Each target delegates to the stack's own command; this Makefile adds no implementation.
# Replace each <...> with the recorded stack's command and delete a target the stack does not have.
#
# `make check` is the local gate: fast and static, no service and no full suite.
# The full suite and the security arms run in CI on a remote push; the local hooks
# (`.githooks/`, installed with `make install-hooks`) call these same targets.

SHELL := /bin/bash

.PHONY: install install-hooks check test test-full build run fmt release-check security \
        security-dependency-audit security-secret-scan security-sast security-sbom

install: ## install the toolchain from the committed lockfile
	<install command>

install-hooks: ## point git at the committed hooks
	git config core.hooksPath .githooks

check: ## the local gate: lint, format check, typecheck, contract and drift checks
	<lint command>
	<format-check command>
	<typecheck command>
	<contract and drift checks, or delete>

test: ## the tests this change needs; CI runs the full suite
	<test command>

test-full: ## the full suite with the coverage floor; CI's gate
	<full test and coverage command>

build: ## produce the build artifact
	<build command>

run: ## run the service locally
	<run command>

fmt: ## rewrite formatting in place
	<format command>

release-check: ## version carriers, tag <-> version, changelog — before `git tag`
	<release check command, or delete>

security: ## the gating arms with the local toolchain, when installed
	<security command>

security-dependency-audit: ## one arm; CI runs the same command
	<dependency audit command, or delete>

security-secret-scan:
	<secret scan command, or delete>

security-sast:
	<SAST command, or delete>

security-sbom:
	<SBOM command, or delete>
