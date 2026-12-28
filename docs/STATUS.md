# Agent Personal Controller · Current scope

Explore approved actions in a single Windows application with a mock target for practice.

Start with the mock launcher. Windows interaction and focus preservation require a separate native check. The full package verifier expects additional materials.

## Validation boundaries

Start with the [source instructions](../README.md) and the [example or implementation](../config/workflows.example.json). Compare the observed result with the expected behavior before relying on it.

Use `START-APC-MOCK.cmd` on Windows for the mock target. Stop the mock session before running package checks.

Run `python scripts/check-public-source.py` with Python 3.10 or later for an offline link and inventory check. It does not install dependencies, start a service or validate application behavior.

## Test references

- [`src/tests/adapter.test.ts`](../src/tests/adapter.test.ts)
- [`src/tests/agentAccessBridge.test.ts`](../src/tests/agentAccessBridge.test.ts)
- [`src/tests/agentAccessMutationBridge.test.ts`](../src/tests/agentAccessMutationBridge.test.ts)

## Reporting results

Record the commit, operating system, tool versions, exact command and observed output. Distinguish source checks from interactive use, installation and release qualification. Mark checks that require unavailable inputs as unverified.

## Mock and package checks

Use the example workflows with the mock bridge. Review a proposed action, cancel it and confirm the mock target stays unchanged. For a second run approve only a harmless change in the mock target and compare its recorded state.

The [package verifier](../scripts/verify-package.mjs) checks a distribution assembled with runtime configuration, `MANIFEST.sha256` and `docs/build-evidence.json`. A fresh source checkout does not establish that evidence. Keep machine-specific configuration and private results outside version control.
