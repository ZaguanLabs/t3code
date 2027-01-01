use alloc::string::String;
use alloc::vec::Vec;
use core::ops::Range;

/// Monotonic, stable identifier for a block within a document/session.
#[derive(Copy, Clone, Eq, PartialEq, Ord, PartialOrd, Hash, Debug, Default)]
pub struct BlockId(pub u32);

/// Byte span into the document source buffer (`start..end`).
#[repr(C)]
#[derive(Copy, Clone, Eq, PartialEq, Hash, Debug, Default)]
pub struct Span {
    pub start: u32,
    pub end: u32,
}

impl Span {
    #[inline]
    pub const fn new(start: u32, end: u32) -> Self {
        Self { start, end }
    }

    #[inline]
    pub const fn len(self) -> usize {
        (self.end - self.start) as usize
    }

    #[inline]
    pub const fn is_empty(self) -> bool {
        self.start == self.end
    }

    #[inline]
    pub fn slice<'a>(self, src: &'a str) -> &'a str {
        &src[self.start as usize..self.end as usize]
    }
}

/// Lifecycle state of a block in a streaming session.
#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum BlockState {
    Open = 0,
    Provisional = 1,
    Lookahead = 2,
    Sealed = 3,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum BlockKind {
    Paragraph = 0,
    Heading = 1,
    ThematicBreak = 2,
    FencedCode = 3,
    IndentedCode = 4,
    HtmlBlock = 5,
    BlockQuote = 6,
    List = 7,
    ListItem = 8,
    Table = 9,
    MathBlock = 10,
    Alert = 11,
    SemanticBlock = 12,
    FootnoteDef = 13,
    LinkRefDef = 14,
    Directive = 15,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum ListKind {
    Bullet = 0,
    Ordered = 1,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum Alignment {
    None = 0,
    Left = 1,
    Center = 2,
    Right = 3,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum AlertKind {
    Note = 0,
    Tip = 1,
    Important = 2,
    Warning = 3,
    Caution = 4,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum FenceKind {
    Code = 0,
    Diagram = 1,
}

#[repr(u8)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub enum NodeKind {
    Text = 0,
    RawText = 1,
    SoftBreak = 2,
    HardBreak = 3,
    Emph = 4,
    Strong = 5,
    Strikethrough = 6,
    CodeSpan = 7,
    Link = 8,
    Image = 9,
    HtmlInline = 10,
    InlineMath = 11,
    DisplayMath = 12,
    Citation = 13,
    FootnoteRef = 14,
    TaskMarker = 15,
    // Block-level container/leaf nodes when serialized in a unified node stream
    Heading = 16,
    Paragraph = 17,
    BlockQuote = 18,
    List = 19,
    ListItem = 20,
    CodeBlock = 21,
    ThematicBreak = 22,
    HtmlBlock = 23,
    Table = 24,
    TableHead = 25,
    TableBody = 26,
    TableRow = 27,
    TableCell = 28,
    Alert = 29,
    SemanticBlock = 30,
    FootnoteDef = 31,
}

#[derive(Copy, Clone, Eq, PartialEq, Debug, Default)]
pub struct NodeFlags(pub u8);

impl NodeFlags {
    pub const NONE: Self = Self(0);
    pub const PROVISIONAL: Self = Self(1 << 0);
    pub const ESCAPED: Self = Self(1 << 1);
    pub const AUTOLINK: Self = Self(1 << 2);
    pub const CHECKED: Self = Self(1 << 3);
    pub const SAFE_URL: Self = Self(1 << 4);
    pub const TIGHT_LIST: Self = Self(1 << 5);
    pub const TABLE_HEADER: Self = Self(1 << 6);

    #[inline]
    pub const fn contains(self, other: Self) -> bool {
        (self.0 & other.0) == other.0
    }
}

/// Compact 16-byte flat IR node.
#[repr(C)]
#[derive(Copy, Clone, Eq, PartialEq, Debug)]
pub struct Node {
    pub kind: NodeKind,
    pub flags: NodeFlags,
    pub aux: u16,
    pub span: Span,
    pub next_sibling: u32,
}

const _: () = assert!(core::mem::size_of::<Node>() == 16);

#[derive(Clone, Debug)]
pub struct LinkMeta {
    pub url: String,
    pub title: Option<String>,
    pub blocked: bool,
}

#[derive(Clone, Debug)]
pub struct FenceMeta {
    pub info: String,
    pub lang: String,
    pub title: Option<String>,
    pub highlight_lines: Vec<(u32, u32)>,
    pub kind: FenceKind,
    pub show_line_numbers: bool,
}

#[derive(Clone, Debug)]
pub struct CodeLineRecord {
    pub span: Span,
    pub end_highlight_state: u64,
}

#[derive(Clone, Debug)]
pub struct TableMeta {
    pub alignments: Vec<Alignment>,
    pub col_count: u16,
}

#[derive(Clone, Debug)]
pub struct SemanticMeta {
    pub tag_name: String,
    pub attrs: Vec<(String, String)>,
}

#[derive(Clone, Debug, Default)]
pub struct AuxTables {
    pub links: Vec<LinkMeta>,
    pub fences: Vec<FenceMeta>,
    pub tables: Vec<TableMeta>,
    pub semantics: Vec<SemanticMeta>,
    pub strings: Vec<String>,
}

#[derive(Clone, Debug)]
pub struct BlockRecord {
    pub id: BlockId,
    pub revision: u32,
    pub kind: BlockKind,
    pub state: BlockState,
    pub byte_span: Span,
    pub nodes: Range<u32>,
    pub in_frontier: bool,
}

#[derive(Clone, Debug, Default)]
pub struct Document {
    pub source: String,
    pub blocks: Vec<BlockRecord>,
    pub sealed_nodes: Vec<Node>,
    pub frontier_nodes: Vec<Node>,
    pub aux: AuxTables,
}
