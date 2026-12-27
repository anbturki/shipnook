# Domains and HTTPS

Both ports listen on `127.0.0.1`. For visitors, put a proxy with TLS in front.

## Pick a base domain

Every app is at `<app>.<base>` and every deployment at `<id>.<base>`. Use a registered domain that holds nothing else, such as `example-apps.com`. On `apps.example.com`, a script in any app could set cookies that your site at `example.com` receives.

Neighbours below one base domain are also one "site" to a browser, so `SameSite` cookies do not keep them apart. Apps that do not trust each other need a custom domain each.

Point these at your host:

| Name | Record |
|---|---|
| `*.example-apps.com` | `A` or `AAAA` |
| `deploy.example.com`, for the API | `A` or `AAAA` |

## With Caddy

In `.env`:

```sh
DEPLOY_BASE_URL=https://example-apps.com
DEPLOY_API_HOST=deploy.example.com
COMPOSE_FILE=compose.yaml:examples/caddy/compose.https.yaml
```

```sh
npx shipnook@next start shipnook
```

In a clone, that is `docker compose up -d --wait`.

Caddy gets a certificate for a name when its first visitor comes, after it asked the server whether the name shows anything. Two things follow from one certificate for each name:

- the names, those of deployments too, are listed in public certificate logs
- certificate authorities limit how many they give for one domain in a week

A wildcard certificate avoids both. Caddy needs [a DNS plugin](https://caddyserver.com/docs/automatic-https#dns-challenge) for one, which its standard image does not have.

## With your own proxy

- Send `*.<base>` and the custom domains to `127.0.0.1:3931`, and the API's name to `127.0.0.1:3930`.
- Pass the `Host` header on unchanged. It says which deployment to show.
- Let WebSocket upgrades through, and bodies as large as your apps need.
- Set `X-Forwarded-For` yourself, and drop what the visitor sent. The server adds the proxy's address to it and passes it on to the program.
- Compress there. The server sends files as they are.

## A domain of your own

```sh
shipnook domain add shop www.example.com
```

Then point the name at your host. A domain belongs to one app and always shows what is in production. The server does not check that the domain is yours, because whoever has the API key runs the host.

A program on its own domain may set cookies for the whole of it.
