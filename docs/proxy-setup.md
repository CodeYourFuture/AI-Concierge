# Proxy setup

Keep `TRUSTED_PROXY_HOPS=0` until the proxy chain is verified. Each proxy appends its peer to the right of `X-Forwarded-For`; client-supplied values may appear on the left. The app reads this header only when the socket peer matches an explicitly configured `TRUSTED_PROXIES` address.

- Set hops to the number of proxies (usually 1 for Traefik, 2 for Cloudflare + Traefik). Hops above 0 require `TRUSTED_PROXIES`.
- List the actual proxy source IPs or narrow CIDR ranges. Broad ranges trust every host in them. With Cloudflare, include the Traefik source and [Cloudflare's published ranges](https://www.cloudflare.com/ips/).
- Restrict origin access to the proxy at the network layer too. If unsure, keep hops at 0: clients may share a key, but cannot choose one themselves.
- Missing or invalid forwarding headers fall back to the socket address and log `proxy_header_invalid` (at most once a minute, no values). Other forwarding headers are ignored.

## Verify the chain

Run on staging and production; the chain may differ. Diagnostics show address types and header counts, not addresses.

1. Confirm the chain and Traefik `forwardedHeaders.trustedIPs` with the hosting admin. Get the subnet of Traefik's Docker network (`docker network inspect <network>`): Traefik's own IP can change on restart.
2. Temporarily set `PROXY_DIAGNOSTICS=true` and `TRUSTED_PROXIES` to that subnet, with hops at 0. Send requests over IPv4 and IPv6, including one with a fake `X-Forwarded-For: 198.51.100.7`.
3. Expect `socketKind` private, `socketTrusted: true`, and `xffEntries` equal to the number of proxies. If the fake header adds one entry, Traefik appends client values (reading from the right handles this); if not, it strips them. A rightmost `private-ipv4` over IPv6 is the Docker issue in [Coolify's IPv6 guidance](https://coolify.io/docs/troubleshoot/applications/wrong-client-ip). `hasCfConnectingIp: true` means Cloudflare is in front.
4. Configure the verified ranges and hop count, disable diagnostics, then repeat the test.

Record the verified chain and settings for staging and production here.
