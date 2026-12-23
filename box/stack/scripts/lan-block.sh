#!/bin/sh
# Keeps the box's containers off the LAN, private addresses and the Docker host itself.
# The host runs it on every start through lan-block.mjs, as root in the Docker host's network namespace, with the
# bridges to cover:
#   docker run --rm -i --privileged --pid=host --network none alpine nsenter -t 1 -m -u -n -i sh -s -- br-… < lan-block.sh
# `--remove` before the bridges takes their rules out again (tests). The rules live in the Docker host's firewall
# only, so no container can remove them; they do not survive a restart of the Docker host, which is why the host
# applies them each time it starts. Prints "lan-block ok" only if every rule is in place; anything else means the
# host must not start.
#
# LM Studio hook (OFF): `--allow-lm-studio` first lets the bridges reach TCP port 1234 on the Docker host itself
# (LM Studio's OpenAI-compatible server), and nothing else. No caller passes it yet (lan-block.mjs: lmStudioOnDockerHost
# defaults to false); without it every run also removes such a rule left by an earlier run. Before turning it on,
# verify on the target platform which path the traffic takes: this opens the INPUT path (the bridge gateway); under
# Docker Desktop host.docker.internal may arrive through FORWARD instead, which stays blocked by the chain below.
set -eu
CHAIN=MOSE-BOX-LAN
LM_STUDIO_PORT=1234
allow_lm_studio=no
if [ "${1:-}" = --allow-lm-studio ]; then
  allow_lm_studio=yes
  shift
fi
lm_studio_rule() { iptables "$1" INPUT -i "$2" -p tcp --dport "$LM_STUDIO_PORT" -j ACCEPT; }
if [ "${1:-}" = --remove ]; then
  # Tests: take the rules for these bridges out again.
  shift
  for bridge in "$@"; do
    while iptables -D DOCKER-USER -i "$bridge" ! -o "$bridge" -j "$CHAIN" 2>/dev/null; do :; done
    while iptables -D INPUT -i "$bridge" -j DROP 2>/dev/null; do :; done
    while lm_studio_rule -D "$bridge" 2>/dev/null; do :; done
  done
  echo "lan-block removed"
  exit 0
fi
[ "$#" -gt 0 ] || { echo 'lan-block: no bridges given' >&2; exit 2; }

# Rules are only ever added, never flushed and refilled: a running box is never without them, not even briefly.
iptables -N "$CHAIN" 2>/dev/null || true
rule() { iptables -C "$CHAIN" "$@" 2>/dev/null || iptables -A "$CHAIN" "$@"; }
rule -m conntrack --ctstate ESTABLISHED,RELATED -j RETURN
# Docker's embedded DNS forwards from inside the box's network, often to a private resolver.
rule -p udp --dport 53 -j RETURN
rule -p tcp --dport 53 -j RETURN
# 0.0.0.0/8 is never an internet address; OrbStack puts the Docker host there (host.docker.internal is 0.250.250.254)
# and routes it out like the internet, past the INPUT rule below.
NETS="0.0.0.0/8 10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 169.254.0.0/16 100.64.0.0/10"
for net in $NETS; do
  rule -d "$net" -j DROP
done
iptables -N DOCKER-USER 2>/dev/null || true
for bridge in "$@"; do
  case "$bridge" in
    *[!A-Za-z0-9_.-]*|'') echo "lan-block: bad bridge name" >&2; exit 2 ;;
  esac
  # Traffic between two containers on the same bridge (agent-core and the browser on browser-net) stays allowed.
  iptables -C DOCKER-USER -i "$bridge" ! -o "$bridge" -j "$CHAIN" 2>/dev/null || iptables -I DOCKER-USER -i "$bridge" ! -o "$bridge" -j "$CHAIN"
  # Packets to the Docker host itself (the bridge gateway, host.docker.internal) skip FORWARD; drop them all.
  iptables -C INPUT -i "$bridge" -j DROP 2>/dev/null || iptables -I INPUT -i "$bridge" -j DROP
  # The LM Studio hook, above that DROP when on; gone when off.
  while lm_studio_rule -D "$bridge" 2>/dev/null; do :; done
  if [ "$allow_lm_studio" = yes ]; then lm_studio_rule -I "$bridge"; fi
done
for bridge in "$@"; do
  iptables -C DOCKER-USER -i "$bridge" ! -o "$bridge" -j "$CHAIN"
  iptables -C INPUT -i "$bridge" -j DROP
  if [ "$allow_lm_studio" = yes ]; then lm_studio_rule -C "$bridge"; fi
  if [ "$allow_lm_studio" = no ] && lm_studio_rule -C "$bridge" 2>/dev/null; then exit 1; fi
done
for net in $NETS; do
  iptables -C "$CHAIN" -d "$net" -j DROP
done
echo "lan-block ok"
