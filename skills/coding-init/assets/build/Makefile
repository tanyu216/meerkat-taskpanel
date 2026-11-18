# <project> — the local build entry.
#
# One entry for the day-to-day commands: `make <target>`.
# Each target delegates to the stack's own command; this Makefile adds no second implementation.
# Replace each <...> with the recorded stack's command and delete a target the stack does not have.
#
# `make check` is the local gate: fast and static, no service and no full suite.
# The full suite and the security scans run in CI on a remote push.

SHELL := /bin/bash

.PHONY: install check test build run fmt security

install: ## install the toolchain from the committed lockfile
	<install command>

check: ## the local gate: lint, format check, typecheck
	<lint command>
	<format-check command>
	<typecheck command>

test: ## the tests this change needs; CI runs the full suite
	<test command>

build: ## produce the build artifact
	<build command>

run: ## run the service locally
	<run command>

fmt: ## rewrite formatting in place
	<format command>

security: ## the four arms with the local toolchain, when installed
	<security command>
