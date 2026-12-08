use crate::Error;
use orgize::ast::{Headline, Keyword, Link, ListItem, OrgTable, OrgTableRow, Paragraph, Section};
use orgize::rowan::ast::AstNode;
use orgize::{Org, SyntaxElement, SyntaxKind, SyntaxNode};
use serde::Serialize;
use serde_json::{Map, Value, json};
use std::collections::BTreeMap;
use std::ops::Range;

/// JSON view of an Org document, with private source locations for edits.
#[derive(Debug, Clone, Serialize)]
#[serde(transparent)]
pub struct Document {
    /// Ordered heading tree and queryable document metadata.
    pub value: Value,
    #[serde(skip)]
    pub(crate) source: String,
    #[serde(skip)]
    pub(crate) slots: BTreeMap<String, Slot>,
    #[serde(skip)]
    pub(crate) drawers: BTreeMap<String, DrawerTarget>,
}

#[derive(Debug, Clone)]
pub(crate) struct Slot {
    pub range: Range<usize>,
    pub kind: Kind,
    pub target: String,
}

#[derive(Debug, Clone, Copy)]
pub(crate) enum Kind {
    Text,
    Checkbox,
    Cell,
}

#[derive(Debug, Clone)]
pub(crate) struct DrawerTarget {
    pub at: usize,
    pub indent: String,
    pub newline: String,
    pub existing: bool,
    pub prefix: String,
    pub terminal_newline: bool,
    pub target: String,
}

pub(crate) fn pointer(key: &str) -> String {
    key.replace('~', "~0").replace('/', "~1")
}

fn offset(n: orgize::rowan::TextSize) -> usize {
    u32::from(n) as usize
}

/// Parse an Org document without normalizing its source bytes.
pub fn parse(source: &str) -> Result<Document, Error> {
    if source.len() > 32 * 1024 * 1024 {
        return Err(Error::Document("source exceeds 32 MiB".into()));
    }
    // Delegate context-free headings and comma quoting in literal blocks to
    // Org's grammar: https://orgmode.org/manual/Literal-Examples.html
    let org = Org::parse(source);
    let mut builder = Builder {
        source,
        starts: std::iter::once(0)
            .chain(source.match_indices('\n').map(|(i, _)| i + 1))
            .collect(),
        slots: BTreeMap::new(),
        drawers: BTreeMap::new(),
    };
    let root = org.document();
    let mut value = builder.body(root.section(), "", None);
    value["title"] = Value::Null;
    value["title_line"] = Value::Null;
    let mut keywords = Vec::new();
    // Literal blocks contain raw tokens, not Keyword nodes. Traversing the
    // concrete tree therefore cannot mistake examples for document metadata.
    for keyword in root.syntax().descendants().filter_map(Keyword::cast) {
        let start = offset(keyword.start());
        let raw = keyword.raw();
        if let Some((key, _)) = raw
            .trim_start()
            .strip_prefix("#+")
            .and_then(|s| s.split_once(':'))
        {
            let span =
                builder.trimmed(start + raw.find(':').unwrap_or(0) + 1..offset(keyword.end()));
            let text = source[span.clone()].to_string();
            keywords
                .push(json!({"key":key.to_lowercase(),"value":text,"line":builder.line(start)}));
            if key.eq_ignore_ascii_case("TITLE")
                && value["title"].is_null()
                && root
                    .first_headline()
                    .is_none_or(|h| start < offset(h.start()))
            {
                value["title"] = json!(text);
                value["title_line"] = json!(builder.line(start));
                builder.slot("/title", span, Kind::Text);
            }
        }
    }
    value["keywords"] = json!(keywords);
    let mut children = Vec::new();
    let mut sections = Map::new();
    for (i, headline) in root.headlines().enumerate() {
        let path = format!("/children/{i}");
        let child = builder.heading(headline, &path, 0)?;
        let title = child["title"].as_str().unwrap_or_default();
        if !sections.contains_key(title) {
            builder.alias(&path, &format!("/sections/{}", pointer(title)));
            sections.insert(title.to_owned(), child.clone());
        }
        children.push(child);
    }
    value["children"] = json!(children);
    value["sections"] = Value::Object(sections);
    Ok(Document {
        value,
        source: source.into(),
        slots: builder.slots,
        drawers: builder.drawers,
    })
}

