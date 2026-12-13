# SynoloGPT

Ask your Synology NAS questions in plain language — "How healthy are my drives?", "What does Security Advisor still flag?", "What's reachable from the internet?" — and get answers from ChatGPT, using your own ChatGPT plan. It's a DSM 7 package that opens in a DSM window and can only **read**: it never changes anything, and when something needs changing it tells you where to do it in DSM.

<p align="center">
  <img src="docs/screenshots/welcome.png" alt="SynoloGPT open in a DSM window, with suggested questions" width="100%">
</p>
<p align="center">
  <img src="docs/screenshots/answer.png" alt="SynoloGPT answering &quot;How do my drives look?&quot; with a table of drive temperatures and health" width="100%">
</p>

**Status:** early release (0.0.1), tested on DSM 7.4.1. Feedback and issues are welcome.

> Unofficial community project. Not affiliated with, endorsed by or supported by Synology Inc. or OpenAI. Synology and DSM are trademarks of Synology Inc.; ChatGPT is a trademark of OpenAI.

## Features

- Opens in a DSM window from the main menu, for administrators only.
- 17 read-only tools: system overview, storage and drive health (SMART), packages, file services, shared folders and permissions, users and groups, Security Advisor, logs, sign-in activity, current connections, certificates, scheduled tasks, network, remote access, and containers.
- Uses your ChatGPT plan through "Sign in with ChatGPT". You don't need an OpenAI API key, and there's no per-token billing.
- **Stop** an answer at any time (the Stop button or Esc); the question goes back in the box so you can resend it, for example with another model.
- The model list comes from your ChatGPT account, so new models appear without an update.
- **Notes**: tell the assistant what you've decided (for example, "SSH is off on purpose"), so it doesn't keep recommending it.
- No DSM password is stored anywhere.

## How it works

| Part | Runs as | Does |
|---|---|---|
| Page (`nas/ui`) | Your browser, inside DSM | The chat interface. It runs the read-only DSM queries with **your own DSM session**, from a fixed list of read methods. |
| Gateway (`nas/ui/api.cgi`) | The package user | Checks your DSM sign-in with DSM's own `authenticate.cgi`, then forwards the request to the service with your user name. |
| Service (`nas/server-nas.mjs`) | The package user, on 127.0.0.1 only | Holds the ChatGPT sign-in and talks to OpenAI. It never calls DSM. |

When ChatGPT asks for information, the service hands the tool calls to your open window, which fetches the data from DSM and posts it back. Closing the window stops any work in progress.

The first DSM user to connect a ChatGPT account becomes the owner, and only that user can use it. Disconnecting revokes the sign-in and frees it for someone else.

### What leaves your NAS

Your questions, your notes, and the parts of the NAS's settings, health and logs needed to answer them go to OpenAI. Fields that look like passwords, keys or tokens are removed first (see `redact()` in `lib/tools.mjs`). Requests are sent with `store: false` and count against your ChatGPT plan's limits.

## Requirements

- DSM 7.0 or later, any model (the package is `noarch`).
- Node.js v26 from Package Center. It's installed automatically as a dependency, and v22 or v20 also work.
- A ChatGPT plan that allows "Sign in with ChatGPT" for apps.

## Install

1. Download `SynoloGPT-<version>.spk` from [Releases](https://github.com/chris-luton/SynoloGPT/releases), or build it yourself (below).
2. Package Center → **Manual Install** → choose the file → accept the warning that it isn't from Synology.
3. Open **SynoloGPT** from the main menu → **Connection** → **Sign in with ChatGPT**.
4. After you approve, the sign-in tab lands on an `http://127.0.0.1:1455/auth/callback?...` address that won't load. That's expected: copy the whole address, paste it into SynoloGPT and click **Finish**. (OpenAI's sign-in only returns to a loopback address, and the NAS isn't your computer, so the code is passed on by hand.)

Before uninstalling, click **Disconnect** on the Connection page so the ChatGPT sign-in is revoked at OpenAI, not just deleted from the NAS.

## Build

Requires Node.js 20 or later and has no dependencies.

```sh
node nas/build-spk.mjs            # -> nas/build/SynoloGPT-<version>-<build>.spk
```

The version comes from `package.json` (`version` plus `synology.build`). The icon PNGs in `nas/icon/png` are rendered from `nas/icon/icon.svg` by `nas/icon/render-icon.ps1` (Windows, uses Edge); re-run it only if you change the SVG.

## Develop

`nas/dev-server.mjs` imitates DSM on your computer, so you can work on the page and service without installing. It serves the UI at the DSM path, plays the part of `api.cgi`, and forwards the page's DSM queries to a real NAS through `lib/dsm.mjs`, signed in with an account you choose. Use a dedicated account. DSM's Auto Block can ban your computer's address after repeated failed sign-ins, so the client stops after one failure.

```sh
DSM_HOST=nas.example.com DSM_USER=reviewer DSM_PASSWORD=... node nas/dev-server.mjs
# open http://127.0.0.1:1456/webman/3rdparty/SynoloGPT/index.html
```

Other settings: `DSM_PORT` (default 5001); `DSM_CERT_NAME` (the certificate name to check, when `DSM_HOST` is an IP address); `DSM_CRED_TARGET` (Windows: read the user name and password from Credential Manager instead); `SYNOLOGPT_DATA_DIR` (where the dev ChatGPT sign-in is kept); `SYNOLOGPT_NAS_NAME` and `DEV_DSM_USER` (the NAS name and DSM user the page shows, handy for screenshots).

## Project layout

```
context/instructions.md   system instructions for the model ({{NAS}} becomes the NAS's host name)
lib/chat.mjs              one conversation turn on the Responses API, with tool calls
lib/chatgpt-auth.mjs      Sign in with ChatGPT: PKCE sign-in, token storage, refresh, revoke
lib/tools.mjs             the read-only tools (shared by the service and the page)
lib/dsm.mjs               Node DSM client, used only by the dev rig
nas/server-nas.mjs        the service that runs on the NAS
nas/ui/                   what DSM serves: page, window launcher, gateway CGI, config
nas/scripts/              start-stop-status for Package Center
nas/build-spk.mjs         builds the .spk (custom tar writer, no toolkit)
nas/dev-server.mjs        development rig
```

## Security notes

- The service listens only on 127.0.0.1. Every request must carry a key that's regenerated each time the service starts; only the package user can read it, and the gateway adds it after it has checked the DSM sign-in.
- Every tool is a fixed DSM read query. The model can't name a DSM API or method, and both DSM clients refuse any method that isn't a read.
- Tool output is treated as data. The instructions tell the model not to follow instructions it finds in logs or file names.
- The ChatGPT tokens are stored in the package's `var` folder with mode 600 and are never logged.

Please report security problems privately through [GitHub's private vulnerability reporting](https://github.com/chris-luton/SynoloGPT/security/advisories/new), not as public issues.

## License

[MIT](LICENSE)
