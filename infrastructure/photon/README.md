# Photon: our own geocoder

[Photon](https://github.com/komoot/photon) turns addresses into coordinates and back, from
OpenStreetMap data. One server can answer for every appliance that can reach it. Lookups are free, and
place names and coordinates stay on machines we run.

Portal cannot use it as set up here: it runs on Cloudflare and cannot reach a private network.

## What it needs

| Database | Download | Disk in use |
|---|---|---|
| Planet | 64 GB | about 95 GB |
| North America | 16 GB | not measured |

Download sizes are from 2026-12-15 and grow by about 10% a year. An update holds the old database, the
new one and the download at once, so give the planet at least 270 GB, on an SSD. Photon recommends 64 GB
of memory for the planet under load. The defaults here (4 GB heap, 12 GB container limit) are a starting
point for a few lookups a minute; raise `PHOTON_HEAP` and `PHOTON_MEMORY` if answers are slow.

**Use the planet unless you are sure.** A regional server answers "nothing here" for everywhere else, and
Memory remembers that answer for good.

## Set up

On the server, with Docker and `lbzip2` installed, in this folder:

```bash
cat > .env <<ENV
PHOTON_DATA_DIR=/srv/photon
PHOTON_BIND=127.0.0.1
PHOTON_UID=$(id -u)
PHOTON_GID=$(id -g)
ENV
./update-data.sh
```

Photon has no login, and what it is asked is personal. Set `PHOTON_BIND` to the machine's private network
address (Tailscale, for example) so other appliances can reach it. Never publish it to the internet.

On each appliance:

```bash
GEOCODING_PROVIDER=photon
GEOCODING_PHOTON_BASE_URL=http://<PHOTON_BIND>:2322
```

Restart the API. To go back, set `GEOCODING_PROVIDER=portal`. Answers already stored are kept either way,
and the Settings → Privacy → Place lookups switch still applies.

## Update the map

New databases come out weekly. `./update-data.sh` fetches the newest, checks it, and switches over with a
short restart. If the new one does not start, it puts the old one back.

## How answers differ from Google's

- House numbers and business names are patchier. A missing house number gives the street.
- Photon always offers its nearest guess, so Memory rejects matches that do not fit the query
  (`backend/apps/api/src/domains/geocode/util/photonMatching.ts`). Some real addresses come back as not
  found instead of wrong.
- A GPS point more than 150 m from the nearest address gets its town, not a street.

## Credit

Map data is © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under the ODbL. The
databases are published by [GraphHopper](https://download1.graphhopper.com/public). Photon is Apache 2.0.