struct Builder<'a> {
    source: &'a str,
    starts: Vec<usize>,
    slots: BTreeMap<String, Slot>,
    drawers: BTreeMap<String, DrawerTarget>,
}

impl Builder<'_> {
    fn line(&self, at: usize) -> usize {
        self.starts.partition_point(|&i| i <= at)
    }

    fn trimmed(&self, range: Range<usize>) -> Range<usize> {
        let raw = &self.source[range.clone()];
        let start = range.start + raw.len() - raw.trim_start().len();
        start..start + raw.trim().len()
    }

    fn slot(&mut self, path: &str, range: Range<usize>, kind: Kind) {
        self.slots.insert(
            path.into(),
            Slot {
                range,
                kind,
                target: path.into(),
            },
        );
    }

    fn alias(&mut self, from: &str, to: &str) {
        let prefix = format!("{from}/");
        let slots = self
            .slots
            .range(prefix.clone()..)
            .take_while(|(k, _)| k.starts_with(&prefix))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>();
        for (key, value) in slots {
            if let Some(suffix) = key.strip_prefix(from) {
                self.slots.insert(format!("{to}{suffix}"), value);
            }
        }
        let drawers = self
            .drawers
            .range(prefix.clone()..)
            .take_while(|(k, _)| k.starts_with(&prefix))
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect::<Vec<_>>();
        for (key, value) in drawers {
            if let Some(suffix) = key.strip_prefix(from) {
                self.drawers.insert(format!("{to}{suffix}"), value);
            }
        }
    }

    fn line_end(&self, at: usize) -> usize {
        self.source[at..]
            .find(['\r', '\n'])
            .map_or(self.source.len(), |i| at + i)
    }

    fn heading(&mut self, h: Headline, path: &str, depth: usize) -> Result<Value, Error> {
        if depth > 128 {
            return Err(Error::Document("heading nesting exceeds 128 levels".into()));
        }
        let start = offset(h.start());
        let header_end = self.line_end(start);
        let after_header = self.source[header_end..]
            .find('\n')
            .map_or(header_end, |i| header_end + i + 1);
        let direct_end = h
            .headlines()
            .next()
            .map_or(offset(h.end()), |child| offset(child.start()));
        let newline = if self.source[start..after_header].ends_with("\r\n") {
            "\r\n"
        } else {
            "\n"
        };
        let mut props = Map::new();
        let mut property_lines = Map::new();
        let mut property_order = Vec::new();
        let mut stray = Vec::new();
        let mut drawer = None;
        let mut drawer_start = None;
        let mut drawer_closed = true;
        let mut indent = String::new();
        let mut in_drawer = false;
        // Org places a drawer after an optional planning line. Let the CST
        // locate valid metadata; raw scanning preserves malformed-drawer lines
        // for validation without reimplementing the planning grammar.
        let metadata_start = h
            .properties()
            .map(|p| self.starts[self.line(offset(p.start())) - 1])
            .or_else(|| h.planning().map(|p| offset(p.end())))
            .unwrap_or(after_header);
        let mut at = metadata_start;
        for raw in self.source[metadata_start..direct_end].split_inclusive('\n') {
            let text = raw.trim();
            if !in_drawer {
                if text.is_empty() {
                    at += raw.len();
                    continue;
                }
                if !text.eq_ignore_ascii_case(":PROPERTIES:") {
                    break;
                }
                in_drawer = true;
                drawer_closed = false;
                drawer_start = Some(at);
                indent = raw[..raw.len() - raw.trim_start().len()].into();
            } else if text.eq_ignore_ascii_case(":END:") {
                drawer = Some(drawer_start.unwrap_or(at)..at + raw.len());
                self.drawers.insert(
                    format!("{path}/properties"),
                    DrawerTarget {
                        at,
                        indent: indent.clone(),
                        newline: newline.into(),
                        existing: true,
                        prefix: String::new(),
                        terminal_newline: true,
                        target: format!("{path}/properties"),
                    },
                );
                drawer_closed = true;
                break;
            } else if let Some(rest) = text.strip_prefix(':') {
                if let Some((key, _)) = rest
                    .split_once(':')
                    .filter(|(key, _)| !key.is_empty() && !key.chars().any(char::is_whitespace))
                {
                    let colon = raw.find(':').unwrap_or(0) + 1 + key.len();
                    let key = key.to_lowercase();
                    let span =
                        self.trimmed(at + colon + 1..at + raw.trim_end_matches(['\r', '\n']).len());
                    props.insert(key.clone(), json!(&self.source[span.clone()]));
                    property_lines.insert(key.clone(), json!(self.line(at)));
                    property_order.push(key.clone());
                    self.slot(
                        &format!("{path}/properties/{}", pointer(&key)),
                        span,
                        Kind::Text,
                    );
                } else {
                    stray.push(json!({"line":self.line(at),"text":text}));
                }
            } else {
                stray.push(json!({"line":self.line(at),"text":text}));
            }
            at += raw.len();
        }
        if !drawer_closed {
            drawer = drawer_start.map(|s| s..direct_end);
        }
        if drawer_start.is_none() {
            let insertion = h.planning().map_or(after_header, |p| offset(p.end()));
            let has_newline = self.source[..insertion].ends_with('\n');
            self.drawers.insert(
                format!("{path}/properties"),
                DrawerTarget {
                    at: insertion,
                    indent,
                    newline: newline.into(),
                    existing: false,
                    prefix: if !has_newline {
                        newline.into()
                    } else {
                        String::new()
                    },
                    terminal_newline: has_newline,
                    target: format!("{path}/properties"),
                },
            );
        }
        let mut value = self.body(h.section(), path, drawer);
        let title_raw = h.title_raw();
        let title = title_raw.trim();
        let title_node = h
            .syntax()
            .children()
            .find(|n| n.kind() == SyntaxKind::HEADLINE_TITLE);
        value["title_plain"] = json!(title_node.as_ref().map(plain).unwrap_or_default().trim());
        if let Some(n) = title_node {
            let span = self.trimmed(offset(n.text_range().start())..offset(n.text_range().end()));
            self.slot(&format!("{path}/title"), span, Kind::Text);
        }
        value["title"] = json!(title);
        value["level"] = json!(h.level());
        value["line"] = json!(self.line(start));
        value["start"] = json!(start);
        value["end"] = json!(offset(h.end()));
        value["properties"] = Value::Object(props);
        value["property_lines"] = Value::Object(property_lines);
        value["property_order"] = json!(property_order);
        value["drawer_stray_lines"] = json!(stray);
        value["drawer_closed"] = json!(drawer_closed);
        value["drawer_line"] = json!(drawer_start.map(|at| self.line(at)));
        let children = h
            .headlines()
            .enumerate()
            .map(|(i, h)| self.heading(h, &format!("{path}/children/{i}"), depth + 1))
            .collect::<Result<Vec<_>, _>>()?;
        value["children"] = json!(children);
        Ok(value)
    }

    fn body(&mut self, section: Option<Section>, path: &str, skip: Option<Range<usize>>) -> Value {
        let Some(section) = section else {
            return json!({"content":[],"items":[],"tables":[],"paragraphs":[]});
        };
        // Direct children establish ownership: nested lists, drawers, blocks,
        // and descendant headings cannot leak prose into the body's projection.
        let paragraphs = section
            .syntax()
            .children()
            .filter_map(Paragraph::cast)
            .filter_map(|p| {
                let range = paragraph_range(&p)?;
                if skip
                    .as_ref()
                    .is_some_and(|r| r.start < range.end && range.start < r.end)
                {
                    return None;
                }
                Some(json!({
                    "text": &self.source[range.clone()],
                    "plain": plain_range(p.syntax(), &range),
                    "line": self.line(range.start),
                    "start": range.start,
                    "end": range.end,
                }))
            })
            .collect::<Vec<_>>();
        let mut content = Vec::new();
        let mut at = offset(section.start());
        for raw in self.source[offset(section.start())..offset(section.end())].split_inclusive('\n')
        {
            if !skip.as_ref().is_some_and(|r| r.contains(&at)) {
                content
                    .push(json!({"text":raw.trim_end_matches(['\r','\n']),"line":self.line(at)}));
            }
            at += raw.len();
        }
        let items = section
            .syntax()
            .descendants()
            .filter_map(ListItem::cast)
            .enumerate()
            .map(|(i, item)| self.item(item, &format!("{path}/items/{i}")))
            .collect::<Vec<_>>();
        let mut tables = Vec::new();
        for (i, table) in section
            .syntax()
            .descendants()
            .filter_map(OrgTable::cast)
            .enumerate()
        {
            let mut rows = Vec::new();
            for row in table
                .syntax()
                .children()
                .filter_map(OrgTableRow::cast)
                .filter(|r| r.is_standard())
            {
                let row_index = rows.len();
                let mut cells = Vec::new();
                // orgize omits empty cell nodes, but retains every concrete pipe.
                // Delimiter gaps preserve column count and zero-length edit slots.
                let pipes = row
                    .syntax()
                    .children_with_tokens()
                    .filter(|e| e.kind() == SyntaxKind::PIPE)
                    .map(|e| offset(e.text_range().start()))
                    .collect::<Vec<_>>();
                let end = self.line_end(offset(row.start()));
                for (column, &pipe) in pipes.iter().enumerate() {
                    let next = pipes.get(column + 1).copied().unwrap_or(end);
                    if column > 0
                        && column + 1 == pipes.len()
                        && self.source[pipe + 1..end].trim().is_empty()
                    {
                        break;
                    }
                    let span = self.trimmed(pipe + 1..next);
                    cells.push(json!(&self.source[span.clone()]));
                    self.slot(
                        &format!("{path}/tables/{i}/{row_index}/cells/{column}"),
                        span,
                        Kind::Cell,
                    );
                }
                rows.push(json!({"line":self.line(offset(row.start())),"cells":cells}));
            }
            tables.push(json!(rows));
        }
        json!({"content":content,"items":items,"tables":tables,"paragraphs":paragraphs})
    }

    fn item(&mut self, item: ListItem, path: &str) -> Value {
        let start = offset(item.start());
        let end = self.line_end(start);
        let paragraphs = item
            .syntax()
            .descendants()
            .filter_map(Paragraph::cast)
            .filter(|p| nearest_item(p.syntax()).as_ref() == Some(item.syntax()))
            .collect::<Vec<_>>();
        // The first element after the bullet, counter, and checkbox: orgize's
        // description tag when it found one, otherwise the item contents.
        let lead = item
            .syntax()
            .children()
            .find(|n| {
                matches!(
                    n.kind(),
                    SyntaxKind::LIST_ITEM_TAG | SyntaxKind::LIST_ITEM_CONTENT
                )
            })
            .map(|n| offset(n.text_range().start()));
        // orgize recognizes the normalized states itself. Support lowercase
        // completed input only at its concrete item-prefix boundary, after the
        // bullet and optional counter, without rewriting any source bytes.
        let lower = item
            .checkbox()
            .is_none()
            .then(|| lead.filter(|&at| at <= end && self.source[at..end].starts_with("[x]")))
            .flatten();
        let content_start = lower.map(|at| {
            let after = at + 3;
            after + self.source[after..end].len() - self.source[after..end].trim_start().len()
        });
        // Org's grammar, not orgize's, decides whether the first line carries a
        // description tag. orgize 0.10.0-alpha.10 takes the text before the
        // line's first colon as a tag whenever that colon starts a `::`, so it
        // splits ordinary text such as `A::B` or `std::io::Error`. Org syntax
        // (https://orgmode.org/worg/org-syntax.html#Items) makes the tag the
        // text up to the last ` :: ` on the line: whitespace must precede the
        // `::` and whitespace or the end of the line must follow it. Only
        // unordered items are description items, as in orgize. Every view
        // derived below (raw text, display text, fields, and edit spans) uses
        // this one boundary, so queries, schema inputs, and mutations agree.
        let body_start = lead.unwrap_or(end).min(end).max(content_start.unwrap_or(0));
        let tag = (!item.bullet().starts_with(|c: char| c.is_ascii_digit()))
            .then(|| description_separator(&self.source[body_start..end]))
            .flatten()
            .map(|(tag_end, text)| {
                (
                    self.trimmed(body_start..body_start + tag_end),
                    body_start + text,
                )
            });
        let parsed_start = paragraphs
            .first()
            .map_or(end, |p| offset(p.start()).min(end))
            .max(content_start.unwrap_or(0));
        let orgize_tagged = item
            .syntax()
            .children()
            .any(|n| n.kind() == SyntaxKind::LIST_ITEM_TAG);
        // When both grammars agree, orgize's paragraphs already start where the
        // item text starts. Otherwise the first-line prose must be realigned.
        let realigned = match &tag {
            None => orgize_tagged,
            Some((_, text)) => !orgize_tagged || *text != parsed_start,
        };
        let text_start = match &tag {
            _ if !realigned => parsed_start,
            Some((_, text)) => *text,
            None => body_start,
        };
        let span = self.trimmed(text_start..end);
        let text = self.source[span.clone()].to_string();
        self.slot(&format!("{path}/text"), span, Kind::Text);
        let checkbox = item
            .checkbox()
            .map(|t| {
                self.slot(
                    &format!("{path}/checkbox"),
                    offset(t.text_range().start())..offset(t.text_range().end()),
                    Kind::Checkbox,
                );
                t.to_string()
            })
            .or_else(|| {
                lower.map(|at| {
                    self.slot(&format!("{path}/checkbox"), at + 1..at + 2, Kind::Checkbox);
                    "X".into()
                })
            });
        // Each owned prose region pairs its rendered display text with the
        // source bytes scanned for description fields. A realigned first line
        // replaces orgize's first paragraph, which began at the wrong offset.
        let mut owned = paragraphs.iter().peekable();
        let mut rendered = Vec::new();
        let mut regions = Vec::new();
        if realigned {
            let mut prose_end = end;
            let mut region_end = end;
            // Consume orgize's paragraphs that hold the first line's prose.
            // After a tag that consumed the whole line, orgize records the
            // line break as an empty paragraph and starts a new one on the
            // next line, which Org reads as the same paragraph.
            while let Some(p) = owned.next_if(|p| {
                let at = offset(p.start());
                at <= end
                    || (prose_end == end
                        && matches!(
                            self.source[end..at].trim_matches([' ', '\t']),
                            "\n" | "\r\n"
                        ))
            }) {
                if let Some(range) = paragraph_range(p) {
                    prose_end = prose_end.max(range.end);
                }
                region_end = region_end.max(offset(p.end()));
            }
            rendered.push(item_prose_plain(&self.source[text_start..prose_end]));
            regions.push(text_start..region_end);
        }
        for p in owned {
            let floor = content_start.unwrap_or(0);
            if let Some(mut range) = paragraph_range(p) {
                range.start = range.start.max(floor);
                rendered.push(plain_range(p.syntax(), &range));
            }
            regions.push(offset(p.start()).max(floor)..offset(p.end()));
        }
        let text_plain = rendered
            .iter()
            .map(|rendered| {
                // The join supplies the paragraph boundary. Retain all other
                // whitespace, including indentation of later paragraphs.
                rendered
                    .strip_suffix("\r\n")
                    .or_else(|| rendered.strip_suffix('\n'))
                    .or_else(|| rendered.strip_suffix('\r'))
                    .unwrap_or(rendered)
            })
            .collect::<Vec<_>>()
            .join("\n\n")
            .trim()
            .to_string();
        let mut fields = Map::new();
        let mut lines = Map::new();
        let mut spans: BTreeMap<String, Range<usize>> = BTreeMap::new();
        let mut previous: Option<String> = None;
        let field_indent = text_start.saturating_sub(self.starts[self.line(text_start) - 1]);
        for region in regions {
            let mut at = region.start;
            for raw in self.source[region].split_inclusive('\n') {
                let trimmed = raw.trim();
                let indent =
                    at - self.starts[self.line(at) - 1] + raw.len() - raw.trim_start().len();
                let pair = trimmed
                    .split_once(" :: ")
                    .or_else(|| trimmed.split_once(':'));
                // A bare `::` is never a separator: `name::value` is ordinary
                // text, just as it is never an Org description tag.
                if let Some((key, _)) = pair.filter(|(key, value)| {
                    !key.is_empty()
                        && key
                            .chars()
                            .all(|c| c.is_ascii_alphanumeric() || "_-".contains(c))
                        && (trimmed.contains(" :: ") || !value.starts_with(':'))
                        && indent == field_indent
                }) {
                    let separator = if trimmed.contains(" :: ") {
                        " :: "
                    } else {
                        ":"
                    };
                    let local = raw.find(separator).unwrap_or(0) + separator.len();
                    let span =
                        self.trimmed(at + local..at + raw.trim_end_matches(['\r', '\n']).len());
                    fields.insert(key.into(), json!(&self.source[span.clone()]));
                    lines.insert(key.into(), json!(self.line(at)));
                    spans.insert(key.into(), span);
                    previous = Some(key.into());
                } else if !trimmed.is_empty()
                    && indent > field_indent
                    && let Some(key) = &previous
                    && let Some(value) = fields.get_mut(key)
                {
                    *value = json!(format!("{}\n{trimmed}", value.as_str().unwrap_or_default()));
                    spans.remove(key);
                }
                at += raw.len();
            }
        }
        for (key, span) in spans {
            self.slot(
                &format!("{path}/fields/{}", pointer(&key)),
                span,
                Kind::Text,
            );
        }
        if let Some((tag_span, _)) = tag {
            let tag = self.source[tag_span].to_string();
            fields.insert(tag.clone(), json!(text));
            lines.insert(tag.clone(), json!(self.line(text_start)));
            self.slot(
                &format!("{path}/fields/{}", pointer(&tag)),
                self.trimmed(text_start..end),
                Kind::Text,
            );
        }
        json!({"line":self.line(start),"indent":item.indent(),"text":text,"text_plain":text_plain,"checkbox":checkbox,"fields":fields,"field_lines":lines})
    }
}

