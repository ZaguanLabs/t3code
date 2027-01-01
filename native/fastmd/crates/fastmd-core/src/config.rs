use alloc::string::String;
use alloc::vec;
use alloc::vec::Vec;

/// Granular Markdown syntax extension bitflags.
#[derive(Copy, Clone, Eq, PartialEq, Hash, Debug, Default)]
pub struct Extensions(u32);

impl Extensions {
    pub const NONE: Self = Self(0);
    pub const TABLES: Self = Self(1 << 0);
    pub const STRIKETHROUGH: Self = Self(1 << 1);
    pub const TASK_LISTS: Self = Self(1 << 2);
    pub const AUTOLINKS: Self = Self(1 << 3);
    pub const DISALLOWED_RAW_HTML: Self = Self(1 << 4);
    pub const MATH_DOLLAR: Self = Self(1 << 5);
    pub const MATH_LATEX_DELIMS: Self = Self(1 << 6);
    pub const GITHUB_ALERTS: Self = Self(1 << 7);
    pub const FOOTNOTES: Self = Self(1 << 8);
    pub const SEMANTIC_BLOCKS: Self = Self(1 << 9);
    pub const FENCE_METADATA: Self = Self(1 << 10);
    pub const CITATIONS: Self = Self(1 << 11);

    pub const GFM: Self = Self(
        Self::TABLES.0
            | Self::STRIKETHROUGH.0
            | Self::TASK_LISTS.0
            | Self::AUTOLINKS.0
            | Self::DISALLOWED_RAW_HTML.0,
    );

    pub const AI: Self = Self(
        Self::GFM.0
            | Self::MATH_DOLLAR.0
            | Self::MATH_LATEX_DELIMS.0
            | Self::GITHUB_ALERTS.0
            | Self::FOOTNOTES.0
            | Self::SEMANTIC_BLOCKS.0
            | Self::FENCE_METADATA.0
            | Self::CITATIONS.0,
    );

    #[inline]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }

    #[inline]
    pub const fn union(self, other: Self) -> Self {
        Self(self.0 | other.0)
    }

    #[inline]
    pub const fn difference(self, other: Self) -> Self {
        Self(self.0 & !other.0)
    }

    #[inline]
    pub fn remove(&mut self, other: Self) {
        self.0 &= !other.0;
    }

    #[inline]
    pub const fn bits(self) -> u32 {
        self.0
    }
}

impl core::ops::BitOr for Extensions {
    type Output = Self;
    #[inline]
    fn bitor(self, rhs: Self) -> Self {
        self.union(rhs)
    }
}

impl core::ops::BitOrAssign for Extensions {
    #[inline]
    fn bitor_assign(&mut self, rhs: Self) {
        self.0 |= rhs.0;
    }
}

/// High-level parser configuration presets.
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum Preset {
    CommonMark,
    Gfm,
    Ai,
}

/// Controls how retroactive CommonMark constructs behave during streaming.
#[derive(Copy, Clone, Eq, PartialEq, Debug, Default)]
pub enum StreamingPolicy {
    /// Default: tracks lightweight back-references so late ref-defs, footnotes,
    /// and tight-to-loose list transitions emit surgical `ReplaceBlock` patches,
    /// guaranteeing `stream(any_chunks) == parse(full)`.
    #[default]
    StrictEventual,
    /// Linear append-only policy for CLI stdout pipes; never back-patches
    /// already-flushed blocks and compacts finalized source prefixes.
    AppendOnly { lookahead_lines: u8 },
}

/// Controls speculative healing of unclosed syntax at the active streaming tail.
#[derive(Copy, Clone, Eq, PartialEq, Debug, Default)]
pub enum ProvisionalMode {
    /// Default: speculatively auto-closes open emphasis/code/math/fences/tables
    /// and suppresses partial link URLs while marking nodes provisional.
    #[default]
    SmartHeal,
    /// Never speculatively close unfinished delimiters mid-stream.
    StrictRaw,
}

/// Built-in HTML/URL security profiles.
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum SecurityProfile {
    /// AI-era default: strips/escapes dangerous HTML, enforces URL allowlist,
    /// and applies `ImagePolicy` anti-exfiltration controls.
    StrictAi,
    /// GitHub-like safe HTML tag/attribute allowlist + URL allowlist.
    StandardSafe,
    /// Full CommonMark raw HTML & URL passthrough (required for spec tests).
    UnsafeRaw,
}

/// Controls how Markdown images (`![alt](url)`) are handled to prevent
/// prompt-injection data exfiltration.
#[derive(Clone, Eq, PartialEq, Debug, Default)]
pub enum ImagePolicy {
    #[default]
    AllowAll,
    BlockExternal,
    Allowlist(Vec<String>),
    Proxy(String),
}

/// Parsing mode for semantic XML blocks (`<thinking>`, `<artifact>`, etc.).
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum SemanticTagMode {
    NestedMarkdown,
    RawBody,
}

/// Configuration for a recognized semantic XML tag.
#[derive(Clone, Eq, PartialEq, Debug)]
pub struct SemanticTagConfig {
    pub name: String,
    pub mode: SemanticTagMode,
}

