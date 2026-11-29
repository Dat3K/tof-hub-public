# How ToF Hub works

This is the service guide for the public source release. The supplied Compose
stack runs on **one server**. It does not connect to the author's database,
compute nodes, Telegram account, analytics service or installation keys.
For installation commands, see [Self-hosting](self-hosting.md).

## The running services

```mermaid
flowchart LR
    browser[Browser] --> nginx[Nginx]
    nginx --> files[Generated JSON and images]
    nginx --> web[Next.js website]
    nginx --> api[NestJS API and queue worker]
    web --> api
    api --> postgres[PostgreSQL]
    api --> redis[Redis response cache]
```

Nginx is the only published container. It serves the generated files, forwards
pages to Next.js and forwards `/api/` to NestJS. PostgreSQL, Redis and the API
stay on the internal Compose network. The host port binds to loopback by
default; use your own HTTPS reverse proxy to expose it publicly.

Next.js renders the page shell and loads the data needed by each tool. Some
tools, including the gear optimizer, perform calculations in the browser.
The API handles persistence, imports, private access, rankings and queued work.
The same domain packages supply gear formulas to the API and browser tools.

Compose also has short-lived initialization tasks. `migrate` applies the
versioned schema as the database owner. `provision` creates or updates the
restricted runtime login. `init-key` creates an installation-specific RSA key
only when it does not already exist. These tasks exiting successfully is normal.

## Two different sources of data

**Game content** comes from an installed game client through ToF Exporter and
the maintained pipeline. Extraction, normalization, localization and generators
produce the JSON catalogs and media installed in `apps/web/public`.
This work happens before starting the website and again after game patches.
The site does not extract a game client when a visitor opens a page.

The bootstrap archive supplies extraction configuration, reference inputs and
historical assets. It is **not a complete generated website dataset**. A new
installation still needs a full export or an existing compatible generated update.
Global and MMO data retain their separate contracts. See [Pipeline](pipeline.md)
and [Data provenance](data-provenance.md).

**User content** reaches the API through imports and saved profiles. PostgreSQL
stores player records, gear observations, wish history, access grants, queue
payloads and processing checkpoints. The generated game library and user database
are different things: updating the game library does not replace user records.

## Importing a file

1. The browser submits a file or supported JSON. Size, encoding, format and
   domain checks reject invalid input. Public JSON import uses this installation's
   key and enters the same processing path as an encrypted file.
2. The API accepts a PostgreSQL queue job. Accepted payloads are durable; they
   do not live only in the API process's memory.
3. A worker claims the job with a lease. Heartbeats extend ownership. Fencing
   prevents an old worker from committing after ownership changes.
4. Players files use authenticated streaming and bounded record parsing.
   Each committed player has a durable unit receipt and progress checkpoint.
   A valid player is not discarded because a later player fails.
5. A deterministic invalid record can be rejected and counted. A database outage
   or lost lease is a processing interruption, not proof that the player's data
   is invalid. Retained work can retry with compatible handlers.
6. The browser follows the same job. It does not need to upload the file again
   after a temporary polling error. Private Build delivery remains readable until
   the client acknowledges its receipt or the delivery retention expires.

Identical in-flight Build requests can reuse compatible work; this is not a
permanent global ban on importing the same file again. Private deliveries and
per-client limits remain scoped to the requesting client.

Encryption and file integrity checks do **not** attest that game data came from
an unmodified game client. JSON import also does not bypass domain validation.
Files encrypted for another installation need its private key; use supported
JSON or export a new file for your own installation instead.

## Rankings and processing modes

The default public configuration uses `PLAYER_IMPORT_WRITE_MODE=legacy`,
`RANKING_READ_MODE=core` and local transport. Here `legacy` names the supported
single-database scoring path: the worker saves source records and their computed
scores in the same PostgreSQL. Rankings read those scores and cache responses
in Redis. Redis is disposable; deleting it does not delete accepted uploads.

The source also contains optional local projection, compute and Import Core
modules. They are disabled in the supplied stack. Source-only imports require
a separately prepared projection generation and publisher; changing one flag
does not provision them. No second server, WireGuard network, replica or external
asset domain is required for the documented installation.

Projection-aware configurations can expose `projecting`: source data is saved,
but the serving ranking has not caught up. Only `complete` exposes the finished
result. The normal single-server preset does not require a separate projector.

The interface distinguishes a successful empty result from an unavailable API.
No players matching filters is an empty state. Planned maintenance requires an
explicit maintenance marker/header. Other failures show a retryable error,
without exposing backend diagnostics or pretending the result count is zero.

## Queue concurrency and restarts

`QUEUE_CONCURRENCY=1` is the default. Setting it to `2` permits different task
kinds, such as a bulk Players file and a personal Build, to run together.
The queue still limits each kind to one running job. Increasing the budget
costs memory and database capacity; it does not make one file's players all run
in parallel. The supported total budget is 1–4.

An ordinary process restart keeps the database and accepted files. Recovery
requires a compatible handler/catalog version. An incompatible or repeatedly
failing job can be retained for operator recovery rather than silently skipped.
This is why the public update helper refuses activation while accepted jobs are
queued, processing or projecting. A backup and a checkpoint serve different
purposes; neither should be replaced with an instruction to re-upload everything.

## Updating and keeping data

`node scripts/update-service.mjs` builds before switching processes, enables an
explicit API maintenance response, holds the queue's PostgreSQL admission gate,
checks for unfinished jobs, backs up the database and installation key, runs
migrations/provisioning and waits for the updated services. It never restores
an old database during an application update. See [Operations](operations.md)
for failure recovery and limitations.

Keep these independent pieces: the `postgres-data` volume, the `api-private-data`
volume, `.env` and the generated public directory. A dump without its matching
installation key may leave encrypted imports or signed saved cards unusable.
Backups made on the same disk are useful for recovery, but are not protection
against losing that disk.

## Optional notifications and analytics

Telegram is off by default; all imports work without it. If you configure it,
the notification controller groups operation status around the archived file
and uses English operational messages. Repeated processing events do not prove
that the user submitted a new file. Delivery retries and import execution are
separate concerns.

Analytics is optional and is not provisioned by this Compose stack. No tracking
endpoint is necessary to run the website. See [Configuration](configuration.md)
before enabling an integration and use your own credentials and endpoints.
