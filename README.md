# Kubooth

*Volunteer shifts for community booths.*

A small, self-hosted sign-up page for the volunteers running a community booth.
Anyone can sign up from their phone and see who is covering each time slot.
No dependencies: just Node 22 and a `db.json` file.

First used at the Women in Big Data Paris × Merge Forward booth, Cloud Native AI Summit (Paris, December 1–3, 2026).

## Run locally
```bash
ADMIN_TOKEN=$(openssl rand -base64 24) node server.js   # http://localhost:8080
```

## Deploy

### Option A — a VM with Docker (fastest, about 15 minutes)
1. Point a DNS `A` record (e.g. `booth.example.com`) to the VM's IP address.
2. On the VM:
   ```bash
   printf "DOMAIN=booth.example.com\nADMIN_TOKEN=%s\n" "$(openssl rand -base64 24)" > .env
   docker compose up -d --build
   ```
   Caddy gets the HTTPS certificate automatically (ports 80 and 443 must be open).

### Option B — any Kubernetes cluster
Prerequisites: ingress-nginx and cert-manager, with a ClusterIssuer named `letsencrypt`
(see `clusterissuer.yaml`, and set your own email address in it).

```bash
docker build -t <registry>/kubooth:1.0 . && docker push <registry>/kubooth:1.0
# edit k8s/kubooth.yaml: token, image, domain
kubectl apply -f k8s/kubooth.yaml
```

No registry? `k8s/kubooth-no-image.yaml` runs the code from a ConfigMap instead, with no image to build.
The command to create the ConfigMap is at the top of the file.

## Admin mode (organizer only)
Open `https://booth.example.com/?admin=<ADMIN_TOKEN>` once on your phone.
The browser remembers the token and removes it from the address bar. You can then see
emails and badge status, remove any sign-up, and add communities.

**Never share this link.** Send volunteers only `https://booth.example.com`.

## What volunteers can do
- Sign up with a first name, community, time slots and an optional email for the badge
- See who is covering each slot, and from which community
- Remove their own sign-up (from the same phone)

## Backup
Data is stored in `/data/db.json` (volume). To make a copy, run
`docker compose cp booth:/data/db.json ./backup.json` or
`kubectl -n kubooth cp <pod>:/data/db.json backup.json`.

## Security
- Emails are visible in admin mode only; edit tokens are stored hashed.
- Limits: 30 writes per 10 minutes per IP, 500 sign-ups maximum; all input is validated on the server.
- The page is public by design: anyone with the link can sign up. Shut the service down after the event.

## Author and license
Kubooth was conceived and created by **Ahlem Jaouadi** ([@SheCloudOps](https://github.com/SheCloudOps)).

Copyright 2026 Ahlem Jaouadi. Licensed under the [Apache License 2.0](LICENSE).
Redistributions must retain the copyright notices and the attributions in the [NOTICE](NOTICE) file.