/// Hard resource caps to prevent DoS and runaway LLM repetition loops.
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub struct Limits {
    pub max_nesting_depth: u16,
    pub max_table_columns: u16,
    pub max_link_ref_defs: u32,
    pub max_pending_backrefs: u32,
    pub max_input_bytes: u32,
}

impl Default for Limits {
    fn default() -> Self {
        Self {
            max_nesting_depth: 128,
            max_table_columns: 128,
            max_link_ref_defs: 100_000,
            max_pending_backrefs: 65_536,
            max_input_bytes: 64 * 1024 * 1024, // 64 MiB default safety cap
        }
    }
}

/// Complete configuration for `fastmd-core`.
#[derive(Clone, Eq, PartialEq, Debug)]
pub struct Options {
    pub extensions: Extensions,
    pub streaming_policy: StreamingPolicy,
    pub provisional_mode: ProvisionalMode,
    pub security: SecurityProfile,
    pub image_policy: ImagePolicy,
    pub limits: Limits,
    pub semantic_tags: Vec<SemanticTagConfig>,
    pub diagram_langs: Vec<String>,
    /// Track UTF-8 byte source positions `(source_start, source_end)` on blocks and inline nodes.
    pub source_positions: bool,
    /// Allow `*`/`**` emphasis and `~`/`~~` strikethrough to close next to CJK punctuation (remark-cjk-friendly).
    pub cjk_friendly: bool,
    /// Allow single-tilde `~x~` strikethrough (default `true`; set `false` so `~/a and ~/b` stays literal).
    pub single_tilde_strikethrough: bool,
    /// Preserve literal backslashes inside Windows drive (`C:\...`) and UNC (`\\HOST\Share`) paths
    /// and leave bare `%` unencoded in URLs.
    pub windows_paths: bool,
    /// End bare ASCII URLs before CJK/Arabic punctuation, support bracketed IPv6 hosts (`http://[::1]:5173/`),
    /// and preserve trailing `_`/`~` when not closing an active emphasis/strikethrough opener.
    pub autolink_boundaries: bool,
    /// Preserve leading spaces on paragraph lines as `<span data-leading-whitespace="">...</span>`.
    pub leading_whitespace: bool,
    /// Baseline indent columns subtracted from each paragraph line's leading indent when
    /// `leading_whitespace` is enabled (default `0`). Indented code blocks require `4 + leading_whitespace_indent` spaces.
    pub leading_whitespace_indent: usize,
    /// Allowlisted remark-style leaf (`::name[label]{attrs}`) and text (`:name[label]{attrs}`) directives.
    pub directives: Vec<String>,
    /// Demote unclosed `$$`/`\[` math blocks back to literal paragraphs on `finish()`.
    pub require_closed_math: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self::from_preset(Preset::Ai)
    }
}

impl Options {
    pub fn from_preset(preset: Preset) -> Self {
        let base = |extensions, provisional_mode, security, semantic_tags, diagram_langs| Self {
            extensions,
            streaming_policy: StreamingPolicy::StrictEventual,
            provisional_mode,
            security,
            image_policy: ImagePolicy::AllowAll,
            limits: Limits::default(),
            semantic_tags,
            diagram_langs,
            source_positions: false,
            cjk_friendly: false,
            single_tilde_strikethrough: true,
            windows_paths: false,
            autolink_boundaries: false,
            leading_whitespace: false,
            leading_whitespace_indent: 0,
            directives: Vec::new(),
            require_closed_math: false,
        };
        match preset {
            Preset::CommonMark => base(
                Extensions::NONE,
                ProvisionalMode::StrictRaw,
                SecurityProfile::UnsafeRaw,
                Vec::new(),
                Vec::new(),
            ),
            Preset::Gfm => base(
                Extensions::GFM,
                ProvisionalMode::StrictRaw,
                SecurityProfile::UnsafeRaw,
                Vec::new(),
                Vec::new(),
            ),
            Preset::Ai => base(
                Extensions::AI,
                ProvisionalMode::SmartHeal,
                SecurityProfile::StrictAi,
                default_semantic_tags(),
                default_diagram_langs(),
            ),
        }
    }
}

pub fn default_semantic_tags() -> Vec<SemanticTagConfig> {
    vec![
        SemanticTagConfig {
            name: String::from("thinking"),
            mode: SemanticTagMode::NestedMarkdown,
        },
        SemanticTagConfig {
            name: String::from("thought"),
            mode: SemanticTagMode::NestedMarkdown,
        },
        SemanticTagConfig {
            name: String::from("reasoning"),
            mode: SemanticTagMode::NestedMarkdown,
        },
        SemanticTagConfig {
            name: String::from("antml:thinking"),
            mode: SemanticTagMode::NestedMarkdown,
        },
        SemanticTagConfig {
            name: String::from("artifact"),
            mode: SemanticTagMode::NestedMarkdown,
        },
        SemanticTagConfig {
            name: String::from("tool_call"),
            mode: SemanticTagMode::RawBody,
        },
        SemanticTagConfig {
            name: String::from("tool_result"),
            mode: SemanticTagMode::RawBody,
        },
    ]
}

pub fn default_diagram_langs() -> Vec<String> {
    vec![
        String::from("mermaid"),
        String::from("graphviz"),
        String::from("dot"),
        String::from("plantuml"),
        String::from("d2"),
    ]
}