/// Locate the Org description-tag separator on an item's first line, after its
/// bullet, counter, and checkbox. Returns the tag's end and the description's
/// start, both relative to `line`.
///
/// Org syntax (https://orgmode.org/worg/org-syntax.html#Items) defines the tag
/// as the text up to the last ` :: ` on the line; Org's item pattern also
/// accepts a `::` that ends the line (`term ::`). Whitespace means a space or a
/// tab. A `::` touching other text on either side is ordinary item text.
fn description_separator(line: &str) -> Option<(usize, usize)> {
    let bytes = line.as_bytes();
    let blank = |c: &u8| matches!(c, b' ' | b'\t');
    // Non-overlapping matches suffice: a valid `::` is preceded by whitespace,
    // so it can never begin inside an earlier match.
    let at = line
        .match_indices("::")
        .map(|(i, _)| i)
        .filter(|&i| {
            i > 0
                && blank(&bytes[i - 1])
                && bytes.get(i + 2).is_none_or(blank)
                && !line[..i].trim().is_empty()
        })
        .last()?;
    let after = &line[at + 2..];
    Some((at, line.len() - after.trim_start_matches([' ', '\t']).len()))
}

/// Render `text` as Org renders the first paragraph of an item's contents.
///
/// When orgize cut a false description tag out of an item's first line, its
/// inline objects were parsed from the wrong starting offset, so markup that
/// spans the false separator (`=X::Y=`) is split. Rendering reparses only the
/// owned prose behind an ordered bullet with a counter and a checkbox: Org
/// never gives ordered items a tag, and the counter and checkbox consume any
/// leading `[@n]` or `[ ]` text, so the prose is parsed exactly as item
/// contents. The source document itself is never rewritten.
fn item_prose_plain(text: &str) -> String {
    const PREFIX: &str = "1. [@1] [ ] ";
    // Leading whitespace, including the line break left by a tag that ends its
    // line, belongs to no prose. Item text renders trimmed at its outer edges.
    let source = format!("{PREFIX}{}", text.trim_start());
    let org = Org::parse(&source);
    org.document()
        .syntax()
        .descendants()
        .find_map(Paragraph::cast)
        .and_then(|p| {
            let range = paragraph_range(&p)?;
            Some(plain_range(
                p.syntax(),
                &(range.start.max(PREFIX.len())..range.end),
            ))
        })
        .unwrap_or_default()
}

