use super::*;
use tokio_util::sync::CancellationToken;
use tree::run;

pub(in crate::server) enum Media {
    Offline(PathBuf),
    // 网络设置由 Host 从已验证的配置读取，绝不透传请求中的代理或证书。
    Mirror(url::Url, crate::network::NetworkInput),
}
pub(in crate::server) struct Install {
    pub descriptor: Vec<u8>,
    pub media: Media,
    pub cancel: CancellationToken,
}

fn require_https(url: &url::Url) -> Result<()> {
    ensure!(
        url.scheme() == "https"
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "blocked"
    );
    Ok(())
}

fn mirror_urls(base: &str) -> Result<(url::Url, url::Url)> {
    let mut descriptor = url::Url::parse(base)?;
    require_https(&descriptor)?;
    descriptor
        .path_segments_mut()
        .map_err(|_| anyhow::anyhow!("blocked"))?
        .pop_if_empty()
        .push(DESCRIPTOR);
    let archive = descriptor.join("AReaL-Browser-Runtime-macos-arm64.dmg")?;
    Ok((descriptor, archive))
}

pub(super) fn download_urls(
    requested_mirror: Option<&str>,
    mirror: Option<&str>,
    descriptor: Option<&str>,
    archive: Option<&str>,
) -> Result<(url::Url, url::Url)> {
    // 显式镜像仍按目录解析。独立文件地址只允许由构建提供，不能与镜像拼接。
    if let Some(base) = requested_mirror {
        return mirror_urls(base);
    }
    match (mirror, descriptor, archive) {
        (Some(base), None, None) => mirror_urls(base),
        (None, Some(descriptor), Some(archive)) => {
            let descriptor = url::Url::parse(descriptor)?;
            let archive = url::Url::parse(archive)?;
            require_https(&descriptor)?;
            require_https(&archive)?;
            Ok((descriptor, archive))
        }
        _ => anyhow::bail!("blocked"),
    }
}

pub(in crate::server::browser_service) fn configured_urls(
    requested_mirror: Option<&str>,
) -> Result<(url::Url, url::Url)> {
    download_urls(
        requested_mirror,
        option_env!("AREAL_BROWSER_RUNTIME_MIRROR"),
        option_env!("AREAL_BROWSER_RUNTIME_DESCRIPTOR_URL"),
        option_env!("AREAL_BROWSER_RUNTIME_ARCHIVE_URL"),
    )
}

pub(super) async fn desktop_network(
    host: &crate::server::Host,
) -> Result<crate::network::NetworkInput> {
    let source = host.gateway.workbench.active_source();
    let library =
        crate::server::library_store::read_source(host, source.as_deref().unwrap_or("host"))?;
    let environment = std::env::vars_os()
        .filter_map(|(k, v)| Some((k.into_string().ok()?, v.into_string().ok()?)))
        .collect();
    crate::network::desktop(&library["settings"], &environment).await
}

impl Install {
    pub(in crate::server) async fn from_input(
        host: &crate::server::Host,
        params: Value,
        cancel: CancellationToken,
    ) -> Result<Self> {
        let (descriptor, media) = if let Some(file) = params["archive"].as_str() {
            let path = PathBuf::from(params["descriptor"].as_str().context("blocked")?);
            let raw =
                tokio::task::spawn_blocking(move || tree::read(&path, MAX_DESCRIPTOR)).await??;
            (raw, Media::Offline(file.into()))
        } else {
            let (url, archive) = configured_urls(params["mirror"].as_str())?;
            let network = desktop_network(host)
                .await
                .inspect_err(|_| eprintln!("browser.runtime stage=network-settings"))?;
            let mut raw = Vec::new();
            let mut append = |chunk: &[u8]| {
                ensure!(raw.len() + chunk.len() <= MAX_DESCRIPTOR, "blocked");
                raw.extend_from_slice(chunk);
                Ok(())
            };
            tokio::select! {
                _=cancel.cancelled()=>anyhow::bail!("cancelled"),
                result=download("descriptor",&url,&network,&mut append,MAX_DESCRIPTOR as u64)=>result?,
            }
            (raw, Media::Mirror(archive, network))
        };
        Ok(Self {
            descriptor,
            media,
            cancel,
        })
    }

