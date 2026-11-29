# Groups in the web UI

The web UI (`lf ui`) shows a group as one site: its servers, their drift, an edge, and buttons that run on every server.
Each button runs an `lf` command. See [Several servers](multi-server.md) for the commands behind it.

```sh
# start the web UI in the project folder, so it finds the group
cd my-site && lf ui
```

The web UI finds groups in the `.landfall.json` of the folder it started in and of the projects you deployed from.

- The sidebar lists each group under **Groups**, with a dot for its health: green ok, yellow drift, red down.
- A site row that belongs to a group shows a **group** badge. It opens the group.
- The group view shows each server's release, state and replicas, the drift, the domains and how they get certificates.
- The **Deploy** dialog picks one server or several. The first one picked is the primary. Several run `lf deploy -s <servers>`.
  A group project starts with its servers picked. One of them alone runs `lf deploy --partial`.
  Before the start, the dialog says what the deploy would refuse: a server without a DNS challenge or load balancer
  (with a link to its Traefik certificates), volumes without `x-landfall: { local: true }`, and autodeploy.
- A group project's **Pipeline** shows the group as an environment's target, with a **group** badge that opens the group.
  **Deploy** and **Promote** run on every server of the group. **Auto-deploy** is off for a group: deploy from CI instead (`lf ci init`).
- **Deploy** in the group view runs `lf deploy -s <servers>` in the project's folder. Each server's row links to its history.
  While it runs, the output shows each server's phase: waiting, switching, switched, failed or put back.
- A server's Traefik settings have a **Certificates** card: DNS challenge or load balancer.
  **Check each server** runs `lf check -s <servers> <site>`.
- **Restart** in the group view runs `lf restart -s <servers> <site>`.
- **More** in the group view has **Logs**: `lf logs -s <servers> <site> -f`, each line after its server.
  It also has **Roll back**, **Stop** and **Start**. Each runs on every server, with `-s <servers>`.
- On a server's own page, a change to a group site asks where it goes: every server of the group, or only this one.
  This holds for Edit, Roll back, Stop, Start, Restart, Scale, Traffic split and Delete.
  Every server is the default. Stop and Delete start on only this one, since they take the site away.
  Only this one leaves the servers different, and the group shows the drift.
- **Sync** shows when the group drifts. It runs `lf sync -s <servers> <site>`.
- A server that left the group but still runs the site shows with an **outside group** badge. Sync does not change it.
- With an edge in .landfall.json, the group view shows an **Edge** card: each server's address, weight, requests per minute, 4xx, 5xx, state and health.
  **On**, **Off** and **Weight** run `lf edge <site> <server>=on|off|<weight> --edge <edge>`.
- The group view has a **Group runs** card: the runs that went to several of its servers, with each server's entry.
  **Undo** runs `lf undo <run id> -s <servers>`.
- The group view has a **Load** card: each server's CPU and memory, and the site's containers there, with their sum.
- The group view has a **Traffic** card: the site's requests, errors, median, p95 and bytes on each server, and for all of them.
  With an edge, a first row shows what visitors sent, from the edge's access log.
- With `lf autoscale` rules, the group view has an **Autoscale** card: each service's range, its count on each server and the total.
- A server's Traffic tab for a group site links to the **whole group**. Its Stats tab links each group site's containers to the group.
- A server's Settings have a **Private networks** card: its address in each network and when each peer last talked.
  **Add** runs `lf network add <network> <server> [<other>]`; **Take out** runs `lf network rm <network> <server>`.
- A server's private address is in its Settings, next to **private address**. Change runs `lf server config <server> --private-ip <ip>`.
- On the map, a dotted line links the site's copies on the servers of the group. Selecting one lights the others.
- On the map, the edge's Traefik links to each copy it sends requests to. A server turned off there has a grey line.
- On the map, a dashed line links the copies on the other servers to a service that runs on the primary only.
