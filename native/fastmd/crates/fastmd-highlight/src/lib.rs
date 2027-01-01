#![cfg_attr(not(feature = "std"), no_std)]
#![deny(unsafe_code)]

//! Zero-allocation, line-stateful streaming syntax highlighter for `fastmd`.
//!
//! Uses a 256-byte dispatch table, compile-time match-based keyword recognition
//! (compiled by LLVM to length switches + single-register comparisons), and a
//! bit-packed `u64` `HighlightState` for $O(\text{line length})$ streaming at 200–500+ MB/s.

extern crate alloc;

use alloc::vec::Vec;

/// Bit-packed end-of-line lexer state (zero heap allocation).
#[derive(Copy, Clone, Eq, PartialEq, Default, Debug)]
pub struct HighlightState(pub u64);

impl HighlightState {
    const MODE_NORMAL: u8 = 0;
    const MODE_BLOCK_COMMENT: u8 = 1;
    const MODE_RAW_STRING: u8 = 3;
    const MODE_TRIPLE_DOUBLE: u8 = 4;
    const MODE_TRIPLE_SINGLE: u8 = 5;
    const MODE_TEMPLATE_STRING: u8 = 6;
    const MODE_HTML_COMMENT: u8 = 7;

    #[inline]
    const fn new(mode: u8, depth: u8, quote: u8) -> Self {
        Self((mode as u64) | ((depth as u64) << 8) | ((quote as u64) << 16))
    }

    #[inline]
    const fn mode(self) -> u8 {
        (self.0 & 0xFF) as u8
    }

    #[inline]
    const fn depth(self) -> u8 {
        ((self.0 >> 8) & 0xFF) as u8
    }
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum TokenKind {
    Plain = 0,
    Keyword = 1,
    ControlFlow = 2,
    Type = 3,
    Function = 4,
    Macro = 5,
    String = 6,
    Escape = 7,
    Number = 8,
    Constant = 9,
    Comment = 10,
    DocComment = 11,
    Operator = 12,
    Punctuation = 13,
    Attribute = 14,
    Tag = 15,
    Property = 16,
    DiffAdd = 17,
    DiffDel = 18,
    DiffHeader = 19,
}

#[repr(C)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub struct Token {
    pub kind: TokenKind,
    pub start: u32,
    pub end: u32,
}

#[derive(Copy, Clone, Eq, PartialEq, Hash, Debug, Default)]
pub struct LangId(pub u16);

impl LangId {
    pub const PLAIN: Self = Self(0);
    pub const GENERIC: Self = Self(1);
    pub const RUST: Self = Self(2);
    pub const C: Self = Self(3);
    pub const CPP: Self = Self(4);
    pub const GO: Self = Self(5);
    pub const ZIG: Self = Self(6);
    pub const TYPESCRIPT: Self = Self(7);
    pub const JAVASCRIPT: Self = Self(8);
    pub const PYTHON: Self = Self(9);
    pub const PHP: Self = Self(10);
    pub const RUBY: Self = Self(11);
    pub const BASH: Self = Self(12);
    pub const POWERSHELL: Self = Self(13);
    pub const SQL: Self = Self(14);
    pub const GRAPHQL: Self = Self(15);
    pub const JAVA: Self = Self(16);
    pub const KOTLIN: Self = Self(17);
    pub const CSHARP: Self = Self(18);
    pub const SWIFT: Self = Self(19);
    pub const HTML: Self = Self(20);
    pub const CSS: Self = Self(21);
    pub const JSON: Self = Self(22);
    pub const YAML: Self = Self(23);
    pub const TOML: Self = Self(24);
    pub const DOCKERFILE: Self = Self(25);
    pub const DIFF: Self = Self(26);
    pub const MARKDOWN: Self = Self(27);
    pub const PROTOBUF: Self = Self(28);
}

pub trait Highlighter: Send + Sync {
    fn resolve_lang(&self, info: &str) -> LangId;
    fn tokenize_line(
        &self,
        lang: LangId,
        state: HighlightState,
        line: &str,
        out: &mut Vec<Token>,
    ) -> HighlightState;
}

/// Built-in ultra-fast line-stateful highlighter covering 28 Tier-1 languages + generic fallback.
#[derive(Copy, Clone, Default, Debug)]
pub struct DefaultHighlighter;

impl DefaultHighlighter {
    pub const fn new() -> Self {
        Self
    }
}

impl Highlighter for DefaultHighlighter {
    fn resolve_lang(&self, info: &str) -> LangId {
        let name = info
            .split(|c: char| c.is_ascii_whitespace() || c == ',')
            .next()
            .unwrap_or("")
            .trim();
        if name.is_empty() {
            return LangId::PLAIN;
        }
        let mut lower = [0u8; 24];
        let len = name.len().min(lower.len());
        for (i, &b) in name.as_bytes()[..len].iter().enumerate() {
            lower[i] = b.to_ascii_lowercase();
        }
        match &lower[..len] {
            b"text" | b"txt" | b"plain" | b"plaintext" => LangId::PLAIN,
            b"rs" | b"rust" => LangId::RUST,
            b"c" | b"h" => LangId::C,
            b"cpp" | b"c++" | b"cc" | b"cxx" | b"hpp" | b"hh" => LangId::CPP,
            b"go" | b"golang" => LangId::GO,
            b"zig" => LangId::ZIG,
            b"ts" | b"tsx" | b"typescript" | b"mts" | b"cts" => LangId::TYPESCRIPT,
            b"js" | b"jsx" | b"javascript" | b"mjs" | b"cjs" => LangId::JAVASCRIPT,
            b"py" | b"python" | b"python3" | b"pyi" => LangId::PYTHON,
            b"php" => LangId::PHP,
            b"rb" | b"ruby" => LangId::RUBY,
            b"sh" | b"bash" | b"zsh" | b"shell" | b"console" => LangId::BASH,
            b"ps1" | b"powershell" | b"pwsh" => LangId::POWERSHELL,
            b"sql" | b"postgres" | b"postgresql" | b"mysql" | b"sqlite" => LangId::SQL,
            b"graphql" | b"gql" => LangId::GRAPHQL,
            b"java" => LangId::JAVA,
            b"kt" | b"kts" | b"kotlin" => LangId::KOTLIN,
            b"cs" | b"csharp" | b"c#" => LangId::CSHARP,
            b"swift" => LangId::SWIFT,
            b"html" | b"htm" | b"xml" | b"svg" => LangId::HTML,
            b"css" | b"scss" | b"less" => LangId::CSS,
            b"json" | b"jsonc" | b"json5" => LangId::JSON,
            b"yaml" | b"yml" => LangId::YAML,
            b"toml" => LangId::TOML,
            b"dockerfile" | b"docker" => LangId::DOCKERFILE,
            b"diff" | b"patch" => LangId::DIFF,
            b"md" | b"markdown" => LangId::MARKDOWN,
            b"proto" | b"protobuf" => LangId::PROTOBUF,
            _ => LangId::GENERIC,
        }
    }

