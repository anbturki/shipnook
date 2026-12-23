# HTTP API

The API listens on port 3930. Every path under `/v1` needs `Authorization: Bearer <key>`. Bodies are JSON unless said otherwise.

| Call | Does |
|---|---|
| `GET /v1/info` | Says how builds and programs are isolated, the images, the services and the base address |
| `GET /v1/apps` | Lists apps by name |
| `PUT /v1/apps/{app}` | Makes an app, or changes nothing when it is there |
| `GET /v1/apps/{app}` | Reads one |
| `DELETE /v1/apps/{app}` | Removes one with its deployments, values and domains: 204 |
| `PUT /v1/apps/{app}/values/{NAME}` | Sets a value for its programs, `{"value": "..."}`: 204 |
| `DELETE /v1/apps/{app}/values/{NAME}` | Removes it: 204 |
| `PUT /v1/apps/{app}/domains/{host}` | Shows the app at a domain of yours: 204 |
| `DELETE /v1/apps/{app}/domains/{host}` | Stops that: 204 |
| `POST /v1/apps/{app}/deployments` | Makes a deployment that waits for its files: 201 |
| `GET /v1/apps/{app}/deployments` | Lists them, newest first |
| `POST /v1/apps/{app}/rollback` | Puts back an earlier deployment: of those that were in production, the one that was there last |
| `POST /v1/apps/{app}/restart` | Starts the program in production anew: 204 |
| `GET /v1/deployments/{id}` | Reads one |
| `PUT /v1/deployments/{id}/files` | Takes its files, a gzipped tar as the raw body, and starts the work: 202 |
| `GET /v1/deployments/{id}/build-log?from=0` | What the build printed, as text |
| `GET /v1/deployments/{id}/logs?lines=200` | What the program printed last, as text. For one that did not start, the build log has it |
| `POST /v1/deployments/{id}/promote` | Puts it into production |
| `DELETE /v1/deployments/{id}` | Removes one that is not in production, or stops one under way: 204 |

These need no key: `GET /healthz`, `GET /readyz`, and `GET /domain-check?domain=`, which answers 200 when the name shows something and 404 when it does not. A proxy asks it before it gets a certificate.

## Deploy

1. `PUT /v1/apps/hello`
2. `POST /v1/apps/hello/deployments` with the fields of [`shipnook.json`](../README.md#describe-an-app), without `app`, as `config`:

   ```json
   { "config": { "kind": "static", "output": "public" }, "production": true }
   ```

3. `PUT /v1/deployments/{id}/files` with the archive. Files not sent within an hour are not waited for.
4. Read `GET /v1/deployments/{id}` until `status` is `ready` or `failed`.

```json
{
  "id": "d3f1c0a97be24d5168aa07c2e",
  "app": "hello",
  "number": 4,
  "status": "ready",
  "failure": null,
  "config": { "kind": "static", "output": "public", "image": "node" },
  "url": "http://d3f1c0a97be24d5168aa07c2e.localhost:3931",
  "isProduction": true,
  "createdAt": "2026-01-05T10:00:00.000Z",
  "readyAt": "2026-01-05T10:00:01.000Z"
}
```

| `status` | Means |
|---|---|
| `awaiting_files` | Made, with no files yet |
| `queued` | Waits for its turn |
| `building` | Is built, or its files are put in place |
| `starting` | Its program was started and does not answer yet |
| `ready` | Its address works |
| `failed` | It ended for the reason in `failure` |

| `failure` | Means |
|---|---|
| `files_not_sent` | No files came within an hour |
| `files_not_valid` | The archive is damaged, or a path or link in it leaves the folder |
| `build_failed` | The build ended with another exit code than 0, or ran out of memory |
| `build_timed_out` | It took longer than `DEPLOY_BUILD_SECONDS` |
| `output_missing` | The folder in `output` is not there, or there are no files |
| `output_too_large` | More than `DEPLOY_MAX_FILES_MB` or `DEPLOY_MAX_FILES`, or paths of over 200 characters on average for as many files as are allowed |
| `did_not_start` | The program ended, or its health path did not answer in time. The build log holds what it printed |
| `interrupted` | The server restarted meanwhile |
| `server_error` | Something on the server's side; its log says what |

With `"production": true` the deployment is promoted once it is ready, unless a later one was promoted meanwhile.

Links in a static site are left out, and the build log names them.

## Follow a build

`GET /v1/deployments/{id}/build-log?from=N` answers up to 256 KB from byte `N` on, with the place to go on from in the header `x-next-offset`. An empty answer means that there is nothing more now. A log keeps the first megabyte.

## An app

```json
{
  "name": "hello",
  "url": "http://hello.localhost:3931",
  "productionDeployment": "d3f1c0a97be24d5168aa07c2e",
  "domains": ["www.example.com"],
  "values": ["API_TOKEN"],
  "createdAt": "2026-01-05T09:59:00.000Z"
}
```

`values` holds names only. Promote, rollback and `PUT /v1/apps/{app}` answer with the app.

## Lists

`limit` is 20 unless given, and 100 at most. `{"data": [...], "nextCursor": "..."}` goes on with `cursor=` until `nextCursor` is `null`.

## Refusals

They are [RFC 9457](https://www.rfc-editor.org/rfc/rfc9457) problem details with a stable `code`:

```json
{ "type": "about:blank", "title": "app_not_found", "status": 404, "code": "app_not_found", "detail": "No such app" }
```

| Status | `code` |
|---|---|
| 400 | `invalid_request`, `image_not_allowed`, `service_not_allowed` |
| 401 | `unauthorized` |
| 404 | `not_found`, `app_not_found`, `deployment_not_found`, `domain_not_found`, `value_not_found`, `site_not_found` |
| 405 | `method_not_allowed` |
| 409 | `domain_taken`, `files_already_sent`, `deployment_not_ready`, `deployment_in_production`, `nothing_to_roll_back_to`, `no_production` |
| 413 | `body_too_large` |
| 416 | `range_not_satisfiable` |
| 502 | `app_not_answering` |
| 503 | `too_many_running`, `image_unavailable`, `unavailable` |

Every answer carries `x-request-id`, which the server's log names too when something failed.