// Paragraph CST nodes also contain affiliated keywords and post-blank tokens;
// neither belongs to the original prose span or its inline display projection.
fn paragraph_range(p: &Paragraph) -> Option<Range<usize>> {
    let mut elements = p.syntax().children_with_tokens().filter(|e| {
        !matches!(
            e.kind(),
            SyntaxKind::BLANK_LINE | SyntaxKind::AFFILIATED_KEYWORD
        )
    });
    let first = elements.next()?;
    let end = elements
        .last()
        .map_or(first.text_range().end(), |e| e.text_range().end());
    Some(offset(first.text_range().start())..offset(end))
}

fn plain(node: &SyntaxNode) -> String {
    plain_range(
        node,
        &(offset(node.text_range().start())..offset(node.text_range().end())),
    )
}

fn plain_range(node: &SyntaxNode, range: &Range<usize>) -> String {
    node.children_with_tokens()
        .map(|e| plain_element(e, range))
        .collect()
}

fn plain_element(element: SyntaxElement, range: &Range<usize>) -> String {
    let bounds = element.text_range();
    let start = offset(bounds.start()).max(range.start);
    let end = offset(bounds.end()).min(range.end);
    if start >= end {
        return String::new();
    }
    let Some(node) = element.as_node() else {
        return element.to_string()[start - offset(bounds.start())..end - offset(bounds.start())]
            .into();
    };
    match node.kind() {
        SyntaxKind::LINK => {
            let link = Link::cast(node.clone()).expect("LINK node");
            if link.has_description() {
                link.description()
                    .map(|e| plain_element(e, range))
                    .collect()
            } else {
                link.path().to_string()
            }
        }
        SyntaxKind::BOLD
        | SyntaxKind::ITALIC
        | SyntaxKind::UNDERLINE
        | SyntaxKind::STRIKE
        | SyntaxKind::CODE
        | SyntaxKind::VERBATIM => {
            let mut children = node.children_with_tokens().collect::<Vec<_>>();
            children.pop();
            children
                .into_iter()
                .skip(1)
                .map(|e| plain_element(e, range))
                .collect()
        }
        _ => plain_range(node, range),
    }
}

fn nearest_item(node: &SyntaxNode) -> Option<SyntaxNode> {
    node.ancestors()
        .skip(1)
        .find(|n| n.kind() == SyntaxKind::LIST_ITEM)
}