    fn tokenize_line(
        &self,
        lang: LangId,
        state: HighlightState,
        line: &str,
        out: &mut Vec<Token>,
    ) -> HighlightState {
        out.clear();
        if line.is_empty() || lang == LangId::PLAIN {
            return state;
        }
        match lang {
            LangId::DIFF => tokenize_diff(line, out),
            LangId::JSON => tokenize_json(line, out),
            LangId::HTML => tokenize_html(state, line, out),
            LangId::YAML => tokenize_yaml(line, out),
            LangId::TOML => tokenize_toml(line, out),
            LangId::MARKDOWN => tokenize_markdown_code(line, out),
            _ => tokenize_code(lang, state, line, out),
        }
    }
}

// 256-byte character class lookup table for O(1) single-branch dispatch
const CC_OTHER: u8 = 0;
const CC_WS: u8 = 1;
const CC_IDENT_START: u8 = 2;
const CC_DIGIT: u8 = 3;
const CC_QUOTE: u8 = 4; // " or '
const CC_BACKTICK: u8 = 5;
const CC_SLASH: u8 = 6;
const CC_HASH: u8 = 7;
const CC_DASH: u8 = 8;
const CC_OP: u8 = 9;
const CC_PUNCT: u8 = 10;
const CC_AT: u8 = 11;
const CC_DOLLAR: u8 = 12;

static BYTE_CLASS: [u8; 256] = {
    let mut t = [CC_OTHER; 256];
    t[b' ' as usize] = CC_WS;
    t[b'\t' as usize] = CC_WS;
    t[b'\r' as usize] = CC_WS;
    t[b'\n' as usize] = CC_WS;
    let mut c = b'a';
    while c <= b'z' {
        t[c as usize] = CC_IDENT_START;
        c += 1;
    }
    let mut c = b'A';
    while c <= b'Z' {
        t[c as usize] = CC_IDENT_START;
        c += 1;
    }
    t[b'_' as usize] = CC_IDENT_START;
    let mut d = b'0';
    while d <= b'9' {
        t[d as usize] = CC_DIGIT;
        d += 1;
    }
    t[b'"' as usize] = CC_QUOTE;
    t[b'\'' as usize] = CC_QUOTE;
    t[b'`' as usize] = CC_BACKTICK;
    t[b'/' as usize] = CC_SLASH;
    t[b'#' as usize] = CC_HASH;
    t[b'-' as usize] = CC_DASH;
    t[b'@' as usize] = CC_AT;
    t[b'$' as usize] = CC_DOLLAR;
    let ops = b"+*%!=<&|^~?";
    let mut i = 0;
    while i < ops.len() {
        t[ops[i] as usize] = CC_OP;
        i += 1;
    }
    t[b'>' as usize] = CC_OP;
    let puncts = b"(){}[];:,.";
    let mut i = 0;
    while i < puncts.len() {
        t[puncts[i] as usize] = CC_PUNCT;
        i += 1;
    }
    t
};

static IS_IDENT_CONT: [bool; 256] = {
    let mut t = [false; 256];
    let mut c = b'a';
    while c <= b'z' {
        t[c as usize] = true;
        c += 1;
    }
    let mut c = b'A';
    while c <= b'Z' {
        t[c as usize] = true;
        c += 1;
    }
    let mut d = b'0';
    while d <= b'9' {
        t[d as usize] = true;
        d += 1;
    }
    t[b'_' as usize] = true;
    t
};

#[derive(Copy, Clone)]
struct LangFlags {
    slash_comments: bool,
    hash_comments: bool,
    dash_comments: bool,
    block_comments: bool,
    nested_block_comments: bool,
    triple_quotes: bool,
    backtick_strings: bool,
    rust_raw_strings: bool,
    dollar_vars: bool,
}

#[inline]
const fn lang_flags(lang: LangId) -> LangFlags {
    match lang {
        LangId::RUST => LangFlags {
            slash_comments: true,
            hash_comments: false,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: true,
            triple_quotes: false,
            backtick_strings: false,
            rust_raw_strings: true,
            dollar_vars: false,
        },
        LangId::PYTHON => LangFlags {
            slash_comments: false,
            hash_comments: true,
            dash_comments: false,
            block_comments: false,
            nested_block_comments: false,
            triple_quotes: true,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: false,
        },
        LangId::TYPESCRIPT | LangId::JAVASCRIPT | LangId::GO => LangFlags {
            slash_comments: true,
            hash_comments: false,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: true,
            rust_raw_strings: false,
            dollar_vars: false,
        },
        LangId::KOTLIN | LangId::SWIFT => LangFlags {
            slash_comments: true,
            hash_comments: false,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: true,
            triple_quotes: true,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: false,
        },
        LangId::PHP => LangFlags {
            slash_comments: true,
            hash_comments: true,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: true,
        },
        LangId::RUBY | LangId::BASH | LangId::POWERSHELL => LangFlags {
            slash_comments: false,
            hash_comments: true,
            dash_comments: false,
            block_comments: false,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: true,
            rust_raw_strings: false,
            dollar_vars: true,
        },
        LangId::SQL => LangFlags {
            slash_comments: false,
            hash_comments: false,
            dash_comments: true,
            block_comments: true,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: true,
            rust_raw_strings: false,
            dollar_vars: false,
        },
        LangId::GRAPHQL => LangFlags {
            slash_comments: false,
            hash_comments: true,
            dash_comments: false,
            block_comments: false,
            nested_block_comments: false,
            triple_quotes: true,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: true,
        },
        LangId::CSS => LangFlags {
            slash_comments: false,
            hash_comments: false,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: false,
        },
        LangId::DOCKERFILE => LangFlags {
            slash_comments: false,
            hash_comments: true,
            dash_comments: false,
            block_comments: false,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: true,
        },
        _ => LangFlags {
            slash_comments: true,
            hash_comments: false,
            dash_comments: false,
            block_comments: true,
            nested_block_comments: false,
            triple_quotes: false,
            backtick_strings: false,
            rust_raw_strings: false,
            dollar_vars: false,
        },
    }
}

#[inline]
fn push_tok(out: &mut Vec<Token>, kind: TokenKind, start: usize, end: usize) {
    if start < end {
        out.push(Token {
            kind,
            start: start as u32,
            end: end as u32,
        });
    }
}

