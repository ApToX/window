# Local-only (local-ci): not used by GitHub Actions.
# 1. The upstream runner image has the Docker CLI with buildx only; ubuntu-latest also ships compose.
# 2. local-ci mounts the host Docker socket into a bridge-networked runner container, so ports that
#    `docker compose up` publishes land on the Docker host, not on the runner's localhost as on a
#    GitHub VM. socat forwards the ports this repo's compose file publishes to the host gateway.
FROM ghcr.io/actions/actions-runner:latest
RUN sudo install -m 0755 -d /etc/apt/keyrings \
 && sudo curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
 && echo "deb [signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo $VERSION_CODENAME) stable" | sudo tee /etc/apt/sources.list.d/docker.list \
 && sudo apt-get update \
 && sudo apt-get install -y --no-install-recommends docker-compose-plugin socat \
 && sudo rm -rf /var/lib/apt/lists/*
RUN printf '%s\n' '#!/bin/bash' \
  'for p in 5432 5672 15672 3000 4000 8080; do' \
  '  socat TCP4-LISTEN:$p,bind=127.0.0.1,fork,reuseaddr TCP:host.docker.internal:$p >/dev/null 2>&1 &' \
  '  socat TCP6-LISTEN:$p,bind=[::1],ipv6only=1,fork,reuseaddr TCP:host.docker.internal:$p >/dev/null 2>&1 &' \
  'done' \
  'exec "$@"' | sudo tee /usr/local/bin/local-ci-entrypoint >/dev/null \
 && sudo chmod 755 /usr/local/bin/local-ci-entrypoint
ENTRYPOINT ["/usr/local/bin/local-ci-entrypoint"]
CMD ["/bin/bash"]
