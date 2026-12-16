<div align="center">
  <img src="https://raw.githubusercontent.com/sproutboat/.github/main/media/logo.png" width="96" height="96" alt="Sproutboat">
  <h1>Sproutboat</h1>
  <p><strong>Workers and Durable Objects, compiled ahead of time to native code.</strong></p>
  <p>
    <a href="https://sproutboat.com"><img src="https://img.shields.io/badge/website-sproutboat.com-5BD97A?labelColor=0E1310&amp;style=flat-square" alt="Website"></a>
    <a href="https://sproutboat.com/docs"><img src="https://img.shields.io/badge/docs-read%20the%20docs-5BD97A?labelColor=0E1310&amp;style=flat-square" alt="Docs"></a>
    <a href="https://github.com/sproutboat/sproutd"><img src="https://img.shields.io/badge/sproutd-alpha-orange?style=flat-square" alt="sproutd alpha"></a>
    <a href="https://sproutboat.com/#waitlist"><img src="https://img.shields.io/badge/Sproutboat%20Cloud-closed%20alpha-blue?style=flat-square" alt="Sproutboat Cloud closed alpha"></a>
  </p>
</div>

Sproutboat runs apps written for Cloudflare Workers. [sproutd](https://github.com/sproutboat/sproutd) is the open-source runtime: it compiles each app ahead of time to native code with Porffor, so many apps fit on one Linux server in little memory. [Sproutboat Cloud](https://sproutboat.com/#waitlist) runs the servers for you and is in closed alpha.

## Run it yourself

```sh
curl -fsSL https://sproutboat.com/sproutd/install.sh | sh
sproutd serve ./hello
```

> [!WARNING]
> **sproutd is alpha.** Use it for small apps you trust on one Linux x86-64 server with glibc. It is not a sandbox for untrusted code; serve only code you trust. See [limits and known issues](https://sproutboat.com/docs/get-started/sproutd-limits) and [COMPATIBILITY.md](https://github.com/sproutboat/sproutd/blob/main/COMPATIBILITY.md).

From there: [Run sproutd](https://sproutboat.com/docs/get-started/sproutd) · [Self-host Sproutboat](https://sproutboat.com/self-host) · [Docs](https://sproutboat.com/docs)

## Repositories

| Repository | What it is |
| --- | --- |
| [sproutd](https://github.com/sproutboat/sproutd) | Open-source runtime for Workers and Durable Objects on one Linux server. Apache-2.0. |
| [cli](https://github.com/sproutboat/cli) | The `sproutboat` command line: scaffold, build, run, deploy and manage apps. MIT. |
| [packages](https://github.com/sproutboat/packages) | Shared config, artifact, wire, assets and runtime packages. MIT. |
| [ikada](https://github.com/sproutboat/ikada) | Design tokens and React components on Base UI and Tailwind CSS v4. MIT. |
| [sproutboat](https://github.com/sproutboat/sproutboat) | Home of the self-hostable Sproutboat 2.0; Community 1.x is retired. |

## Contribute

Contributions are welcome. Start with [CONTRIBUTING.md](https://github.com/sproutboat/sproutd/blob/main/CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](https://github.com/sproutboat/sproutd/blob/main/CODE_OF_CONDUCT.md).

Report security issues privately as [SECURITY.md](https://github.com/sproutboat/sproutd/blob/main/SECURITY.md) describes, or email [security@sproutboat.com](mailto:security@sproutboat.com). Do not open a public issue.

<p align="center"><sub>Sproutboat Cloud is in closed alpha. <a href="https://sproutboat.com/#waitlist">Join the waitlist</a></sub></p>
