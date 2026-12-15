# SynoloGPT

Ask your Synology NAS questions in plain language — "How healthy are my drives?", "What does Security Advisor still flag?", "What's reachable from the internet?" — and get answers from ChatGPT, using your own ChatGPT plan. It's a DSM 7 package that opens in a DSM window and can only **read**: it never changes anything, and when something needs changing it tells you where to do it in DSM.

<p align="center">
  <img src="docs/screenshots/welcome.png" alt="SynoloGPT open in a DSM window, with suggested questions" width="100%">
</p>
<p align="center">
  <img src="docs/screenshots/answer.png" alt="SynoloGPT answering &quot;How do my drives look?&quot; with a table of drive temperatures and health" width="100%">
</p>

**Status:** early release (0.0.2), tested on DSM 7.4.1. Feedback and issues are welcome.

> Unofficial community project. Not affiliated with, endorsed by or supported by Synology Inc. or OpenAI. Synology and DSM are trademarks of Synology Inc.; ChatGPT is a trademark of OpenAI.

## Features

- Opens in a DSM window from the main menu, for administrators only.
- 17 read-only tools: system overview, storage and drive health (SMART), packages, file services, shared folders and permissions, users and groups, Security Advisor, logs, sign-in activity, current connections, certificates, scheduled tasks, network, remote access, and containers.
- Uses your ChatGPT plan through "Sign in with ChatGPT". You don't need an OpenAI API key, and there's no per-token billing.
- **Stop** an answer at any time (the Stop button or Esc); the question goes back in the box so you can resend it, for example with another model.
- The model list comes from your ChatGPT account, so new models appear without an update. The model you choose is saved on the NAS as your default, so it's the same in every browser and after you sign in to DSM again.
- **Saved chats** (optional): choose a folder in **Settings** and give the package's user write access to it. Each chat is saved there after every answer; open, continue or delete chats on the **Chats** page, or clear them all. Chats stay until you delete them.
- **Notes**: tell the assistant what you've decided (for example, "SSH is off on purpose"), so it doesn't keep recommending it.
- No DSM password is stored anywhere.

## How it works

| Part | Runs as | Does |
|---|---|---|
| Page (`nas/ui`) | Your browser, inside DSM | The chat interface. It runs the read-only DSM queries with **your own DSM session**, from a fixed list of read methods. |
| Gateway (`nas/ui/api.cgi`) | The package user | Checks that the request comes from the app's page, checks your DSM sign-in with DSM's own `authenticate.cgi` and that you're in the `administrators` group, then forwards the request to the service with your user name. |
| Service (`nas/server-nas.mjs`) | The package user, on 127.0.0.1 only | Holds the ChatGPT sign-in and talks to OpenAI. It never calls DSM. Saves chats, if you set up a folder for them. |

When ChatGPT asks for information, the service hands the tool calls to your open window, which fetches the data from DSM and posts it back. Closing the window stops any work in progress.

The first DSM user to connect a ChatGPT account becomes the owner, and only that user can use it. Disconnecting revokes the sign-in and frees it for someone else.

### What leaves your NAS

Your questions, your notes, and the parts of the NAS's settings, health and logs needed to answer them go to OpenAI. Before anything is sent, fields whose names look like passwords, keys or tokens are removed, and so are common forms of secrets inside text, such as `curl -u user:password` in a scheduled task's command or `password=...` in a log line (see `redact()` in `lib/tools.mjs`). That's a best effort and can't catch every secret written in free text. Requests are sent with `store: false` and count against your ChatGPT plan's limits.

Saved chats, if you turn them on, stay on the NAS in the folder you choose. They include what SynoloGPT read to answer, so choose a folder only you can open.

### Saving chats

1. Choose a shared folder that only you can open, for example a new shared folder named `SynoloGPT`.
2. In **Control Panel → Shared Folder**, select it and click **Edit → Permissions**. Choose **System internal user** in the list at the top left, tick **Read/Write** for `SynoloGPT`, and click **Save**.
3. In SynoloGPT's **Settings**, choose that shared folder (and a folder inside it, if you like) and click **Save**. SynoloGPT checks that it can write there and, if it can't, tells you which permission is missing.