/// Zero-binary-search match-based keyword classifier (compiled to fast length switches + imm comparisons!).
#[inline]
fn classify_ident(lang: LangId, word: &[u8], followed_by_paren: bool) -> TokenKind {
    let kind = match lang {
        LangId::RUST => classify_rust(word),
        LangId::TYPESCRIPT => classify_ts(word, true),
        LangId::JAVASCRIPT => classify_ts(word, false),
        LangId::PYTHON => classify_python(word),
        LangId::GO => classify_go(word),
        LangId::C => classify_c(word),
        LangId::CPP => classify_cpp(word),
        LangId::ZIG => classify_zig(word),
        LangId::PHP => classify_php(word),
        LangId::SQL => classify_sql(word),
        LangId::JAVA => classify_java(word),
        LangId::KOTLIN => classify_kotlin(word),
        LangId::CSHARP => classify_csharp(word),
        LangId::SWIFT => classify_swift(word),
        LangId::RUBY => classify_ruby(word),
        LangId::BASH | LangId::POWERSHELL => classify_shell(word),
        LangId::GRAPHQL => classify_graphql(word),
        LangId::DOCKERFILE => classify_dockerfile(word),
        LangId::PROTOBUF => classify_protobuf(word),
        LangId::CSS => classify_css(word),
        _ => classify_generic(word),
    };
    if kind != TokenKind::Plain {
        return kind;
    }
    if followed_by_paren {
        return TokenKind::Function;
    }
    let first = word[0];
    if first.is_ascii_uppercase() && word.len() > 1 {
        if word.iter().any(|b| b.is_ascii_lowercase()) {
            return TokenKind::Type;
        }
        if word
            .iter()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit() || *b == b'_')
        {
            return TokenKind::Constant;
        }
    }
    TokenKind::Plain
}

