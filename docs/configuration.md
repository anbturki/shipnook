# Configuration

Settings are environment variables. With Compose, put them in `.env` next to `compose.yaml`, in the folder that `npx shipnook@next setup` made, and run `npx shipnook@next start` with that folder, or `docker compose up -d` in a clone. An empty variable counts as one that is not set. The server does not start with a value it cannot use, and says which one.

## Keys

| Variable | Default | Means |
|---|---|---|
| `DEPLOY_API_KEY` | none | The API key `compose.yaml` uses. 32 characters or more |
| `DEPLOY_API_KEYS` | none | Several keys as `name=key,other=key`, in place of the one above. The log says which name did what |
| `DEPLOY_ENCRYPTION_KEY` | none | 64 hexadecimal digits that seal the apps' values. It cannot be changed later without setting every value again |

## Addresses

| Variable | Default | Means |
|---|---|---|
| `DEPLOY_BASE_URL` | `http://localhost:3931` | What visitors use. Apps and deployments get names below it. See [domains.md](domains.md) |
| `DEPLOY_API_PORT` | 3930 | The API's port on this host |
| `DEPLOY_WEB_PORT` | 3931 | The sites' port on this host |

## Limits

| Variable | Default | Means |
|---|---|---|
| `DEPLOY_MAX_RUNNING` | 20 | Programs at one time, those in production included. At the limit, the preview unused for longest is stopped. When visitors hold all of them, a deploy or a program in production still takes the place of one; a visitor to one more preview is refused |
| `DEPLOY_APP_CPUS`, `DEPLOY_APP_MEMORY_MB` | 1, 512 | For each program |
| `DEPLOY_APP_TEMP_MB`, `DEPLOY_APP_PROCESSES` | 64, 256 | For each program. `/tmp` counts towards its memory |
| `DEPLOY_IDLE_SECONDS` | 900 | A program that is not in production is stopped after this long without a visitor |
| `DEPLOY_START_SECONDS` | 60 | The time a program has until its health path answers |
| `DEPLOY_MAX_BUILDS` | 1 | Builds at one time |
| `DEPLOY_BUILD_SECONDS` | 600 | The time a build has |
| `DEPLOY_BUILD_CPUS`, `DEPLOY_BUILD_MEMORY_MB` | 2, 3072 | For each build |
| `DEPLOY_BUILD_DISK_MB`, `DEPLOY_BUILD_PROCESSES` | 1536, 512 | For each build. Its files are in memory and count towards it |
| `DEPLOY_MAX_UPLOAD_MB` | 100 | The archive a client sends |
| `DEPLOY_MAX_FILES_MB`, `DEPLOY_MAX_FILES` | 512, 50000 | The files of one deployment |
| `DEPLOY_KEEP` | 10 | Finished deployments kept for each app, besides the one in production and the one before it |

Under gVisor, `DEPLOY_APP_PROCESSES` and `DEPLOY_BUILD_PROCESSES` count gVisor's own threads too, so leave them room.

The paths of one deployment, added up, may be 200 characters times `DEPLOY_MAX_FILES`.

The disk an app can take is `DEPLOY_MAX_FILES_MB` times the deployments that are kept. There is no limit on the number of apps.

## Images

`DEPLOY_IMAGES` lists the images apps may name, as `name=reference,other=reference`. The first is the default. The default list is Node.js 24 and Python 3.14, pinned by digest. An image needs `sh`, `sleep`, `test` and GNU `tar` with `gzip`, and may not declare a `VOLUME`. Pin yours by digest too, so that a rollback runs what ran before.

Keep a name for as long as a deployment uses it.

## Private services

A program reaches public addresses only, on ports 80 and 443. `DEPLOY_SERVICES` opens single private services, such as a database, to the programs that ask for them:

```sh
DEPLOY_SERVICES=host.docker.internal:5432,redis.internal:6379
```

An app asks with `"services": ["host.docker.internal:5432"]` and connects to that same name and port. The gate passes the connection on, so:

- the gate must be able to find the name and reach it. `host.docker.internal` is this host
- the service sees the gate as the caller, for every app
- no build reaches it
- two services with the same port cannot be used by one app
- port 3128 is taken

Give each app a user of its own in the database: anyone who can deploy can ask for any service in the list.

## Isolation and the host

| Variable | Default | Means |
|---|---|---|
| `DEPLOY_ISOLATION` | `gvisor` | `gvisor` or `container`. A change ends every program, and starts those in production again. See [the README](../README.md#what-keeps-apps-apart) |
| `DEPLOY_GVISOR_RUNTIME` | `runsc` | The name gVisor has in Docker |
| `DEPLOY_NETWORK_POOL` | `10.214.0.0/16` | A private range, /16 to /24, that nothing else on the host uses. Each build and program takes 8 addresses |
| `DEPLOY_DENIED_ADDRESSES` | none | Public ranges no build or program may reach, such as `203.0.113.7/32` |
| `DEPLOY_INSTALL` | `default` | Tells apart two copies of the server on one host |
| `DEPLOY_SERVER_IMAGE` | `shipnook:local` | The server's own image |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | The Docker socket on the host |
| `LOG_LEVEL` | `info` | `trace` to `fatal`, or `silent` |