Each chat is a file named `chat-<id>.json`. Choosing another folder later, or turning saving off, doesn't move or delete existing chats.

## Requirements

- DSM 7.0 or later, any model (the package is `noarch`).
- Node.js v26 from Package Center. Package Center installs it automatically as a dependency.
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

Other settings: `DSM_PORT` (default 5001); `DSM_CERT_NAME` (the certificate name to check, when `DSM_HOST` is an IP address); `DSM_CRED_TARGET` (Windows: read the user name and password from Credential Manager instead); `SYNOLOGPT_DATA_DIR` (where the dev ChatGPT sign-in is kept); `SYNOLOGPT_NAS_NAME` and `DEV_DSM_USER` (the NAS name and DSM user the page shows, handy for screenshots); `SYNOLOGPT_FS_ROOT` (a local folder that stands in for the NAS's `/` when saving chats; default `<data dir>/fs`, so create `<data dir>/fs/volume1/<share>` to choose that share).

To try the page with no NAS and no ChatGPT plan, use the stand-ins in `dev/`. `DEV_DSM_MODULE` swaps the DSM client for a fake with a few canned answers, and `SYNOLOGPT_API_BASE` points the service at a fake OpenAI. The fake sign-in needs a `credential.json` in the data folder; see `test/service.test.mjs` for its shape.

```sh
node dev/fake-openai.mjs 18455 &
DEV_DSM_MODULE=dev/fake-dsm.mjs SYNOLOGPT_API_BASE=http://127.0.0.1:18455/v1 SYNOLOGPT_DATA_DIR=/tmp/synologpt-dev node nas/dev-server.mjs
```

## Test

```sh
npm test      # node --test: tools and redaction, Markdown, chat storage, and the service end to end with a fake OpenAI
```

## Project layout

```
context/instructions.md   system instructions for the model ({{NAS}} becomes the NAS's host name)
lib/chat.mjs              one conversation turn on the Responses API, with tool calls
lib/chatgpt-auth.mjs      Sign in with ChatGPT: PKCE sign-in, token storage, refresh, revoke
lib/chats.mjs             saved chats: checking the chosen folder, saving, listing, deleting
lib/tools.mjs             the read-only tools (shared by the service and the page)
lib/dsm.mjs               Node DSM client, used only by the dev rig
nas/server-nas.mjs        the service that runs on the NAS
nas/ui/                   what DSM serves: page, window launcher, gateway CGI, config
nas/scripts/              start-stop-status for Package Center
nas/build-spk.mjs         builds the .spk (custom tar writer, no toolkit)
nas/dev-server.mjs        development rig
dev/                      stand-ins for DSM and OpenAI, for the tests and the dev rig
test/                     tests (node --test)
```

## Security notes

- The service listens only on 127.0.0.1. Every request must carry a key that's regenerated each time the service starts; only the package user can read it, and the gateway adds it after it has checked the DSM sign-in.
- The gateway lets in only members of the `administrators` group, and only requests that carry the page's `X-Requested-With: SynoloGPT` header (and, for POST, a JSON body). Another website can't send those without the browser asking DSM's permission first, so it can't use your DSM sign-in to change your notes or settings.
- Saved chats are written only inside a shared folder you choose and grant access to; the service checks the path can't lead outside it.
- Every tool is a fixed DSM read query. The model can't name a DSM API or method, and both DSM clients refuse any method that isn't a read.
- Tool output is treated as data. The instructions tell the model not to follow instructions it finds in logs or file names.
- The ChatGPT tokens are stored in the package's `var` folder with mode 600 and are never logged.

Please report security problems privately through [GitHub's private vulnerability reporting](https://github.com/chris-luton/SynoloGPT/security/advisories/new), not as public issues.

## License

[MIT](LICENSE)
