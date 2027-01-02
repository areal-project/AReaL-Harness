//! 保留公共、系统及显式配置的信任根。仅信任系统证书的连接单独配置。
use anyhow::{Result, ensure};
use reqwest::header::{AUTHORIZATION, HeaderName, HeaderValue};
use rustls::{
    ClientConfig, RootCertStore,
    pki_types::{CertificateDer, pem::PemObject},
};
use std::sync::Arc;

fn trust_roots(
    native: Vec<CertificateDer<'static>>,
    extra_ca_pem: &[String],
) -> Result<RootCertStore> {
    let mut roots = RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let (valid, invalid) = roots.add_parsable_certificates(native);
    ensure!(
        valid > 0 || invalid == 0,
        "zero valid certificates found in native root store"
    );
    for pem in extra_ca_pem {
        for certificate in CertificateDer::pem_slice_iter(pem.as_bytes()) {
            roots.add(certificate?)?;
        }
    }
    Ok(roots)
}

pub fn tls_config(extra_ca_pem: &[String]) -> Result<ClientConfig> {
    let roots = trust_roots(rustls_native_certs::load_native_certs().certs, extra_ca_pem)?;
    let mut tls =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()?
            .with_root_certificates(roots)
            .with_no_client_auth();
    // 预配置后 reqwest 不再填充 ALPN。沿用原客户端只协商 HTTP/1.1 的行为。
    tls.alpn_protocols = vec![b"http/1.1".to_vec()];
    Ok(tls)
}

pub fn builder() -> Result<reqwest::ClientBuilder> {
    Ok(reqwest::Client::builder().tls_backend_preconfigured(tls_config(&[])?))
}

/// Validate credentials before callers count a wire attempt.
pub fn provider_auth(
    request: reqwest::RequestBuilder,
    key: Option<&str>,
    raw_api_key: bool,
) -> Result<reqwest::RequestBuilder> {
    let Some(key) = key else { return Ok(request) };
    let (name, value) = if raw_api_key {
        (
            HeaderName::from_static("api-key"),
            HeaderValue::from_str(key),
        )
    } else {
        (
            AUTHORIZATION,
            HeaderValue::from_str(&format!("Bearer {key}")),
        )
    };
    let mut value = value.map_err(|_| anyhow::anyhow!("invalid model credential"))?;
    value.set_sensitive(true);
    Ok(request.header(name, value))
}

#[cfg(test)]
mod tests {
    use super::*;

    const CA: &str = include_str!("../../../tests/fixtures/proxy/cert.pem");

    #[test]
    fn provider_auth_rejects_invalid_credentials_before_dispatch() {
        let client = builder().unwrap().build().unwrap();
        for raw_api_key in [false, true] {
            let request = client.get("https://example.com");
            let error =
                provider_auth(request, Some("invalid\ncredential"), raw_api_key).unwrap_err();
            assert_eq!(error.to_string(), "invalid model credential");
        }
    }

    #[test]
    fn additional_roots_preserve_public_and_system_trust() {
        let public = webpki_roots::TLS_SERVER_ROOTS;
        let native = CertificateDer::from_pem_slice(CA.as_bytes()).unwrap();
        let roots = trust_roots(vec![native], &[CA.to_owned()]).unwrap();
        assert!(roots.roots.starts_with(public));
        assert_eq!(roots.len(), public.len() + 2);
        assert_eq!(roots.roots[public.len()], roots.roots[public.len() + 1]);
    }

    #[test]
    fn invalid_anchors_do_not_silently_fall_back_to_public_trust() {
        assert!(trust_roots(vec![vec![0].into()], &[]).is_err());
        let invalid = "-----BEGIN CERTIFICATE-----\nAA==\n-----END CERTIFICATE-----";
        assert!(trust_roots(vec![], &[invalid.to_owned()]).is_err());
    }
}