    pub(super) fn check(&self) -> Result<()> {
        ensure!(!self.cancel.is_cancelled(), "cancelled");
        Ok(())
    }
    pub(super) fn transfer(&self, path: &Path, d: &Descriptor, status: &Status) -> Result<()> {
        let max = d.archive.max_bytes;
        let mut out = File::options()
            .write(true)
            .create_new(true)
            .mode(0o600)
            .open(path)?;
        let mut written = 0;
        let mut append = |buf: &[u8]| -> Result<()> {
            self.check()?;
            written += buf.len() as u64;
            ensure!(written <= max, "blocked");
            out.write_all(buf)?;
            status.send_modify(|s| s.received = written);
            Ok(())
        };
        match &self.media {
            Media::Offline(source) => {
                let mut f = tree::regular(source, max)?;
                let mut buffer = vec![0; 128 * 1024];
                loop {
                    let n = f.read(&mut buffer)?;
                    if n == 0 {
                        break;
                    }
                    append(&buffer[..n])?;
                }
                // 本机介质的来源与隔离属性跟随私有副本。
                #[cfg(target_os = "macos")]
                {
                    use std::os::fd::AsRawFd;
                    // COPYFILE_XATTR 只复制扩展属性，保留暂存文件的私有权限。
                    ensure!(
                        unsafe {
                            libc::fcopyfile(
                                f.as_raw_fd(),
                                out.as_raw_fd(),
                                std::ptr::null_mut(),
                                libc::COPYFILE_XATTR,
                            )
                        } == 0,
                        "blocked"
                    );
                }
            }
            Media::Mirror(url, network) => {
                tokio::runtime::Handle::current().block_on(async {
                    tokio::select! {
                        _=self.cancel.cancelled()=>anyhow::bail!("cancelled"),
                        r=download("archive",url,network,&mut append,max)=>r,
                    }
                })?;
            }
        }
        self.check()?;
        out.sync_all()?;
        ensure!(
            written > 0 && tree::hash(tree::regular(path, max)?, max)? == d.archive.sha256,
            "blocked"
        );
        Ok(())
    }
}
fn redirected(current: &url::Url, location: &str, hops: usize) -> Result<url::Url> {
    ensure!(hops < 5, "blocked");
    let next = current
        .join(location)
        .map_err(|_| anyhow::anyhow!("blocked"))?;
    ensure!(
        next.scheme() == "https"
            && next.username().is_empty()
            && next.password().is_none()
            && next.fragment().is_none(),
        "blocked"
    );
    Ok(next)
}

// 只在已签名的浏览器介质下载路径处理跳转。绝不记录响应头、URL、错误原文或签名参数。
async fn download(
    stage: &'static str,
    url: &url::Url,
    network: &crate::network::NetworkInput,
    append: &mut impl FnMut(&[u8]) -> Result<()>,
    max: u64,
) -> Result<()> {
    require_https(url)?;
    ensure!(!network.proxy_unavailable, "blocked");
    let client = crate::network::client(network).map_err(|_| anyhow::anyhow!("blocked"))?;
    let mut hops = 0;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(600);
    for attempt in 0..3 {
        let mut next = url.clone();
        let response = loop {
            let remaining = deadline.saturating_duration_since(tokio::time::Instant::now());
            ensure!(!remaining.is_zero(), "failed");
            let Ok(r) = client.get(next.clone()).timeout(remaining).send().await else {
                eprintln!("browser.runtime stage={stage} transport=failed attempt={attempt}");
                break None;
            };
            let status = r.status();
            if status == reqwest::StatusCode::OK {
                break Some(r);
            }
            if matches!(status.as_u16(), 301 | 302 | 303 | 307 | 308) {
                let mut values = r.headers().get_all(reqwest::header::LOCATION).iter();
                next = values
                    .next()
                    .and_then(|h| h.to_str().ok())
                    .filter(|_| values.next().is_none())
                    .and_then(|location| redirected(&next, location, hops).ok())
                    .context("blocked")
                    .inspect_err(|_| {
                        eprintln!(
                            "browser.runtime stage={stage}-redirect status={} hops={hops}",
                            status.as_u16()
                        )
                    })?;
                hops += 1;
                continue;
            }
            eprintln!(
                "browser.runtime stage={stage} status={} attempt={attempt}",
                status.as_u16()
            );
            ensure!(status.is_server_error(), "blocked");
            break None;
        };
        let Some(mut response) = response else {
            if attempt < 2 {
                tokio::time::sleep(Duration::from_millis(250 << attempt)).await;
            }
            continue;
        };
        ensure!(
            response.content_length().is_none_or(|n| n <= max),
            "blocked"
        );
        while let Some(chunk) = response.chunk().await.map_err(|_| {
            eprintln!("browser.runtime stage={stage}-body status=200");
            anyhow::anyhow!("failed")
        })? {
            append(&chunk)?;
        }
        return Ok(());
    }
    anyhow::bail!("failed")
}

