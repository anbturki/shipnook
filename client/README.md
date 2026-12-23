# shipnook

The command and the TypeScript client for [shipnook](https://github.com/anbturki/shipnook), a self-hosted server that deploys web apps to your own Docker host.

```sh
npm install --global shipnook@next
```

```sh
export DEPLOY_URL=http://127.0.0.1:3930
export DEPLOY_API_KEY=... # runs code on the server: keep it secret
shipnook deploy my-site --production
```

The folder needs a `shipnook.json`:

```json
{ "app": "hello", "kind": "static", "output": "public" }
```

`shipnook --help` lists the rest. The [README](https://github.com/anbturki/shipnook#readme) shows how to run the server.

From your own program:

```ts
import { createDeployClient } from "shipnook";

const deploys = createDeployClient({ url, apiKey });
await deploys.rollBack("hello");
```

A refusal is a `ShipnookError` with a stable `code`, such as `app_not_found`.

Alpha: anything may change between versions.
