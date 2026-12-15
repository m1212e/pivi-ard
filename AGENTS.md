# ARD Mediathek, a pivi app

This is an app for pivi, a TV box. It is a small program that the pivi host runs in a sandbox and
talks to over JSON-RPC on stdin/stdout. It sends data (home cards, screens as a tree of nodes)
and answers requests. The host renders everything.

**Read `node_modules/@pivi/sdk/skills/pivi-app/SKILL.md` first.** It is the guide to building a
pivi app, and `node_modules/@pivi/sdk/skills/pivi-app/references/protocol.md` is the exact
protocol. The comments in `node_modules/@pivi/sdk/src/*.ts` are the specification of every field.

## Files

- `manifest.json`: what the app is, which features it implements, and which hosts it may reach
  (`network.domains`). Every host the app contacts must be listed, or it fails silently in pivi.
  `api.ardmediathek.de` serves pages, images and subtitles. The streams come from each
  broadcaster's own CDN names (`*.ard-mcdn.de`, `*.akamaized.net`, `*.akamaihd.net`,
  `*.daserste.de`, `*.br.de`, `*.ndr.de`, ...), and the HLS masters redirect between them, so
  `manifest.spec.ts` checks a list of hosts seen in the wild against the domains.
- `main.ts`: connects the app to pivi with `defineApp`. One `browse` screen: a sidebar of sections
  and a main area with a stack of opened views (a show, a page of shelves, the grid behind a
  shelf) that "Back" walks down. Also the dashboard, `resolveStream` and `resolveNext`.
- `api.ts`: ARD's page-gateway API (api.ardmediathek.de), the JSON service behind
  ardmediathek.de. Parsing (`parse*`) is kept apart from fetching and tested in `api.spec.ts`
  against trimmed recorded responses in `fixtures/`. Item pages only answer without the
  `application/vnd.ard.api-v1+json` accept header, so no request sends one.
- `library.ts`: what the app remembers per profile in `/storage`: the history, saved shows and
  recent searches. The mediathek has no account to keep them in.
- `strings.ts`: the app's own words in German and English (the content is German either way).

## What is implemented

- **Browsing**: the home page (a hero and its editorial shelves), the Filme, Serien, Dokus, Sport,
  Kinder and Nachrichten editorials as shelves, and every broadcaster's own mediathek (Sender).
  A shelf with more than it shows ends in a card that opens all of it as an infinite grid.
- **Shows**: a show page with its picture, description, trailer, a season picker and the
  episodes (oldest first per season, infinite scroll otherwise). Versions with audio
  description, sign language or plain language are hidden from shows and search, where they
  would double every row.
- **Live TV**: every ARD channel's livestream, plus event livestreams (a match) with their start
  time. Playing one before it starts says when it starts.
- **Search**: live results while typing, show suggestions on the on-screen keyboard, recent
  searches, shows as a shelf and videos as an infinite grid.
- **Playback**: the item page's HLS master (quality picker from its variant heights), or the
  progressive mp4 for the requested height when a video has no HLS or the CDN refuses the master.
  WebVTT subtitles, livestreams as live.
- **Autoplay**: an episode started from a season plays the next one, and the first episode of the
  next season after the last.
- **My Mediathek**: saved shows (Merkliste) and the history of played videos, kept on the box.
  The dashboard shows the latest played videos first, then the mediathek's picks.

Not implemented: resume positions (the host doesn't tell the app how far a video was watched),
sign-in (the ARD account adds nothing a TV needs).

## Commands

- `bun install`
- `bun run dev`: run the app against a fake pivi host. Try `status`, `dashboard`, `screen main`,
  `domains`, `problems`. `bun run dev -- --exec "domains"` runs commands once and exits non-zero
  when the host would reject something.
- `bun run validate`: static checks. `bun test`, `bun run typecheck`.
- `bun run image`: bundle the app and build its image from `Containerfile` with buildah
  (or podman).
- `bun run publish -- <registry>/<repository>`: build and push to any OCI registry, tagged with
  the manifest version and `latest`.

## Tools for agents

`pivi-app mcp` serves the dev harness as MCP tools (validate, start, status, screen, event,
stream, domains, problems, logs, build), registered for Claude Code in `.mcp.json`.
`bun run dev -- --preview` also shows the screens in a browser.

## Rules

- The app is bundled into one file with tsdown and runs on Node (`Containerfile`), and
  `bun run dev` runs that same bundle on Node. Use web standards and `node:` built-ins: no
  `Bun.*`, no `Deno.*`. Bun is the package manager and test runner, not an API.
- Never write to stdout: it is the protocol channel. Use `app.log` or `console.error`.
- Declare a feature for every handler you add, and add every contacted host to `network.domains`.
- Run `bun run dev` and check `problems` and `domains` after every change that touches the network
  or what the app publishes.
- Most streams are geo-blocked to Germany; testing from abroad, the tagesschau and KiKA
  livestreams and tagesschau clips are not.
