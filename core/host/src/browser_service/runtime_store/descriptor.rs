//! 与 Wave 1 导出器一致，签名字节不含 signature，发布固定值覆盖完整的规范描述符。
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::signature;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

const SPKI: &[u8] = b"\x30\x2a\x30\x05\x06\x03\x2b\x65\x70\x03\x21\x00";
pub(super) const PINS: [(&str, &str, &str); 5] = [
    (
        "runtime",
        "areal-browser-worker",
        "org.areal.harness.browser.worker",
    ),
    ("node", "node", "org.areal.harness.browser.node"),
    (
        "chromium",
        "Browser.app/Contents/MacOS/Google Chrome for Testing",
        "com.google.chrome.for.testing",
    ),
    ("worker", "dist/modeBWorker.cjs", ""),
    ("provider", "dist/modeBProvider.cjs", ""),
];

#[derive(Clone)]
pub(in super::super) struct Trust {
    pub(super) key: Vec<u8>,
    pub(super) pin: String,
    pub(super) revoked: Vec<String>,
    #[cfg(test)]
    pub(super) fixture: bool,
}
impl Trust {
    pub(in super::super) fn compiled() -> Result<Option<Self>> {
        let Some(value) = option_env!("AREAL_BROWSER_RUNTIME_PIN") else {
            return Ok(None);
        };
        let (key, pin) = value.split_once(':').context("blocked")?;
        let key = STANDARD.decode(key)?;
        ensure!(
            key.starts_with(SPKI) && key.len() == 44 && hex(pin),
            "blocked"
        );
        Ok(Some(Self {
            key,
            pin: pin.to_owned(),
            revoked: option_env!("AREAL_BROWSER_RUNTIME_REVOKED")
                .unwrap_or("")
                .split(',')
                .map(str::to_owned)
                .collect(),
            #[cfg(test)]
            fixture: false,
        }))
    }

    pub(super) fn testing(&self) -> bool {
        #[cfg(test)]
        {
            self.fixture
        }
        #[cfg(not(test))]
        {
            false
        }
    }

