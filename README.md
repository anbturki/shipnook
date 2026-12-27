# shipnook

A self-hosted server that deploys web apps to your own Docker host. One command sends a folder, builds it and gives you an address.

- **Static sites and server programs** in Node.js or Python, or in an image you add
- **An address for every deployment**, that never shows another one
- **Promote and roll back** without a new build
- **Your own domains**, behind Caddy or the proxy you already have
- **Builds in a container of their own**, with no access to your values, your network or the other apps
- **Previews that sleep** when nobody visits, and wake for the next visitor

**Status: alpha.** Anything may change between versions.

**Not here yet:** deploys from a git push, several hosts, disks that outlive a deployment, more than one copy of a program, and a web page to click on.

**Read this first.** Control of a Docker engine is the same as root on its host, and this server controls one. A single part of it, `driver`, holds the Docker socket; it has no network and takes a short list of requests. Whoever has the API key can still run programs on your host, inside the limits below. Keep the key as you would keep an SSH key.

## Quickstart

You need Docker Engine 28 or later with Compose, and Node.js 22 or later for the command.

```bash
npx shipnook@next setup
```

It asks for a folder, a port and the address apps get names below, and Enter takes the default of each. If your Docker has [gVisor](https://gvisor.dev) it uses that. If not, it says so and takes plain containers, which are enough for apps you trust. Then it downloads the image, starts the server, waits until it is healthy, and shows the address and where the key is.

It writes nothing until the last answer, and never into a folder that has files. The keys it makes are in `.env` in that folder, which only you can read and git ignores. With `--yes` it asks nothing and takes the defaults. `npx shipnook@next setup --help` lists a flag for each answer, which can also be in a file.

Install the command, and load the key into your terminal.

```bash
npm install --global shipnook@next
```

```bash
. ./shipnook/.env && export DEPLOY_API_KEY DEPLOY_URL
```

Make a small static site.

```bash
mkdir -p my-site && echo '<h1>Hello from my own server</h1>' > my-site/index.html
```

```bash
echo '{ "app": "hello", "kind": "static" }' > my-site/shipnook.json
```

Deploy it, and open the address it prints. Chrome, Edge and Firefox find names below `localhost` by themselves.

```bash
shipnook deploy my-site --production
```

For a program, get the [examples](examples) of this repository.

```bash
git clone --depth 1 https://github.com/anbturki/shipnook.git shipnook-source && cd shipnook-source
```

Give the next app a value before its first start. Values are sealed on disk and never shown again.

```bash
echo "Ada" | shipnook set greeter GREETING_NAME
```

Deploy a Node.js program. The first one waits while its image is pulled and its packages are installed.

```bash
shipnook deploy examples/node-server --production
```

```bash
curl http://greeter.localhost:3931
```

Change the greeting in `examples/node-server/app.js` and deploy again, without `--production`. The new address shows the change and the app's own address does not. Then promote it with the id that `list` shows, and roll back.

```bash
shipnook list greeter
```

```bash
shipnook rollback greeter
```

Back in the folder where you ran the setup, this stops the server and its programs and keeps all data. `npx shipnook@next start shipnook` starts them again, and takes a change in `.env`.

```bash
npx shipnook@next stop shipnook
```

This removes everything it made, with all apps. It asks first; `--yes` does not.

```bash
npx shipnook@next uninstall shipnook
```

## Describe an app

A `shipnook.json` in the app's folder says how to deploy it.

```json
{
  "app": "shop",
  "kind": "server",
  "image": "node",
  "build": "npm ci && npm run build",
  "buildEnv": { "PUBLIC_API": "https://api.example.com" },
  "output": "dist",
  "start": ["node", "server.js"],
  "healthPath": "/health",
  "services": ["postgres.internal:5432"]
}
```

| Field | For | Means |
|---|---|---|
| `app` | both | The app's name: up to 40 lower-case letters, digits and hyphens |
| `kind` | both | `static`: files the server sends. `server`: a program of yours |
| `image` | both | One of the server's images, `node` or `python` unless changed. The first one when left out |
| `build` | both | A shell command. Without one, the folder is deployed as it is |
| `buildEnv` | both | Values the build sees. They are stored and shown as they are: never put a secret here |
| `output` | both | The folder to deploy, such as `dist`. All of it when left out |
| `start` | server | The program and its arguments, run in the deployed folder |
| `healthPath` | server | A path that answers with a status below 400 once the program is up. `/` when left out |
| `services` | server | Private services it may reach, out of [those you offer](docs/configuration.md#private-services) |
| `notFound` | static | `404` shows your `404.html`. `index` shows `index.html`, for apps that route in the browser |

What a program has to do:

- Listen on `0.0.0.0` and the port in `PORT`. `HOST` is set to `0.0.0.0` too.
- Write files only to `/tmp`, which is in memory. Its own folder is read-only. There is no disk that outlives a restart: keep data in a database or a bucket.
- Use the proxy in `HTTP_PROXY` and `HTTPS_PROXY` to reach the internet, on ports 80 and 443. Node.js 24, Python's `requests` and `urllib`, npm and pip do so by themselves. A program that ignores the two gets no way out.

What is sent: with a build, the files git tracks and the new ones it does not ignore. Without a build, the files in `output`. Anything named `.git`, `.netrc`, `.git-credentials`, `.htpasswd` or `.pypirc`, or beginning with `.env`, never is. An `.npmrc` goes to the build and is not deployed. Other files with secrets are yours to keep out: a static site shows every file it has.

## What keeps apps apart

| `DEPLOY_ISOLATION` | What builds and programs talk to | Use it for |
|---|---|---|
| `gvisor` (default) | A second kernel, written in Go, that runs as an unprivileged program | Code you do not trust fully |
| `container` | The host's kernel, behind namespaces, no capabilities and Docker's seccomp filter. A kernel bug is a way out | Your own code |

The server says at start, and at `GET /v1/info`, which one it runs with. It never falls back to the second by itself. When you change it, no program keeps the old one: those in production start again and are away for about 10 seconds or more, a preview starts at its next visit, and a build or a start under way fails. If Docker has no gVisor, the `driver` does not start and says why in its log, and programs that run stay as they are until it does. gVisor is not a virtual machine: for code that may be written to attack you, use a host of its own.

Under both, each build and each program:

- runs as an unprivileged user with no capabilities, on a read-only system, with a limit on CPU, memory and processes
- has a private network with nothing on it but the gate, and no route to the host or to another app
- reaches public addresses through the gate, on ports 80 and 443 only, and never private, loopback, link-local or cloud metadata ones. The one exception is a program that asks for [a service you offer](docs/configuration.md#private-services)
- never holds the API key, the encryption key or the Docker socket

A build also has a limit on time and disk, and never sees the app's values. Dependencies run code when they are installed and when your program starts: a program does get its app's values, so a bad dependency in it can read them.

| Part | Does | Holds |
|---|---|---|
| `server` | The API, static sites, and passing visitors on | your keys and the data; no Docker socket |
| `driver` | Makes and removes containers, networks and volumes, and sets the limits of each itself | the Docker socket, and no network |
| `gate` | The only neighbour of each build and program: the way out, and the way in | nothing |

## Good to know

- **A deployment's address is open to whoever has it.** It has 96 random bits, so nobody guesses it, but it is not a login. A certificate made for one name alone is listed in public certificate logs, and the name with it. Use a wildcard certificate if that matters.
- **Give the base domain a domain of its own**, such as `example-apps.com`, not one below your main site. Scripts on a page can set cookies for the whole domain they are on. The server drops such cookies from programs' answers and cannot see those a script sets. See [docs/domains.md](docs/domains.md).
- Changed values reach a program at its next start: `shipnook restart APP`. A restart ends the program at once and has a short gap. A promotion or a rollback has no gap, because the program answers before visitors reach it.
- A preview that is put to sleep has a few seconds to finish, but no network any more. Write to a database as you go, not at the end.
- A program that ends is started again, after 1 second at first and up to 60 seconds when it keeps ending.
- A rollback goes to an earlier deployment: of those that were in production, the one that was there last. It brings back the files and the settings of a deployment. Values belong to the app, so they stay as they are now.
- The host's own public address counts as the internet. List it in `DEPLOY_DENIED_ADDRESSES` if services on it trust the host.
- The newest 10 finished deployments of an app are kept, with the one in production and the one a rollback goes to. Older ones are removed with their files.
- One server runs on one Docker host. One API key reaches every app: decide in your own tools who may use it.

## Running it

- The setup runs the published image, for amd64 and arm64. `DEPLOY_SERVER_IMAGE` in `.env` names its version. Without that line, `compose.yaml` in this repository builds the server from source.
- Both ports listen on `127.0.0.1` only. [docs/domains.md](docs/domains.md) shows how to put Caddy or your own proxy in front.
- [Install gVisor](https://gvisor.dev/docs/user_guide/install/) on the host for code you do not trust. CI runs every test both with it and with plain containers, on Ubuntu 24.04: see that the gVisor job has passed for your version before you rely on it.
- Close the one gap Docker leaves on some Linux hosts. If `sysctl net.ipv4.conf.all.rp_filter` says 0, the host may accept UDP packets that a container sends to it. This rule drops them; keep it across restarts:

  ```sh
  sudo iptables -I INPUT -i shb+ -j DROP
  sudo iptables -I INPUT -i sha+ -j DROP
  ```

- Back up the `data` volume and `DEPLOY_ENCRYPTION_KEY`, apart from each other. Without the key the values are lost. The files of server programs are in Docker volumes of their own and are not in that backup: deploy again on a new host.
- Every setting is in [docs/configuration.md](docs/configuration.md), every call in [docs/http.md](docs/http.md).

## Client

The package holds the command and a client for your own programs.

```ts
import { createDeployClient } from "shipnook";

const deploys = createDeployClient({
  url: "http://127.0.0.1:3930",
  apiKey: "...", // runs code on the server: keep it away from browsers
});

await deploys.ensureApp("hello");
const { id } = await deploys.createDeployment("hello", {
  config: { kind: "static" },
  production: true,
});
await deploys.sendFiles(id, archive); // a gzipped tar
const done = await deploys.wait(id, { onOutput: (text) => process.stdout.write(text) });
console.log(done.status, done.url);
```

## When to use something else

| Look at | When you want |
|---|---|
| [Coolify](https://github.com/coollabsio/coolify) or [Dokploy](https://github.com/Dokploy/dokploy) | A web page to manage everything, databases with a click, deploys from git, several servers |
| [Kamal](https://github.com/basecamp/kamal) | Your own Docker images on several hosts over SSH, with no server to run |
| [Dokku](https://github.com/dokku/dokku) | `git push` to one host, buildpacks and many plugins |

All of them are older and more widely used than this one. This server fits when you want a small thing you can read, with an HTTP API another program can drive, and builds and apps held apart from each other and from your network.

## Development

You need [Bun](https://bun.com), Node.js 24 and Docker.

```bash
bun install
```

```bash
bun run lint && bun run typecheck
```

Run the server from this folder, built from the source. The script writes the keys to `.env`:

```bash
sh scripts/setup.sh
```

```bash
docker compose up -d --build --wait
```

Remove it again. The second line takes away the programs and their files, which Compose does not know about.

```bash
docker compose stop server
```

```bash
docker compose exec driver node server/src/driver/main.ts remove-all
```

```bash
docker compose down -v
```

This starts its own containers on ports 3936 and 3937, runs the end-to-end tests and removes them:

```bash
bun run test
```

See [CONTRIBUTING.md](CONTRIBUTING.md) and [SECURITY.md](SECURITY.md). The project is provided as is.

Part of Duraton, a family of open source backend modules.

## License

[Apache-2.0](LICENSE). The packages inside the image are listed in [THIRD_PARTY_LICENSES](THIRD_PARTY_LICENSES).
