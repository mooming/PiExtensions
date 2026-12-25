# PLAN — `auto-router` settings menu, `/auto-route-setup` removed

## Goal
Give `/auto-route` the same settings-menu treatment as `/auto-compact`: bare command opens
an interactive menu (short one-line descriptions, chosen style from the auto-compact work),
and `/auto-route-setup` is removed — model picking moves into the menu.

## Menu design
```
Auto-router settings                (ctx.ui.select; ESC = cancel → exit loop)
  Enabled: on (auto) — route jobs between the two tiers     ← toggles; "(auto)" shows the absent-field default
  Heavy model: p/m — runs difficult jobs                    ← pickModel (provider, then model)
  Light model: p/m — runs simple jobs                       ← pickModel
  Pin: automatic — pin one tier or leave automatic          ← submenu: automatic / heavy / light
  Show status — active model, tiers, last route             ← existing statusText
```
- Menu reloads the config each loop, so labels reflect the edit just made.
- Picking a model cancels → no change, back to the menu.
- Saving a tier warns when both tiers end up pointing at one model (routing could never
  switch) — behaviour inherited from the removed setup command.

## Subcommands (kept, extended)
| Command | Effect |
| --- | --- |
| `/auto-route on` · `off` | explicit enable/disable (new; mirrors auto-compact) |
| `/auto-route heavy` · `light` | pin, unchanged |
| `/auto-route auto` | clear pin, unchanged |
| bare | now the menu; previously a toggle |

## Stale references fixed in passing
- delegate tool text: "run /router-setup … enable it with /router" → point to `/auto-route`
- pin message: "until /router auto" → "until /auto-route auto"
- unconfigured guard message → points to the menu (bare command no longer blocked:
  unconfigured router opens the menu so models can be picked right there)

## Files
- `.pi/extensions/auto-router/index.ts` — commands section
- `.pi/extensions/auto-router/README.md` — command table, config-file note
- `JOURNAL.md` — decision log

## Steps
1. Implement menu, remove setup command, fix stale references.
2. Update README.
3. tsc --strict against Pi's shipped .d.ts (symlinked deps for typebox/pi-ai).
4. Harness test: stubbed ExtensionAPI + throwaway PI_CODING_AGENT_DIR, driving the real
   extension with classifier.ts imported as-is — menu flow, toggles, picks, pin, subcommands.
5. Commit.

## Verification
- tsc passes with zero errors.
- Harness assertions pass: labels carry current values, each edit persists, cancels change
  nothing, on/off/heavy/light/auto subcommands still work, same-model warning fires.
- `/auto-route-setup` no longer registered.

## Risks
| Risk | Mitigation |
|---|---|
| `enabled` absent = auto semantics | Label shows "(auto)"; toggle writes the explicit opposite of the effective state |
| Menu picks a model for one tier only | Both tiers compared after each pick; same-model warning |
| Stale help strings elsewhere | grep for `/router` across the repo before commit |
