use nsh_base::text_view::{Document, Parser};
use nsh_core::prelude::*;
use nsh_engine::{Bundle, EngineConfig};
use nsh_testing::Headless;
use std::sync::atomic::{AtomicUsize, Ordering};

static ROUND_TRIPS: AtomicUsize = AtomicUsize::new(0);

#[native_module("markdown-probe")]
fn native(registry: &mut Registry) {
    registry.class::<Stream>();
}

#[class]
pub struct Stream;

#[class]
impl Stream {
    pub fn new() -> Self {
        Self
    }

    pub fn verify(&self, source: String, document: Document) {
        assert_eq!(document, Parser::new().markdown(&source));
        ROUND_TRIPS.fetch_add(1, Ordering::Relaxed);
    }
}

#[test]
fn streamed_document_crosses_native_module() {
    let mut config = EngineConfig::new(Bundle::source(
        r#"
        import { Stream } from "markdown-probe";
        import { MarkdownDocument } from "areal-nsh-native";
        const stream = new MarkdownDocument();
        const verifier = new Stream();
        let prefix = "";
        for (const suffix of ["中文🙂", "\n\n```ts\n", "let a = 3", "\n```", "\n\n中文"]) {
            prefix += suffix;
            verifier.verify(prefix, stream.append(suffix));
        }
        for (const text of ["中文", "中文\n\n**bold", "中文\n\n**bold**", "edited"]) {
            const doc = stream.update(text);
            verifier.verify(text, doc);
        }
    "#
        .to_owned(),
    ));
    config.ui_sets = vec![
        __nsh_native_module(),
        areal_nsh_native::__nsh_native_module(),
    ];
    Headless::start(config).unwrap();
    assert_eq!(ROUND_TRIPS.load(Ordering::Relaxed), 9);
}
