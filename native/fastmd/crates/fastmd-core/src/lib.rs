#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

extern crate alloc;

pub mod block;
pub mod config;
pub mod inline;
pub mod ir;
pub mod refdef;
pub mod security;
pub mod simd;
pub mod stream;
pub mod tables;
pub mod util;

pub use block::{BlockData, BlockDelta, BlockEngine, BlockNode, MathBlockDelim};
pub use config::{
    Extensions, ImagePolicy, Limits, Options, Preset, ProvisionalMode, SecurityProfile,
    SemanticTagConfig, SemanticTagMode, StreamingPolicy,
};
pub use inline::{Inline, InlineContext, extract_plain_text, parse_inlines};
pub use ir::{
    AlertKind, Alignment, AuxTables, BlockId, BlockKind, BlockRecord, BlockState, CodeLineRecord,
    Document, FenceKind, FenceMeta, LinkMeta, ListKind, Node, NodeFlags, NodeKind, SemanticMeta,
    Span, TableMeta,
};
pub use refdef::{FootnoteDefs, RefDef, RefIndex};
pub use security::{ImageDecision, escape_html_text, evaluate_image_url, is_safe_url};
pub use stream::{StreamSession, parse_document};
