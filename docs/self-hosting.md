# Self-hosting on one server

The supported default is one installation with Nginx, Web, API/queue worker,
PostgreSQL and Redis. There is no dependency on a second server or on the
maintainer's infrastructure. [How it works](how-it-works.md) explains the data
and request flow separately from these commands.

## 1. Prepare the generated game content

On Windows, follow the root [Getting started](../README.md#getting-started) steps
to restore the pinned bootstrap, build ToF Exporter, export your installed game
and apply the resulting update. The small bootstrap archive alone is not enough
to run all pages. An existing compatible generated update can be used instead
of repeating extraction for each server.

The generated destination is `apps/web/public`. Keep its manifests, catalogs,
runtime projections and media from the same data release. Do not upload your
personal game account files, private keys or a production database as game data.
Generated content is not committed to the source repository.

## 2. Prepare the server checkout

Use Docker Engine with Compose v2.27+ (or Docker Desktop with Linux containers),
Git and Node.js `>=24.15.0 <25`. Node is used by setup and the update helper;
application dependencies are installed inside the images. Use pnpm `12.5.1`
if you also generate data or build outside Docker.

Budget for both builds and running imports. A practical starting budget is
2 GiB RAM for a modest installation and 4 GiB or more when building on the same
machine. These are planning estimates, not measured minimum requirements.
Large JSON imports and parallel jobs need more headroom. Generated PNG libraries,
new image layers and backups can occupy several gigabytes; allow space for the
old and new application images during an update.

```bash
git clone https://github.com/smilekritik/tof-hub-public.git
cd tof-hub-public
node scripts/setup.mjs
```

Copy the generated `apps/web/public/` from step 1 to the same location in this
checkout. Copy content only, not the exporter machine's `.env`, keys, Git history
or user database. If the generated data predates the current runtime catalog
format, regenerate the runtime files before building, as described in
[Runtime data](architecture/runtime-data.md).

Setup generates independent secrets and creates the local working directories.
An existing `.env` is preserved. Do not replace it on subsequent updates.

## 3. Configure your address

For a local installation, defaults are sufficient. For your own domain, edit:

```dotenv
SITE_URL=https://your-domain.example
NEXT_PUBLIC_SITE_URL=https://your-domain.example
WEB_PORT=8080
QUEUE_CONCURRENCY=1
```

Keep `COMPOSE_PROJECT_NAME` unchanged after first start: it identifies the
persistent Docker volumes. Do not enable source-only imports, replica roles,
remote compute or external media for this one-server preset. Telegram and an
external data collector are optional; JSON import is available without them.

## 4. Start and verify

```bash
docker compose config --quiet
docker compose up -d --build --wait
docker compose ps -a
```

`migrate`, `provision` and `init-key` should finish successfully. PostgreSQL,
Redis, API and Web should become healthy. A cold build/start can take several
minutes. The generated data remains mounted from the host; images do not bundle
the entire PNG library.

Open `http://localhost:8080/`, `http://localhost:8080/api/v1/health` and the queue
at `http://localhost:8080/tools/queue/`. Empty rankings are normal in a new
database. Import a supported [JSON example](../examples/import/) from your own
installation and confirm it reaches a finished state.

For a remote Linux server, either configure HTTPS or inspect it through SSH:

```bash
ssh -L 8080:127.0.0.1:8080 your-user@your-server
```

Then open localhost in your own browser. The default host binding is intentionally
loopback-only; opening a firewall port does not change that binding.

## 5. Add your HTTPS reverse proxy

Use your existing host reverse proxy and certificate manager. Forward your
domain to `http://127.0.0.1:8080`. PostgreSQL, Redis and API ports stay unpublished.
For this additional host proxy, set `WISH_TRUST_PROXY_HOPS=2` in `.env` and
configure the host proxy to **replace**, rather than trust, incoming forwarded
addresses. For host Nginx, the proxy location should contain:

```nginx
proxy_pass http://127.0.0.1:8080;
proxy_set_header Host $host;
proxy_set_header X-Forwarded-For $remote_addr;
proxy_set_header X-Forwarded-Proto $scheme;
```

The bundled Nginx appends its own hop. Keep the default of 1 when it is the only
proxy, and do not use 2 if browsers can bypass your trusted host proxy. TLS
certificate setup remains with your own host/certificate manager. See
[Operations](operations.md#public-domain-and-https).

No DNS record for an additional asset or compute server is needed. The supplied
Nginx serves generated JSON and images from this server's public directory.

## 6. Update safely

Back up first and read the release notes. Pull source changes, prepare any new
compatible game-data inputs, then run:

```bash
git pull --ff-only
node scripts/update-service.mjs
```

The helper builds first. If there is accepted unfinished work, it refuses
activation and leaves the running application to finish it. Run it again later.
It creates a dated local backup before stopping the API and never deletes volumes.
During activation, the website can show a deliberate API maintenance message.
Old browser tabs may need a reload after a Web update.

If an activation fails after stopping the API, maintenance remains enabled.
Fix the reported problem, run `docker compose up -d --wait`, verify health and
then remove `ignore/service-state/api-maintenance`. Never remove another running
update's marker. See [Operations](operations.md) for backup/restore and recovery.

The helper updates application code. It does not atomically publish a new game
library, roll back database migrations or automatically clean Docker images.
Use the separate data-update procedure, and keep an off-machine backup.