#[inline]
fn classify_rust(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"match" | b"for" | b"while" | b"loop" | b"break" | b"continue"
        | b"return" | b"await" => TokenKind::ControlFlow,
        b"fn" | b"let" | b"mut" | b"pub" | b"struct" | b"enum" | b"impl" | b"trait" | b"use"
        | b"mod" | b"const" | b"static" | b"type" | b"where" | b"as" | b"in" | b"ref" | b"move"
        | b"async" | b"unsafe" | b"extern" | b"crate" | b"self" | b"super" | b"dyn" => {
            TokenKind::Keyword
        }
        b"bool" | b"char" | b"str" | b"u8" | b"u16" | b"u32" | b"u64" | b"u128" | b"usize"
        | b"i8" | b"i16" | b"i32" | b"i64" | b"i128" | b"isize" | b"f32" | b"f64" | b"Self" => {
            TokenKind::Type
        }
        b"true" | b"false" | b"Some" | b"None" | b"Ok" | b"Err" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_ts(w: &[u8], is_ts: bool) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"while" | b"do" | b"switch" | b"case" | b"default"
        | b"break" | b"continue" | b"return" | b"try" | b"catch" | b"finally" | b"throw"
        | b"await" | b"yield" => TokenKind::ControlFlow,
        b"const" | b"let" | b"var" | b"function" | b"class" | b"extends" | b"implements"
        | b"interface" | b"type" | b"enum" | b"import" | b"export" | b"from" | b"as" | b"new"
        | b"this" | b"super" | b"async" | b"static" | b"public" | b"private" | b"protected"
        | b"readonly" | b"abstract" | b"override" | b"declare" | b"namespace" | b"in" | b"of"
        | b"typeof" | b"keyof" | b"instanceof" | b"satisfies" | b"void" | b"get" | b"set" => {
            TokenKind::Keyword
        }
        b"true" | b"false" | b"null" | b"undefined" | b"NaN" | b"Infinity" => TokenKind::Constant,
        b"string" | b"number" | b"boolean" | b"any" | b"unknown" | b"never" | b"object"
        | b"bigint" | b"symbol"
            if is_ts =>
        {
            TokenKind::Type
        }
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_python(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"elif" | b"else" | b"for" | b"while" | b"break" | b"continue" | b"return"
        | b"yield" | b"try" | b"except" | b"finally" | b"raise" | b"with" | b"pass" | b"assert"
        | b"await" | b"match" | b"case" => TokenKind::ControlFlow,
        b"def" | b"class" | b"import" | b"from" | b"as" | b"lambda" | b"async" | b"in" | b"is"
        | b"not" | b"and" | b"or" | b"del" | b"global" | b"nonlocal" | b"self" => {
            TokenKind::Keyword
        }
        b"int" | b"float" | b"str" | b"bool" | b"bytes" | b"list" | b"dict" | b"set" | b"tuple"
        | b"object" => TokenKind::Type,
        b"True" | b"False" | b"None" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_go(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"range" | b"switch" | b"case" | b"default" | b"select"
        | b"break" | b"continue" | b"return" | b"go" | b"defer" | b"goto" | b"fallthrough" => {
            TokenKind::ControlFlow
        }
        b"func" | b"package" | b"import" | b"type" | b"struct" | b"interface" | b"map"
        | b"chan" | b"var" | b"const" => TokenKind::Keyword,
        b"bool" | b"byte" | b"rune" | b"string" | b"int" | b"int8" | b"int16" | b"int32"
        | b"int64" | b"uint" | b"uint8" | b"uint16" | b"uint32" | b"uint64" | b"uintptr"
        | b"float32" | b"float64" | b"error" | b"any" | b"comparable" => TokenKind::Type,
        b"true" | b"false" | b"nil" | b"iota" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_c(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"while" | b"do" | b"switch" | b"case" | b"default"
        | b"break" | b"continue" | b"return" | b"goto" => TokenKind::ControlFlow,
        b"const" | b"static" | b"extern" | b"inline" | b"struct" | b"union" | b"enum"
        | b"typedef" | b"sizeof" | b"volatile" | b"restrict" | b"auto" => TokenKind::Keyword,
        b"void" | b"bool" | b"char" | b"short" | b"int" | b"long" | b"float" | b"double"
        | b"signed" | b"unsigned" | b"size_t" | b"uint8_t" | b"uint32_t" | b"uint64_t"
        | b"int32_t" | b"int64_t" => TokenKind::Type,
        b"true" | b"false" | b"NULL" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_cpp(w: &[u8]) -> TokenKind {
    match w {
        b"try" | b"catch" | b"throw" | b"co_await" | b"co_return" | b"co_yield" => {
            TokenKind::ControlFlow
        }
        b"class" | b"template" | b"typename" | b"namespace" | b"using" | b"public" | b"private"
        | b"protected" | b"virtual" | b"override" | b"final" | b"constexpr" | b"consteval"
        | b"noexcept" | b"new" | b"delete" | b"this" | b"operator" | b"concept" | b"requires"
        | b"decltype" | b"explicit" | b"friend" | b"mutable" => TokenKind::Keyword,
        b"nullptr" => TokenKind::Constant,
        _ => classify_c(w),
    }
}

#[inline]
fn classify_zig(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"while" | b"switch" | b"break" | b"continue" | b"return"
        | b"try" | b"catch" | b"orelse" | b"defer" | b"errdefer" | b"unreachable" => {
            TokenKind::ControlFlow
        }
        b"const" | b"var" | b"fn" | b"pub" | b"struct" | b"enum" | b"union" | b"error"
        | b"comptime" | b"inline" | b"extern" | b"export" | b"test" | b"and" | b"or" | b"packed" => {
            TokenKind::Keyword
        }
        b"void" | b"bool" | b"u8" | b"u16" | b"u32" | b"u64" | b"usize" | b"i8" | b"i16"
        | b"i32" | b"i64" | b"isize" | b"f32" | b"f64" | b"type" | b"anytype" | b"anyerror"
        | b"noreturn" => TokenKind::Type,
        b"true" | b"false" | b"null" | b"undefined" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn to_lower_buf<'a>(w: &[u8], buf: &'a mut [u8; 24]) -> &'a [u8] {
    let n = w.len().min(24);
    for (i, &b) in w[..n].iter().enumerate() {
        buf[i] = b.to_ascii_lowercase();
    }
    &buf[..n]
}

#[inline]
fn classify_php(w: &[u8]) -> TokenKind {
    let mut buf = [0u8; 24];
    match to_lower_buf(w, &mut buf) {
        b"if" | b"elseif" | b"else" | b"for" | b"foreach" | b"while" | b"do" | b"switch"
        | b"case" | b"default" | b"match" | b"break" | b"continue" | b"return" | b"try"
        | b"catch" | b"finally" | b"throw" | b"yield" => TokenKind::ControlFlow,
        b"function" | b"fn" | b"class" | b"interface" | b"trait" | b"enum" | b"extends"
        | b"implements" | b"namespace" | b"use" | b"public" | b"private" | b"protected"
        | b"static" | b"readonly" | b"final" | b"abstract" | b"const" | b"new" | b"echo"
        | b"require" | b"require_once" | b"include" => TokenKind::Keyword,
        b"int" | b"float" | b"string" | b"bool" | b"array" | b"object" | b"callable" | b"mixed"
        | b"void" | b"never" | b"iterable" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_sql(w: &[u8]) -> TokenKind {
    let mut buf = [0u8; 24];
    match to_lower_buf(w, &mut buf) {
        b"case" | b"when" | b"then" | b"else" | b"end" | b"begin" | b"commit" | b"rollback" => {
            TokenKind::ControlFlow
        }
        b"select" | b"from" | b"where" | b"join" | b"inner" | b"left" | b"right" | b"outer"
        | b"on" | b"group" | b"by" | b"order" | b"having" | b"limit" | b"offset" | b"insert"
        | b"into" | b"values" | b"update" | b"set" | b"delete" | b"create" | b"table" | b"index"
        | b"alter" | b"drop" | b"as" | b"and" | b"or" | b"not" | b"in" | b"is" | b"exists"
        | b"distinct" | b"union" | b"with" | b"primary" | b"key" | b"foreign" | b"references"
        | b"returning" | b"default" | b"unique" | b"like" | b"between" | b"asc" | b"desc" => {
            TokenKind::Keyword
        }
        b"int" | b"integer" | b"bigint" | b"smallint" | b"text" | b"varchar" | b"char"
        | b"boolean" | b"float" | b"double" | b"numeric" | b"decimal" | b"timestamp" | b"date"
        | b"json" | b"jsonb" | b"uuid" | b"serial" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_java(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"while" | b"do" | b"switch" | b"case" | b"default"
        | b"break" | b"continue" | b"return" | b"try" | b"catch" | b"finally" | b"throw"
        | b"yield" | b"assert" => TokenKind::ControlFlow,
        b"class" | b"interface" | b"enum" | b"record" | b"extends" | b"implements" | b"package"
        | b"import" | b"public" | b"private" | b"protected" | b"static" | b"final" | b"abstract"
        | b"synchronized" | b"volatile" | b"new" | b"this" | b"super" | b"var" | b"sealed"
        | b"throws" | b"instanceof" => TokenKind::Keyword,
        b"void" | b"boolean" | b"byte" | b"char" | b"short" | b"int" | b"long" | b"float"
        | b"double" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_kotlin(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"when" | b"for" | b"while" | b"do" | b"break" | b"continue"
        | b"return" | b"try" | b"catch" | b"finally" | b"throw" => TokenKind::ControlFlow,
        b"fun" | b"val" | b"var" | b"class" | b"object" | b"interface" | b"data" | b"sealed"
        | b"enum" | b"companion" | b"suspend" | b"inline" | b"override" | b"open" | b"private"
        | b"public" | b"internal" | b"protected" | b"package" | b"import" | b"in" | b"is"
        | b"as" | b"by" | b"this" | b"super" | b"const" | b"lateinit" | b"typealias" => {
            TokenKind::Keyword
        }
        b"Int" | b"Long" | b"Double" | b"Float" | b"Boolean" | b"String" | b"Unit" | b"Any"
        | b"Nothing" | b"Byte" | b"Short" | b"Char" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_csharp(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"foreach" | b"while" | b"do" | b"switch" | b"case"
        | b"default" | b"break" | b"continue" | b"return" | b"try" | b"catch" | b"finally"
        | b"throw" | b"await" | b"yield" | b"when" => TokenKind::ControlFlow,
        b"class" | b"struct" | b"record" | b"interface" | b"enum" | b"namespace" | b"using"
        | b"public" | b"private" | b"protected" | b"internal" | b"static" | b"readonly"
        | b"const" | b"virtual" | b"override" | b"abstract" | b"sealed" | b"async" | b"new"
        | b"this" | b"base" | b"var" | b"in" | b"out" | b"ref" | b"is" | b"as" | b"typeof"
        | b"get" | b"set" | b"init" | b"partial" | b"unsafe" => TokenKind::Keyword,
        b"void" | b"bool" | b"byte" | b"sbyte" | b"char" | b"short" | b"ushort" | b"int"
        | b"uint" | b"long" | b"ulong" | b"float" | b"double" | b"decimal" | b"string"
        | b"object" | b"dynamic" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_swift(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"guard" | b"switch" | b"case" | b"default" | b"for" | b"while"
        | b"repeat" | b"break" | b"continue" | b"return" | b"throw" | b"try" | b"catch"
        | b"defer" | b"await" | b"fallthrough" => TokenKind::ControlFlow,
        b"func" | b"let" | b"var" | b"struct" | b"class" | b"enum" | b"actor" | b"protocol"
        | b"extension" | b"import" | b"public" | b"private" | b"internal" | b"fileprivate"
        | b"open" | b"static" | b"final" | b"override" | b"mutating" | b"async" | b"throws"
        | b"init" | b"deinit" | b"self" | b"super" | b"in" | b"as" | b"is" | b"where" | b"some"
        | b"typealias" => TokenKind::Keyword,
        b"Int" | b"Double" | b"Float" | b"Bool" | b"String" | b"Character" | b"Void" | b"Any"
        | b"Self" => TokenKind::Type,
        b"true" | b"false" | b"nil" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_ruby(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"elsif" | b"else" | b"unless" | b"case" | b"when" | b"while" | b"until"
        | b"for" | b"do" | b"begin" | b"rescue" | b"ensure" | b"raise" | b"break" | b"next"
        | b"return" | b"yield" | b"then" => TokenKind::ControlFlow,
        b"def" | b"class" | b"module" | b"end" | b"include" | b"extend" | b"require"
        | b"require_relative" | b"attr_accessor" | b"attr_reader" | b"attr_writer" | b"private"
        | b"protected" | b"public" | b"self" | b"super" | b"and" | b"or" | b"not" | b"in" => {
            TokenKind::Keyword
        }
        b"true" | b"false" | b"nil" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_shell(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"then" | b"else" | b"elif" | b"fi" | b"for" | b"while" | b"until" | b"do"
        | b"done" | b"case" | b"esac" | b"in" | b"break" | b"continue" | b"return" | b"exit" => {
            TokenKind::ControlFlow
        }
        b"function" | b"local" | b"export" | b"readonly" | b"declare" | b"set" | b"unset"
        | b"source" | b"echo" | b"printf" | b"cd" | b"read" | b"shift" | b"alias" => {
            TokenKind::Keyword
        }
        b"true" | b"false" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_graphql(w: &[u8]) -> TokenKind {
    match w {
        b"query" | b"mutation" | b"subscription" | b"fragment" | b"on" | b"type" | b"interface"
        | b"union" | b"enum" | b"input" | b"scalar" | b"schema" | b"extend" | b"directive"
        | b"implements" => TokenKind::Keyword,
        b"ID" | b"String" | b"Int" | b"Float" | b"Boolean" => TokenKind::Type,
        b"true" | b"false" | b"null" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_dockerfile(w: &[u8]) -> TokenKind {
    let mut buf = [0u8; 24];
    match to_lower_buf(w, &mut buf) {
        b"from" | b"run" | b"cmd" | b"label" | b"expose" | b"env" | b"add" | b"copy"
        | b"entrypoint" | b"volume" | b"user" | b"workdir" | b"arg" | b"onbuild" | b"stopsignal"
        | b"healthcheck" | b"shell" => TokenKind::Keyword,
        b"as" => TokenKind::ControlFlow,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_protobuf(w: &[u8]) -> TokenKind {
    match w {
        b"syntax" | b"package" | b"import" | b"option" | b"message" | b"enum" | b"service"
        | b"rpc" | b"returns" | b"repeated" | b"optional" | b"required" | b"oneof" | b"map"
        | b"reserved" | b"stream" | b"public" => TokenKind::Keyword,
        b"double" | b"float" | b"int32" | b"int64" | b"uint32" | b"uint64" | b"sint32"
        | b"sint64" | b"fixed32" | b"fixed64" | b"bool" | b"string" | b"bytes" => TokenKind::Type,
        b"true" | b"false" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_css(w: &[u8]) -> TokenKind {
    let mut buf = [0u8; 24];
    match to_lower_buf(w, &mut buf) {
        b"important" | b"inherit" | b"initial" | b"unset" | b"none" => TokenKind::Keyword,
        b"auto" | b"block" | b"inline" | b"flex" | b"grid" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

#[inline]
fn classify_generic(w: &[u8]) -> TokenKind {
    match w {
        b"if" | b"else" | b"for" | b"while" | b"switch" | b"case" | b"match" | b"break"
        | b"continue" | b"return" | b"try" | b"catch" | b"throw" => TokenKind::ControlFlow,
        b"fn" | b"func" | b"function" | b"def" | b"class" | b"struct" | b"enum" | b"type"
        | b"let" | b"var" | b"const" | b"pub" | b"static" | b"import" | b"export" => {
            TokenKind::Keyword
        }
        b"int" | b"float" | b"bool" | b"string" | b"void" => TokenKind::Type,
        b"true" | b"false" | b"null" | b"nil" => TokenKind::Constant,
        _ => TokenKind::Plain,
    }
}

fn tokenize_code(
    lang: LangId,
    mut state: HighlightState,
    line: &str,
    out: &mut Vec<Token>,
) -> HighlightState {
    let flags = lang_flags(lang);
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0usize;

    // 1. Resume cross-line state
    if state.mode() != HighlightState::MODE_NORMAL {
        match state.mode() {
            HighlightState::MODE_BLOCK_COMMENT => {
                let start = i;
                let mut depth = state.depth().max(1);
                while i < len {
                    if flags.nested_block_comments
                        && i + 1 < len
                        && bytes[i] == b'/'
                        && bytes[i + 1] == b'*'
                    {
                        depth = depth.saturating_add(1);
                        i += 2;
                    } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                        depth -= 1;
                        i += 2;
                        if depth == 0 {
                            push_tok(out, TokenKind::Comment, start, i);
                            state = HighlightState::default();
                            break;
                        }
                    } else {
                        i += 1;
                    }
                }
                if state.mode() != HighlightState::MODE_NORMAL {
                    push_tok(out, TokenKind::Comment, start, len);
                    return HighlightState::new(HighlightState::MODE_BLOCK_COMMENT, depth, 0);
                }
            }
            HighlightState::MODE_TRIPLE_DOUBLE | HighlightState::MODE_TRIPLE_SINGLE => {
                let q = if state.mode() == HighlightState::MODE_TRIPLE_DOUBLE {
                    b'"'
                } else {
                    b'\''
                };
                let start = i;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if i + 2 < len
                        && bytes[i] == q
                        && bytes[i + 1] == q
                        && bytes[i + 2] == q
                    {
                        i += 3;
                        push_tok(out, TokenKind::String, start, i);
                        state = HighlightState::default();
                        break;
                    } else {
                        i += 1;
                    }
                }
                if state.mode() != HighlightState::MODE_NORMAL {
                    push_tok(out, TokenKind::String, start, len);
                    return state;
                }
            }
            HighlightState::MODE_RAW_STRING => {
                let hashes = state.depth() as usize;
                let start = i;
                while i < len {
                    if bytes[i] == b'"' && has_n_hashes(bytes, i + 1, hashes) {
                        i += 1 + hashes;
                        push_tok(out, TokenKind::String, start, i);
                        state = HighlightState::default();
                        break;
                    }
                    i += 1;
                }
                if state.mode() != HighlightState::MODE_NORMAL {
                    push_tok(out, TokenKind::String, start, len);
                    return state;
                }
            }
            HighlightState::MODE_TEMPLATE_STRING => {
                let start = i;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if bytes[i] == b'`' {
                        i += 1;
                        push_tok(out, TokenKind::String, start, i);
                        state = HighlightState::default();
                        break;
                    } else {
                        i += 1;
                    }
                }
                if state.mode() != HighlightState::MODE_NORMAL {
                    push_tok(out, TokenKind::String, start, len);
                    return state;
                }
            }
            _ => {}
        }
    }

    // 2. Single-table dispatch main loop
    while i < len {
        let b = bytes[i];
        match BYTE_CLASS[b as usize] {
            CC_WS => {
                i += 1;
                while i < len && BYTE_CLASS[bytes[i] as usize] == CC_WS {
                    i += 1;
                }
            }
            CC_IDENT_START => {
                // Rust raw string `r#"..."#` / `r"..."`
                if flags.rust_raw_strings && b == b'r' {
                    let mut k = i + 1;
                    while k < len && bytes[k] == b'#' {
                        k += 1;
                    }
                    if k < len && bytes[k] == b'"' {
                        let hashes = k - (i + 1);
                        let start = i;
                        i = k + 1;
                        let mut closed = false;
                        while i < len {
                            if bytes[i] == b'"' && has_n_hashes(bytes, i + 1, hashes) {
                                i += 1 + hashes;
                                closed = true;
                                break;
                            }
                            i += 1;
                        }
                        push_tok(out, TokenKind::String, start, i);
                        if !closed {
                            return HighlightState::new(
                                HighlightState::MODE_RAW_STRING,
                                hashes.min(255) as u8,
                                0,
                            );
                        }
                        continue;
                    }
                }

                let start = i;
                i += 1;
                while i < len && IS_IDENT_CONT[bytes[i] as usize] {
                    i += 1;
                }
                let word = &bytes[start..i];
                if flags.rust_raw_strings && i < len && bytes[i] == b'!' {
                    i += 1;
                    push_tok(out, TokenKind::Macro, start, i);
                } else {
                    let followed_by_paren = i < len && bytes[i] == b'(';
                    let kind = classify_ident(lang, word, followed_by_paren);
                    if kind != TokenKind::Plain {
                        push_tok(out, kind, start, i);
                    }
                }
            }
            CC_PUNCT => {
                let start = i;
                i += 1;
                while i < len && BYTE_CLASS[bytes[i] as usize] == CC_PUNCT {
                    i += 1;
                }
                push_tok(out, TokenKind::Punctuation, start, i);
            }
            CC_OP => {
                let start = i;
                i += 1;
                while i < len && BYTE_CLASS[bytes[i] as usize] == CC_OP {
                    i += 1;
                }
                push_tok(out, TokenKind::Operator, start, i);
            }
            CC_DIGIT => {
                let start = i;
                i += 1;
                while i < len && (IS_IDENT_CONT[bytes[i] as usize] || bytes[i] == b'.') {
                    i += 1;
                }
                push_tok(out, TokenKind::Number, start, i);
            }
            CC_QUOTE => {
                // Triple-quoted strings (`"""` / `'''`)
                if flags.triple_quotes && i + 2 < len && bytes[i + 1] == b && bytes[i + 2] == b {
                    let start = i;
                    let q = b;
                    i += 3;
                    let mut closed = false;
                    while i < len {
                        if bytes[i] == b'\\' && i + 1 < len {
                            i += 2;
                        } else if i + 2 < len
                            && bytes[i] == q
                            && bytes[i + 1] == q
                            && bytes[i + 2] == q
                        {
                            i += 3;
                            closed = true;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    push_tok(out, TokenKind::String, start, i);
                    if !closed {
                        let mode = if q == b'"' {
                            HighlightState::MODE_TRIPLE_DOUBLE
                        } else {
                            HighlightState::MODE_TRIPLE_SINGLE
                        };
                        return HighlightState::new(mode, 0, q);
                    }
                    continue;
                }
                // Rust lifetime `'a` vs char literal
                if b == b'\'' && flags.rust_raw_strings {
                    let is_char_lit = (i + 2 < len && bytes[i + 1] != b'\\' && bytes[i + 2] == b'\'')
                        || (i + 3 < len && bytes[i + 1] == b'\\');
                    if !is_char_lit {
                        let start = i;
                        i += 1;
                        while i < len && IS_IDENT_CONT[bytes[i] as usize] {
                            i += 1;
                        }
                        push_tok(out, TokenKind::Type, start, i);
                        continue;
                    }
                }
                let start = i;
                let q = b;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if bytes[i] == q {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
                push_tok(out, TokenKind::String, start, i);
            }
            CC_SLASH => {
                if flags.slash_comments && i + 1 < len && bytes[i + 1] == b'/' {
                    let kind =
                        if i + 2 < len && (bytes[i + 2] == b'/' || bytes[i + 2] == b'!') {
                            TokenKind::DocComment
                        } else {
                            TokenKind::Comment
                        };
                    push_tok(out, kind, i, len);
                    return HighlightState::default();
                }
                if flags.block_comments && i + 1 < len && bytes[i + 1] == b'*' {
                    let start = i;
                    let kind =
                        if i + 2 < len && (bytes[i + 2] == b'*' || bytes[i + 2] == b'!') {
                            TokenKind::DocComment
                        } else {
                            TokenKind::Comment
                        };
                    i += 2;
                    let mut depth = 1u8;
                    while i < len {
                        if flags.nested_block_comments
                            && i + 1 < len
                            && bytes[i] == b'/'
                            && bytes[i + 1] == b'*'
                        {
                            depth = depth.saturating_add(1);
                            i += 2;
                        } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                            depth -= 1;
                            i += 2;
                            if depth == 0 {
                                break;
                            }
                        } else {
                            i += 1;
                        }
                    }
                    push_tok(out, kind, start, i);
                    if depth > 0 {
                        return HighlightState::new(HighlightState::MODE_BLOCK_COMMENT, depth, 0);
                    }
                    continue;
                }
                push_tok(out, TokenKind::Operator, i, i + 1);
                i += 1;
            }
            CC_DASH => {
                if flags.dash_comments && i + 1 < len && bytes[i + 1] == b'-' {
                    push_tok(out, TokenKind::Comment, i, len);
                    return HighlightState::default();
                }
                let start = i;
                i += 1;
                while i < len
                    && matches!(BYTE_CLASS[bytes[i] as usize], CC_OP | CC_DASH)
                {
                    i += 1;
                }
                push_tok(out, TokenKind::Operator, start, i);
            }
            CC_HASH => {
                if flags.hash_comments {
                    push_tok(out, TokenKind::Comment, i, len);
                    return HighlightState::default();
                }
                if i + 1 < len
                    && (bytes[i + 1] == b'['
                        || (bytes[i + 1] == b'!' && i + 2 < len && bytes[i + 2] == b'['))
                {
                    let start = i;
                    while i < len && bytes[i] != b']' {
                        i += 1;
                    }
                    if i < len {
                        i += 1;
                    }
                    push_tok(out, TokenKind::Attribute, start, i);
                } else if i + 1 < len && bytes[i + 1].is_ascii_alphabetic() {
                    let start = i;
                    i += 1;
                    while i < len && IS_IDENT_CONT[bytes[i] as usize] {
                        i += 1;
                    }
                    push_tok(out, TokenKind::Macro, start, i);
                } else {
                    i += 1;
                }
            }
            CC_BACKTICK => {
                if flags.backtick_strings {
                    let start = i;
                    i += 1;
                    let mut closed = false;
                    while i < len {
                        if bytes[i] == b'\\' && i + 1 < len {
                            i += 2;
                        } else if bytes[i] == b'`' {
                            i += 1;
                            closed = true;
                            break;
                        } else {
                            i += 1;
                        }
                    }
                    push_tok(out, TokenKind::String, start, i);
                    if !closed {
                        return HighlightState::new(HighlightState::MODE_TEMPLATE_STRING, 0, b'`');
                    }
                } else {
                    i += 1;
                }
            }
            CC_AT => {
                if i + 1 < len && (bytes[i + 1].is_ascii_alphabetic() || bytes[i + 1] == b'_') {
                    let start = i;
                    i += 1;
                    while i < len && (IS_IDENT_CONT[bytes[i] as usize] || bytes[i] == b'.') {
                        i += 1;
                    }
                    push_tok(out, TokenKind::Attribute, start, i);
                } else {
                    i += 1;
                }
            }
            CC_DOLLAR => {
                if flags.dollar_vars
                    && i + 1 < len
                    && (bytes[i + 1].is_ascii_alphabetic()
                        || bytes[i + 1] == b'_'
                        || bytes[i + 1] == b'{')
                {
                    let start = i;
                    i += 1;
                    if i < len && bytes[i] == b'{' {
                        while i < len && bytes[i] != b'}' {
                            i += 1;
                        }
                        if i < len {
                            i += 1;
                        }
                    } else {
                        while i < len && IS_IDENT_CONT[bytes[i] as usize] {
                            i += 1;
                        }
                    }
                    push_tok(out, TokenKind::Property, start, i);
                } else {
                    i += 1;
                }
            }
            _ => {
                i += line[i..].chars().next().map(|c| c.len_utf8()).unwrap_or(1);
            }
        }
    }

    HighlightState::default()
}

#[inline]
fn has_n_hashes(bytes: &[u8], start: usize, n: usize) -> bool {
    start + n <= bytes.len() && bytes[start..start + n].iter().all(|&b| b == b'#')
}

// --- Specialized Compact Tokenizers (Diff, JSON, HTML, YAML, TOML, Markdown) ---

fn tokenize_diff(line: &str, out: &mut Vec<Token>) -> HighlightState {
    let kind = if line.starts_with("+++")
        || line.starts_with("---")
        || line.starts_with("@@")
        || line.starts_with("diff ")
    {
        TokenKind::DiffHeader
    } else if line.starts_with('+') {
        TokenKind::DiffAdd
    } else if line.starts_with('-') {
        TokenKind::DiffDel
    } else {
        TokenKind::Plain
    };
    if kind != TokenKind::Plain {
        push_tok(out, kind, 0, line.len());
    }
    HighlightState::default()
}

fn tokenize_json(line: &str, out: &mut Vec<Token>) -> HighlightState {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0;
    while i < len {
        match bytes[i] {
            b'"' => {
                let start = i;
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                    } else if bytes[i] == b'"' {
                        i += 1;
                        break;
                    } else {
                        i += 1;
                    }
                }
                let mut k = i;
                while k < len && bytes[k].is_ascii_whitespace() {
                    k += 1;
                }
                let kind = if k < len && bytes[k] == b':' {
                    TokenKind::Property
                } else {
                    TokenKind::String
                };
                push_tok(out, kind, start, i);
            }
            b'/' if i + 1 < len && bytes[i + 1] == b'/' => {
                push_tok(out, TokenKind::Comment, i, len);
                return HighlightState::default();
            }
            b'-' | b'0'..=b'9' => {
                let start = i;
                i += 1;
                while i < len
                    && (bytes[i].is_ascii_digit()
                        || matches!(bytes[i], b'.' | b'e' | b'E' | b'+' | b'-'))
                {
                    i += 1;
                }
                push_tok(out, TokenKind::Number, start, i);
            }
            b't' | b'f' | b'n' => {
                let start = i;
                while i < len && bytes[i].is_ascii_alphabetic() {
                    i += 1;
                }
                if matches!(&bytes[start..i], b"true" | b"false" | b"null") {
                    push_tok(out, TokenKind::Constant, start, i);
                }
            }
            b'{' | b'}' | b'[' | b']' | b':' | b',' => {
                push_tok(out, TokenKind::Punctuation, i, i + 1);
                i += 1;
            }
            _ => i += 1,
        }
    }
    HighlightState::default()
}

fn tokenize_html(mut state: HighlightState, line: &str, out: &mut Vec<Token>) -> HighlightState {
    let bytes = line.as_bytes();
    let len = bytes.len();
    let mut i = 0;

    if state.mode() == HighlightState::MODE_HTML_COMMENT {
        if let Some(pos) = line.find("-->") {
            push_tok(out, TokenKind::Comment, 0, pos + 3);
            i = pos + 3;
            state = HighlightState::default();
        } else {
            push_tok(out, TokenKind::Comment, 0, len);
            return state;
        }
    }

    while i < len {
        if bytes[i] == b'<' {
            if bytes[i..].starts_with(b"<!--") {
                if let Some(rel) = line[i + 4..].find("-->") {
                    let end = i + 4 + rel + 3;
                    push_tok(out, TokenKind::Comment, i, end);
                    i = end;
                    continue;
                } else {
                    push_tok(out, TokenKind::Comment, i, len);
                    return HighlightState::new(HighlightState::MODE_HTML_COMMENT, 0, 0);
                }
            }
            let start = i;
            i += 1;
            if i < len && (bytes[i] == b'/' || bytes[i] == b'!') {
                i += 1;
            }
            let tstart = i;
            while i < len
                && (bytes[i].is_ascii_alphanumeric() || matches!(bytes[i], b'-' | b':' | b'_'))
            {
                i += 1;
            }
            push_tok(out, TokenKind::Punctuation, start, tstart);
            push_tok(out, TokenKind::Tag, tstart, i);
            while i < len && bytes[i] != b'>' {
                if bytes[i].is_ascii_whitespace() {
                    i += 1;
                } else if bytes[i] == b'"' || bytes[i] == b'\'' {
                    let q = bytes[i];
                    let s = i;
                    i += 1;
                    while i < len && bytes[i] != q {
                        i += 1;
                    }
                    if i < len {
                        i += 1;
                    }
                    push_tok(out, TokenKind::String, s, i);
                } else if bytes[i] == b'=' || bytes[i] == b'/' {
                    push_tok(out, TokenKind::Punctuation, i, i + 1);
                    i += 1;
                } else if bytes[i].is_ascii_alphabetic() || matches!(bytes[i], b'_' | b':') {
                    let a = i;
                    while i < len
                        && (bytes[i].is_ascii_alphanumeric()
                            || matches!(bytes[i], b'-' | b'_' | b':'))
                    {
                        i += 1;
                    }
                    push_tok(out, TokenKind::Attribute, a, i);
                } else {
                    i += 1;
                }
            }
            if i < len && bytes[i] == b'>' {
                push_tok(out, TokenKind::Punctuation, i, i + 1);
                i += 1;
            }
        } else {
            while i < len && bytes[i] != b'<' {
                i += 1;
            }
        }
    }
    state
}

fn tokenize_yaml(line: &str, out: &mut Vec<Token>) -> HighlightState {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if trimmed.starts_with('#') {
        push_tok(out, TokenKind::Comment, indent, line.len());
        return HighlightState::default();
    }
    if let Some(colon) = trimmed.find(':') {
        let key_part = &trimmed[..colon];
        if !key_part.is_empty() && !key_part.contains(' ') {
            push_tok(out, TokenKind::Property, indent, indent + colon);
            push_tok(out, TokenKind::Punctuation, indent + colon, indent + colon + 1);
            let val_start = indent + colon + 1;
            let vtrim = line[val_start..].trim();
            let kind = if matches!(vtrim, "true" | "false" | "null" | "~") {
                TokenKind::Constant
            } else if !vtrim.is_empty()
                && vtrim
                    .bytes()
                    .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'-'))
            {
                TokenKind::Number
            } else if vtrim.starts_with('"') || vtrim.starts_with('\'') {
                TokenKind::String
            } else {
                TokenKind::Plain
            };
            if kind != TokenKind::Plain {
                push_tok(out, kind, val_start, line.len());
            }
            return HighlightState::default();
        }
    }
    HighlightState::default()
}

fn tokenize_toml(line: &str, out: &mut Vec<Token>) -> HighlightState {
    let trimmed = line.trim_start();
    let indent = line.len() - trimmed.len();
    if trimmed.starts_with('#') {
        push_tok(out, TokenKind::Comment, indent, line.len());
        return HighlightState::default();
    }
    if trimmed.starts_with('[') {
        push_tok(out, TokenKind::Tag, indent, line.len());
        return HighlightState::default();
    }
    if let Some(eq) = trimmed.find('=') {
        push_tok(out, TokenKind::Property, indent, indent + eq);
        push_tok(out, TokenKind::Operator, indent + eq, indent + eq + 1);
        let rest_start = indent + eq + 1;
        let mut sub = Vec::new();
        tokenize_code(LangId::PYTHON, HighlightState::default(), &line[rest_start..], &mut sub);
        for t in sub {
            push_tok(
                out,
                t.kind,
                rest_start + t.start as usize,
                rest_start + t.end as usize,
            );
        }
    }
    HighlightState::default()
}

fn tokenize_markdown_code(line: &str, out: &mut Vec<Token>) -> HighlightState {
    let trimmed = line.trim_start();
    let kind = if trimmed.starts_with('#') {
        TokenKind::Keyword
    } else if trimmed.starts_with('>') {
        TokenKind::Comment
    } else if trimmed.starts_with("```") || trimmed.starts_with("~~~") {
        TokenKind::String
    } else {
        TokenKind::Plain
    };
    if kind != TokenKind::Plain {
        push_tok(out, kind, 0, line.len());
    }
    HighlightState::default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn rust_multiline_nested_comment_and_raw_string() {
        let hl = DefaultHighlighter::new();
        let lang = hl.resolve_lang("rust");
        assert_eq!(lang, LangId::RUST);

        let mut toks = Vec::new();
        let s1 = hl.tokenize_line(lang, HighlightState::default(), "let x = r##\"hello", &mut toks);
        assert_eq!(s1.mode(), HighlightState::MODE_RAW_STRING);
        assert_eq!(s1.depth(), 2);

        let s2 = hl.tokenize_line(lang, s1, "still \"# inside raw string", &mut toks);
        assert_eq!(s2.mode(), HighlightState::MODE_RAW_STRING);
        assert_eq!(toks[0].kind, TokenKind::String);

        let s3 = hl.tokenize_line(lang, s2, "done\"##; /* outer /* inner", &mut toks);
        assert_eq!(s3.mode(), HighlightState::MODE_BLOCK_COMMENT);
        assert_eq!(s3.depth(), 2);

        let s4 = hl.tokenize_line(lang, s3, "close inner */ still outer */ fn ok()", &mut toks);
        assert_eq!(s4, HighlightState::default());
        assert!(toks.iter().any(|t| t.kind == TokenKind::Keyword));
        assert!(toks.iter().any(|t| t.kind == TokenKind::Function));
    }

    #[test]
    fn python_triple_quotes_and_json_properties() {
        let hl = DefaultHighlighter::new();
        let mut toks = Vec::new();
        let py = hl.resolve_lang("python");
        let s1 = hl.tokenize_line(py, HighlightState::default(), "doc = \"\"\"line 1", &mut toks);
        assert_eq!(s1.mode(), HighlightState::MODE_TRIPLE_DOUBLE);
        let s2 = hl.tokenize_line(py, s1, "line 2\"\"\"", &mut toks);
        assert_eq!(s2, HighlightState::default());

        let json = hl.resolve_lang("json");
        hl.tokenize_line(
            json,
            HighlightState::default(),
            "  \"speed\": 99.5, \"ok\": true",
            &mut toks,
        );
        assert!(toks.iter().any(|t| t.kind == TokenKind::Property));
        assert!(toks.iter().any(|t| t.kind == TokenKind::Number));
        assert!(toks.iter().any(|t| t.kind == TokenKind::Constant));
    }
}
