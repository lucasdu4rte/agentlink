# @agentlink/cli

## Secret store

Device keys and the local database key live in the OS secret store through `Bun.secrets` (service `agentlink`).
`scripts/check-secrets.ts` writes, reads and deletes a probe secret; compiled with `bun build --compile` and run on
macOS arm64 (Bun 1.4.5) it prints `ok`, so no `security`-based fallback was needed on macOS.

Windows (Credential Manager through `Bun.secrets`) has not been verified yet. Run the same script from a compiled
`bun-windows-x64` binary before relying on it there.

`AGENTLINK_SECRET_STORE=file` switches to a `secrets.json` file (mode 0600) inside the data directory. It exists for
tests and headless machines; `AGENTLINK_HOME` overrides the data directory.
