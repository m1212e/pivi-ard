# ARD Mediathek

Watch the ARD Mediathek on the TV: films, series with seasons and autoplay, documentaries, live TV
from every ARD channel, the regional broadcasters' mediatheks, search, a history and saved shows.
An app for [pivi](https://github.com/m1212e/pivi).

```sh
bun install
bun run dev        # run against a fake pivi host, type "help" for commands
bun run validate   # static checks
bun test
bun run image      # bundle the app and build its image with buildah (or podman)
```

See `AGENTS.md` for what each file does.

Install the published image in pivi with `ghcr.io/m1212e/pivi-ard`. A version tag (`v*`)
publishes it from CI (`.github/workflows/publish.yml`).

To install your own build, publish it to any OCI registry and enter the printed reference on
pivi's Apps page:

```sh
bun run publish -- ghcr.io/<you>/pivi-ard
```

The image is described by `Containerfile`: your `main.ts`, bundled with tsdown into one file, on
Node, for linux/amd64 and linux/arm64.
