# Agent Personal Controller

**Developer tool** · Source under review

Explore approved actions in a single Windows application with a mock target for practice.

[Current scope](docs/STATUS.md) · [Security](SECURITY.md) · [Contributing](CONTRIBUTING.md) · [Notices](THIRD_PARTY_NOTICES.md)

## Try a small example

Start with [`config/workflows.example.json`](config/workflows.example.json).

Review the allowed window titles before starting mock mode. Switch the foreground window and check cancellation. Package verification also requires local configuration, checksums and build evidence outside this source tree.

## Scope and data

Start with the mock launcher. Windows interaction and focus preservation require a separate native check. The full package verifier expects additional materials.

Use fictional inputs in a separate workspace. Keep credentials, personal data, exports and backups outside the checkout.

## Check the source

Use Node 24.18 or a compatible later 24.x release and npm. See [package scripts](package.json) for the full command list. Start in a clean checkout at the repository root.

```sh
npm ci --ignore-scripts
npm run build
```

Use `START-APC-MOCK.cmd` on Windows for the mock target. Stop the mock session before running package checks.

Keep the controller in mock mode. The type check (`npm run check`) covers the TypeScript sources. The full `validate` command also expects the privacy scanner and acceptance identity test, both absent from this checkout. Verify those controls separately before allowing any desktop action.

These checks cover selected components. See [validation boundaries](docs/STATUS.md) before using the results to assess a release.

## License

[Source-available evaluation](LICENSE) applies to the original project material. Third-party components retain their own terms.