    pub(super) fn verify(&self, raw: &[u8], current: bool) -> Result<Descriptor> {
        ensure!(raw.len() <= MAX_DESCRIPTOR, "blocked");
        let mut value: Value = serde_json::from_slice(raw)?;
        value.sort_all_objects();
        ensure!(serde_json::to_vec(&value)? == raw, "blocked");
        let sig: Signature = serde_json::from_value(
            value
                .as_object_mut()
                .and_then(|m| m.remove("signature"))
                .context("blocked")?,
        )?;
        let payload = serde_json::to_vec(&value)?;
        ensure!(
            sig.algorithm == "ed25519"
                && sig.key_id == digest(&self.key)
                && sig.payload_sha256 == digest(&payload),
            "blocked"
        );
        let signature = STANDARD.decode(sig.signature_base64)?;
        signature::UnparsedPublicKey::new(
            &signature::ED25519,
            self.key.strip_prefix(SPKI).context("blocked")?,
        )
        .verify(&payload, &signature)
        .map_err(|_| anyhow::anyhow!("blocked"))?;
        ensure!(
            value["inventory"].as_array().is_some_and(|items| items
                .iter()
                .all(|entry| entry.as_object().is_some_and(|obj| obj.len() == 4))),
            "blocked"
        );
        let d: Descriptor = serde_json::from_value(value)?;
        if current {
            ensure!(
                !self.revoked.contains(&digest(raw)) && !self.revoked.contains(&d.archive.sha256),
                "revoked"
            );
            ensure!(digest(raw) == self.pin, "incompatible");
        }
        d.validate(self.testing())?;
        Ok(d)
    }
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Signature {
    algorithm: String,
    key_id: String,
    payload_sha256: String,
    signature_base64: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Descriptor {
    schema_version: u32,
    platform: String,
    arch: String,
    min_os: String,
    runtime_abi: u32,
    security_epoch: u64,
    pub components: Components,
    pub archive: Archive,
    pub pins: BTreeMap<String, Pin>,
    pub inventory: Vec<Entry>,
}
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Components {
    pub browser_version: String,
    node_version: String,
    playwright_version: String,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Archive {
    pub format: String,
    pub sha256: String,
    pub max_bytes: u64,
    pub expanded_max_bytes: u64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pin {
    pub path: String,
    pub sha256: String,
    pub expected_code_requirements: String,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Entry {
    pub path: String,
    pub mode: u32,
    #[serde(rename = "type")]
    pub kind: String,
    pub sha256: Option<String>,
    pub target: Option<String>,
}

pub(super) fn hex(s: &str) -> bool {
    s.len() == 64
        && s.bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}
pub(super) fn version<const N: usize>(s: &str) -> Result<[u32; N]> {
    let mut digits = s.split('.');
    let mut v = [0; N];
    for n in &mut v {
        let part = digits.next().context("incompatible")?;
        ensure!(part.bytes().all(|b| b.is_ascii_digit()), "incompatible");
        *n = part.parse()?;
    }
    ensure!(digits.next().is_none(), "incompatible");
    Ok(v)
}
// 当前发行清单只使用可打印 ASCII 文件名。拒绝其他拼写，避免 HFS+ 分解和大小写折叠产生别名。
pub(super) fn relative(s: &str) -> bool {
    s.len() <= 1024
        && s.bytes().all(|b| (32..127).contains(&b) && b != b'\\')
        && s.split('/').all(|p| !matches!(p, "" | "." | ".."))
}
impl Descriptor {
    fn validate(&self, fixture: bool) -> Result<()> {
        ensure!(
            self.schema_version == 1
                && self.platform == "darwin"
                && self.arch == "arm64"
                && self.security_epoch == 1
                && self.runtime_abi == 1,
            "incompatible"
        );
        let minimum = version::<2>(&self.min_os)?;
        if !fixture {
            ensure!(
                cfg!(all(target_os = "macos", target_arch = "aarch64")),
                "incompatible"
            );
            let os = Command::new("/usr/bin/sw_vers")
                .arg("-productVersion")
                .env_clear()
                .output()?;
            let os = std::str::from_utf8(&os.stdout)?
                .trim()
                .split('.')
                .take(2)
                .collect::<Vec<_>>()
                .join(".");
            ensure!(version::<2>(&os)? >= minimum, "incompatible");
        }
        version::<4>(&self.components.browser_version)?;
        version::<3>(&self.components.node_version)?;
        version::<3>(&self.components.playwright_version)?;
        let a = &self.archive;
        ensure!(
            matches!(a.format.as_str(), "dmg" | "zip")
                && hex(&a.sha256)
                && a.sha256 != "0".repeat(64)
                && (1..=512 * MIB).contains(&a.max_bytes)
                && (1..=BUDGET).contains(&a.expanded_max_bytes),
            "blocked"
        );
        let mut files = BTreeMap::new();
        let mut names = BTreeSet::new();
        let mut directories = BTreeSet::new();
        let mut previous = "";
        for entry in &self.inventory {
            let path = entry.path.as_str();
            ensure!(
                relative(path)
                    && previous < path
                    && entry.mode <= 0o1777
                    && names.insert(path.to_ascii_lowercase()),
                "blocked"
            );
            previous = path;
            for parent in Path::new(path).ancestors().skip(1) {
                if directories.insert(parent) {
                    ensure!(
                        names.insert(parent.to_str().context("blocked")?.to_ascii_lowercase()),
                        "blocked"
                    );
                }
            }
            match (&*entry.kind, &entry.sha256, &entry.target) {
                ("file", Some(hash), None) if hex(hash) && entry.mode & 0o6022 == 0 => {
                    files.insert(path, entry);
                }
                ("symlink", None, Some(target)) if relative(target) => {}
                _ => anyhow::bail!("blocked"),
            }
        }
        for path in [
            "Contents/Info.plist",
            "Contents/MacOS/Runtime",
            "Contents/Resources/areal-browser/package.json",
            "Contents/Resources/areal-browser/manifest.json",
            "Contents/Resources/areal-browser/versions.json",
            "Contents/Resources/areal-browser/playwright-core/package.json",
            "Contents/Resources/areal-browser/playwright-core/index.js",
        ] {
            ensure!(files.contains_key(path), "blocked");
        }
        ensure!(
            files.iter().any(|(path, entry)| path
                .starts_with("Contents/Resources/areal-browser/Browser.app/Contents/Frameworks/")
                && path.contains("/Helpers/")
                && path.contains(".app/Contents/MacOS/")
                && entry.mode & 0o100 != 0),
            "blocked"
        );
        ensure!(self.pins.len() == 5, "blocked");
        let mut team = None;
        for (name, path, id) in PINS {
            let pin = self.pins.get(name).context("blocked")?;
            let file = files
                .get(format!("{BASE}/{path}").as_str())
                .context("blocked")?;
            ensure!(
                pin.path == path
                    && file.mode & 0o100 != 0
                    && file.sha256.as_ref() == Some(&pin.sha256),
                "blocked"
            );
            let req = &pin.expected_code_requirements;
            if fixture {
                ensure!(req == "ad-hoc", "blocked");
            } else if id.is_empty() {
                ensure!(req == "sealed-resource", "blocked");
            } else {
                let signer=req.strip_prefix(&format!("identifier \"{id}\" and anchor apple generic and certificate leaf[subject.OU] = \""))
                    .and_then(|s|s.strip_suffix("\" and certificate leaf[field.1.2.840.113635.100.6.1.13] exists")).context("blocked")?;
                ensure!(
                    signer.len() == 10
                        && signer
                            .bytes()
                            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
                        && *team.get_or_insert(signer) == signer,
                    "blocked"
                );
            }
        }
        Ok(())
    }
}
