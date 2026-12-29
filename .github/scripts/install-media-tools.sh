#!/usr/bin/env bash
set -euo pipefail

packages=(ffmpeg poppler-utils)
sudo apt-get update

# A trickling download never trips APT's inactivity timeout. Only bound the
# download phase, so a slow mirror cannot interrupt dpkg during installation.
mirrors=/etc/apt/apt-mirrors.txt
primary='^http://(azure|us-east-2\.ec2)\.archive\.ubuntu\.com/ubuntu/[[:blank:]]+'
if [[ ${RUNNER_ENVIRONMENT:-} == github-hosted && -r "$mirrors" ]] &&
    grep -Eq "${primary}priority:1$" "$mirrors" &&
    grep -Eq '^https://archive\.ubuntu\.com/ubuntu/[[:blank:]]+priority:2$' "$mirrors"; then
  status=0
  sudo timeout 35s apt-get install --download-only -y "${packages[@]}" || status=$?
  if (( status == 124 )); then
    # Keep all the runner's sources and checks. Prefer its backup for the
    # remaining archives and the larger Playwright dependency install.
    echo '::notice::Slow Ubuntu mirror. Preferring the backup mirror for this job.'
    sudo sed -E -i.ci "s#(${primary})priority:1\$#\\1priority:4#" "$mirrors"
  elif (( status != 0 )); then
    exit "$status"
  fi
fi

sudo apt-get install -y "${packages[@]}"
