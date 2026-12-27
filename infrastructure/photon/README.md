# Photon: our own geocoder

[Photon](https://github.com/komoot/photon) turns addresses into coordinates and back, from
OpenStreetMap data. One server can answer for every appliance that can reach it. Lookups are free, and
place names and coordinates stay on machines we run.

Memory can query the private server directly. Portal is a separate route with its own operator,
network binding and fallback providers. Selecting Photon here does not configure Portal or Atlas.
Keep the listener private. Restrict it to the intended backend network and use HTTPS outside it.

## What it needs

| Database | Download | Disk in use |
|---|---|---|
| Planet | 64 GB | about 95 GB |
| North America | 16 GB | not measured |

Download sizes are from 2026-12-15 and grow by about 10% a year. An update holds the running
database, the new one and the download at once, so give the planet at least 300 GB, on an SSD. Photon recommends 64 GB
of memory for the planet under load. The defaults here (4 GB heap, 12 GB container limit) are a starting
point for a few lookups a minute; raise `PHOTON_HEAP` and `PHOTON_MEMORY` if answers are slow.

**Use the planet unless you are sure.** A regional server answers "nothing here" for everywhere else, and
gives points just across its border the nearest town inside it. Memory remembers both for good.

## Set up

On the server, with Docker and `lbzip2` installed, in this folder:

```bash
sudo install -d -o "$(id -u)" -g "$(id -g)" /srv/photon
cat > .env <<ENV
PHOTON_DATA_DIR=/srv/photon
PHOTON_BIND=<this machine's private network address>
PHOTON_UID=$(id -u)
PHOTON_GID=$(id -g)
ENV
./update-data.sh
```

Photon has no login, and what it is asked is personal. Use a private address
for `PHOTON_BIND` (Tailscale's, for example), and never publish it to the internet. `127.0.0.1` works only
for an API that runs directly on this machine: one in a container cannot reach it, even here.

In each appliance's `.env`:

```bash
GEOCODING_PROVIDER=photon
GEOCODING_PHOTON_BASE_URL=http://<PHOTON_BIND>:2322
GEOCODING_PHOTON_COVERAGE=regional
```

Then run its `docker compose ... up -d` again, which recreates the API and the worker with the new
settings; a plain restart does not. To go back, set `GEOCODING_PROVIDER=portal`. Answers already stored are kept either way,
and the Settings → Privacy → Place lookups switch still applies.

Use `planet` only after checking the server really has worldwide data. Regional mode
limits reverse lookups to 150 m. This avoids distant guesses, but a nearby object can still be on the
other side of a border. Check known points on both sides using public landmarks before any backfill.
Provide a final HTTP(S) URL without credentials, query parameters, redirects or a fragment.
Check the provider and origin under Settings → Privacy. Map imagery has a separate browser setting.

Cache keys separate providers, Photon endpoints, coverage modes and matching revisions. The default
Portal route keeps legacy keys to avoid rebilling. Old unmarked rows have unknown provenance.
A miss expires after seven days on a subsequent lookup. Changing configuration does not replay
historical stages, alter GPS or move existing pins. Preview suspect partial results before any repair.
Use the read-only report in this directory and review individual events before changing a pin.

## Update the map

New databases come out weekly. `./update-data.sh` fetches the newest, checks it, and switches over with a
short restart. If the new one does not start, it puts the old one back. Run it again after changing `.env`
or the `Dockerfile` too: with no newer database it only applies those.

## How answers differ from Google's

- House numbers and business names are patchier. A missing house number gives the street.
- Photon always offers its nearest guess, so Memory rejects matches that do not fit the query
  (`backend/apps/api/src/domains/geocode/util/photonMatching.ts`). Some real addresses come back as not
  found instead of wrong.
- Beyond 150 m a regional lookup declines the label. Worldwide mode may return a broader area.

## Credit

Map data is © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the ODbL. The
databases are published by [GraphHopper](https://download1.graphhopper.com/public). Photon is Apache 2.0.
