use nsh_base::text_view::{Document, MarkdownStream, Parser};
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
pub struct Stream {
    parser: MarkdownStream,
}

#[class]
impl Stream {
    pub fn new() -> Self {
        Self {
            parser: MarkdownStream::new(Parser::new()),
        }
    }

    pub fn update(&mut self, source: String) -> Document {
        self.parser.update(source)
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
        const stream = new Stream();
        for (const text of ["中文", "中文\n\n**bold", "中文\n\n**bold**", "edited"]) {
            const doc = stream.update(text);
            stream.verify(text, doc);
        }
    "#
        .to_owned(),
    ));
    config.ui_sets = vec![__nsh_native_module()];
    Headless::start(config).unwrap();
    assert_eq!(ROUND_TRIPS.load(Ordering::Relaxed), 4);
}