struct Mount(PathBuf);
impl Mount {
    fn detach(&self) -> Result<()> {
        run(Command::new("/usr/bin/hdiutil")
            .args(["detach", "-quiet"])
            .arg(&self.0))
    }
}
impl Drop for Mount {
    fn drop(&mut self) {
        if !self.0.as_os_str().is_empty() && self.detach().is_err() {
            let _ = run(Command::new("/usr/bin/hdiutil")
                .args(["detach", "-quiet", "-force"])
                .arg(&self.0));
        }
    }
}

pub(super) fn extract(archive: &Path, dir: &Path, d: &Descriptor, fixture: bool) -> Result<()> {
    if d.archive.format == "zip" {
        // 系统 bsdtar 默认拒绝穿越父目录和通过先前解出的链接写文件。保留 macOS 元数据。
        let listing = Command::new("/usr/bin/unzip")
            .env_clear()
            .arg("-Z1")
            .arg(archive)
            .output()?;
        ensure!(listing.status.success(), "blocked");
        for line in std::str::from_utf8(&listing.stdout)?.lines() {
            let path = line.trim_end_matches('/');
            ensure!(
                descriptor::relative(path) && Path::new(path).starts_with(APP),
                "blocked"
            );
        }
        if cfg!(target_os = "macos") {
            run(Command::new("/usr/bin/tar")
                .arg("-xpf")
                .arg(archive)
                .arg("-C")
                .arg(dir))?;
        } else {
            ensure!(fixture, "incompatible");
            run(Command::new("/usr/bin/unzip")
                .arg("-q")
                .arg(archive)
                .arg("-d")
                .arg(dir))?;
        }
        ensure!(fs::read_dir(dir)?.count() == 1, "blocked");
        return Ok(());
    }
    if !fixture {
        run(Command::new("/usr/bin/codesign")
            .args(["--verify", "--strict"])
            .arg(archive))?;
        run(Command::new("/usr/sbin/spctl")
            .args([
                "--assess",
                "--type",
                "open",
                "--context",
                "context:primary-signature",
            ])
            .arg(archive))?;
    }
    let mount = dir.parent().context("blocked")?.join("mount");
    fs::DirBuilder::new().mode(0o700).create(&mount)?;
    let mut guard = Mount(mount);
    run(Command::new("/usr/bin/hdiutil")
        .args([
            "attach",
            "-readonly",
            "-nobrowse",
            "-noautoopen",
            "-quiet",
            "-mountpoint",
        ])
        .arg(&guard.0)
        .arg(archive))?;
    for entry in fs::read_dir(&guard.0)? {
        let name = entry?.file_name();
        ensure!(
            matches!(
                name.to_str(),
                Some(
                    APP | ".fseventsd"
                        | ".Trashes"
                        | ".DS_Store"
                        | ".Spotlight-V100"
                        | ".HFS+ Private Directory Data\r"
                )
            ),
            "blocked"
        );
    }
    let app = guard.0.join(APP);
    tree::verify(&app, d, fixture, true)?;
    run(Command::new("/usr/bin/ditto").arg(app).arg(dir.join(APP)))?;
    guard.detach()?;
    guard.0.clear();
    Ok(())
}

#[test]
fn redirects_allow_signed_https_only_with_a_shared_five_hop_budget() {
    let base = "https://example.org/asset".parse().unwrap();
    for location in [
        "http://other.invalid",
        "https://a@other.invalid",
        "//u:p@other.invalid",
        "file:///tmp/a",
        "/a#fragment",
    ] {
        assert!(redirected(&base, location, 0).is_err());
    }
    let location = "https://release-assets.githubusercontent.com/example?sig=fixture";
    assert!(redirected(&base, location, 4).unwrap().query().is_some());
    assert!(redirected(&base, location, 5).is_err());
}
