# Rio Futaba AI

A browser-hosted 3D companion: a VRM avatar with an online brain, an online
Japanese voice, speech recognition and long-term memory. Built from the
`riko-web` project and rebranded, redesigned and re-rigged for **Rio Futaba**.

Live site: https://jachixd.github.io/Rio_Futaba_bot/

## How it is put together

Static ES modules, no build step. `index.html` loads `app.js`, which imports the
modules and the `three` / `@pixiv/three-vrm` import map from a CDN.

| file | role |
| --- | --- |
| `app.src.js` | the app loop: ears -> brain -> voice -> body |
| `avatar.js`, `rig.js`, `face.js`, `motion.js`, `animator.js` | the VRM body, its expressions, blinks, gaze and lip-sync |
| `persona.js` | Rio's personality, jealousy levels, games, idle remarks |
| `groq-brain.js`, `fish-voice.js`, `ears.js`, `memory.js` | online brain, online voice, microphone, memory |
| `rio_optimized.vrm` | the model (VRM 1.0, 58 facial blend shapes) |

## Online backend (required, hosted separately)

The AI and voice are **online-only**. This repository is static: it holds no API
keys and generates no speech or text locally. Every reply and every spoken
sentence comes from the small proxy in `server/worker.mjs`, currently deployed at

    https://site-43c53528988b4cca8ce63dd3cac24b06.freebuff.page

That Worker holds `GROQ_API_KEY` / `FISH_API_KEY` as secrets and allows
`https://jachixd.github.io` in `ALLOWED_ORIGINS`. If you deploy your own copy of
the Worker, point `DEFAULT_ENDPOINT` in `groq-brain.js` and `fish-voice.js` at it
and add your page's origin to `ALLOWED_ORIGINS`.

## Personality

The Personality tab writes a jealousy level (Normal / Slight / Moderate / High).
The level is stored in `localStorage`, injected into the instructions sent with
every request, and used to pick her expressions, so it changes what she says next
rather than only what the panel displays.

## Deployment

`.github/workflows/deploy.yml` publishes the repository root to GitHub Pages on
every push to `main`. Because all paths are relative, the site works from
`/Rio_Futaba_bot/` without a base-path setting.
