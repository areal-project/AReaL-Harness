#!/usr/bin/env bash
# 从缓存的 .deb 快速安装 bubblewrap，缓存缺失或 dpkg 失败时自动回退到带重试的 apt-get，并加载 AppArmor userns 配置。
set -euo pipefail

cache_dir="${1:-${RUNNER_TEMP:-/tmp}/bwrap-debs}"
mkdir -p "$cache_dir"

install_from_cache() {
  shopt -s nullglob
  local debs=("$cache_dir"/*.deb)
  shopt -u nullglob
  if [ "${#debs[@]}" -eq 0 ]; then
    return 1
  fi
  if sudo dpkg -i "${debs[@]}" && /usr/bin/bwrap --version >/dev/null 2>&1; then
    return 0
  fi
  echo "Cached bubblewrap .deb installation failed; clearing cache and falling back to apt-get." >&2
  sudo rm -f "$cache_dir"/*.deb
  return 1
}

install_from_apt() {
  local apt_opts=(
    -o Acquire::Retries=3
    -o Acquire::http::Timeout=30
    -o Acquire::https::Timeout=30
    -o Dpkg::Lock::Timeout=60
  )
  mkdir -p "$cache_dir/partial"
  for attempt in 1 2 3; do
    if timeout 180 sudo apt-get "${apt_opts[@]}" update \
      && timeout 180 sudo apt-get "${apt_opts[@]}" install -y --no-install-recommends \
        --download-only -o "dir::cache::archives=$cache_dir" bubblewrap; then
      shopt -s nullglob
      local downloaded=("$cache_dir"/*.deb)
      shopt -u nullglob
      if [ "${#downloaded[@]}" -gt 0 ] \
        && sudo dpkg -i "${downloaded[@]}" \
        && /usr/bin/bwrap --version >/dev/null 2>&1; then
        sudo rm -rf "$cache_dir/partial" "$cache_dir/lock"
        sudo chmod -R a+rX "$cache_dir"
        return 0
      fi
      if timeout 180 sudo apt-get "${apt_opts[@]}" install -y --no-install-recommends -f bubblewrap \
        && /usr/bin/bwrap --version >/dev/null 2>&1; then
        sudo rm -rf "$cache_dir/partial" "$cache_dir/lock"
        sudo chmod -R a+rX "$cache_dir"
        return 0
      fi
    fi
    if [ "$attempt" -eq 3 ]; then
      echo "apt-get failed to install bubblewrap after 3 attempts" >&2
      return 1
    fi
    sleep $((attempt * 5))
  done
}

if ! /usr/bin/bwrap --version >/dev/null 2>&1; then
  if ! install_from_cache; then
    install_from_apt
  fi
fi

/usr/bin/bwrap --version

# Ubuntu 24.04 的 userns 限制需要显式允许 Bubblewrap，不修改全局 sysctl。
sudo apparmor_parser --replace <<'APPARMOR'
abi <abi/4.0>,
profile areal-ci-bwrap /usr/bin/bwrap flags=(unconfined) {
  userns,
}
APPARMOR
