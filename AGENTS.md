# AGENTS.md — Obsidian Sync Turso Plugin

## Commands

```bash
pnpm dev          # Development build (watch mode)
pnpm build        # Full build: typecheck + esbuild
pnpm typecheck   # TypeScript only (tsc -noEmit)
pnpm lint        # Biome lint check
pnpm lint:fix    # Biome lint fix
pnpm format      # Biome format check
pnpm format:fix  # Biome format fix
```

## Order

```bash
pnpm lint -> pnpm typecheck -> pnpm build
```

## Architecture

- **Entry**: `main.js` (built from `src/main.ts`)
- **Obsidian API**: via `obsidian` npm package (type definitions only)
- **Database**: Turso/libSQL via `@libsql/client` with embedded replica

## Strict Rules

- NO `any` types — Biome errors on `noExplicitAny`
- NO `!` non-null assertions — Biome errors on `noNonNullAssertion`
- TypeScript strict mode enabled (`noImplicitAny`, `noImplicitReturns`)

## Package Manager

- **pnpm** — configured in `package.json` with `onlyBuiltDependencies: ["esbuild"]`
- **DO NOT use npm** — lockfiles are different

## Files

- `src/main.ts` — Plugin entry, event handlers, status bar
- `src/turso-client.ts` — libSQL client wrapper
- `src/settings.ts` — Settings interface + SecretStorage
- `src/settings-tab.ts` — Settings UI tab
- `src/sync-engine.ts` — Note CRUD + reconciliation
- `src/attachment-sync.ts` — BLOB attachment handling
- `src/queue.ts` — Offline queue with persistence
- `styles.css` — Status bar indicators
- `manifest.json` — Obsidian plugin manifest

## Build

esbuild compiles TypeScript to CommonJS for Obsidian. Output: `main.js`