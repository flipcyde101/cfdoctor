# cfdoctor

Zero-dependency Node 24 ESM preflight auditor for Cloudflare Workers and Pages configurations (`wrangler.jsonc`, `wrangler.json`, and `wrangler.toml`).

## Requirements

- Node.js >= 24.0.0

## Usage

```bash
node ./bin/cfdoctor.js check [projectDir] [--strict] [--json] [--config <file>] [--env <name>]
```

On Windows PowerShell:

```powershell
npm.cmd test
node .\bin\cfdoctor.js check .\my-worker --strict
```

## Preflight Checks

1. **Entrypoint and Bundle Size**: Verifies `main` (or `pages_build_output_dir` / `assets.directory`) exists on disk, checks non-empty entrypoint, and flags source bundles exceeding Cloudflare Workers size thresholds (3 MiB Free warning, 10 MiB error).
2. **Runtime Compatibility**: Checks `compatibility_date` presence and ISO format, warns on dates older than `2024-09-23`, and errors when `node:*` built-in imports appear in source without `nodejs_compat` in `compatibility_flags`, including inherited vs overridden values in Wrangler named environments (`env.<name>`).
3. **Binding Integrity and Named Environments**: Detects duplicate binding names across `kv_namespaces`, `d1_databases`, `r2_buckets`, `queues`, `durable_objects`, `services`, `ai`, `assets.binding`, and `vars`, plus empty or placeholder IDs (`TODO`, `xxxx`, all-zero IDs, empty `id`/`database_id`). Enforces Wrangler inheritance rules so non-inheritable top-level bindings referenced in source are flagged when omitted in a named environment, and conflicts with inherited `assets.binding` are caught per environment.
4. **Cron Triggers**: Conservatively validates 5-field cron syntax across top-level and named-environment `triggers.crons` without deployment.
5. **Secret Hygiene**: Compares `.dev.vars.example` and referenced `env.<SECRET>` keys against `.dev.vars` without ever printing secret values, and verifies `.gitignore` excludes `.dev.vars` and `.wrangler`.

## Exit Codes

- `0`: Preflight passed
- `1`: Invalid CLI arguments
- `2`: Hard errors found (or warnings when `--strict` is enabled)

## License

MIT

Cloudflare numbers weekdays from 1 (Sunday) to 7 (Saturday). Use `*` for an unrestricted day field. The [Workers cron grammar](https://developers.cloudflare.com/workers/configuration/cron-triggers/#supported-cron-expressions) omits `?`, and [Cloudflare?s Saffron parser](https://github.com/cloudflare/saffron/blob/main/saffron/src/parse.rs) uses `*` for that wildcard. [Wrangler environments](https://developers.cloudflare.com/workers/wrangler/environments/) deploy as separate Workers. A KV binding declared only in production must also be declared in staging if staging uses it.
