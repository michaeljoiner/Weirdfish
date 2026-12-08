# design-lint (copy)

A copy of `port/tools/design-lint/lint.mjs` and `known.json`, so `bin/app-check` runs the full static checks on the
phone. The original is on the Mac; refresh this copy from it when the lint changes:
`cp port/tools/design-lint/{lint.mjs,known.json} port/phone-seed/lib/design-lint/`. `--render` does not work here
(it needs the Mac harness's browser); `app-check` uses only the static checks.
