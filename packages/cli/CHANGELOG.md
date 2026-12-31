# transcripts-mcp

## 0.1.3

### Patch Changes

- 1e9727a: Publish the server to the official MCP registry
- 3778d0c: Update bundled dependencies to versions without known vulnerabilities

## 0.1.2

### Patch Changes

- 25c2f5c: Fix grep failing when a compressed Codex rollout is oversized or the archives exceed the scan limit. Grep now searches the rest and says what it left out

## 0.1.1

### Patch Changes

- 7304b46: Find and search compressed Codex rollouts across configured and default homes

## 0.1.0

### Minor Changes

- 5f246e3: Publish `transcripts-mcp` on npm and add a Cursor plugin. Run the server with `npx transcripts-mcp`.

### Patch Changes

- ccb656a: Use the same MCP tool descriptions and input constraints in the server and documentation.
- 336d696: Return `INDEX_REBUILD_REQUIRED` when the local index needs an upgrade, with instructions to rebuild it.
