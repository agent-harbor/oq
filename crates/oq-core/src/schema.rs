use crate::expression::{Input, Prelude, Program};
use crate::{Error, parse};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::BTreeSet;

/// Severity of a schema diagnostic.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum Severity {
    /// A violation that fails validation.
    #[default]
    Error,
    /// Advisory feedback that does not fail validation.
    Warning,
}

/// Stable, source-located feedback from one declarative schema rule.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Diagnostic {
    /// Schema-defined identifier.
    pub rule_id: String,
    /// Failure or advisory.
    pub severity: Severity,
    /// One-based source line, or absent for whole-document failures.
    pub line: Option<usize>,
    /// Schema-defined, optionally computed text.
    pub message: String,
}

/// Ordered diagnostics and the selected document mode.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Validation {
    /// First matching declared mode, if the schema declares modes.
    pub mode: Option<String>,
    /// Rule and selection order is retained.
    pub diagnostics: Vec<Diagnostic>,
}

impl Validation {
    /// Whether every diagnostic is advisory.
    pub fn is_valid(&self) -> bool {
        self.diagnostics
            .iter()
            .all(|d| d.severity != Severity::Error)
    }
}

/// Validated, application-independent TOML schema.
///
/// Loading compiles every jq program once, including programs of rules that
/// only apply in inactive modes. [`Schema::validate`] reuses those compiled
/// programs for every document and selected node, so one loaded schema can
/// validate many documents without compiling again. Clones share the compiled
/// programs.
#[derive(Debug, Clone, Deserialize)]
#[serde(try_from = "RawSchema")]
pub struct Schema {
    modes: Vec<CompiledMode>,
    rules: Vec<CompiledRule>,
}

// A schema is shared freely between threads and cloned by consumers. Keep the
// auto traits it had before it held compiled programs.
const _: fn() = || {
    fn assert<
        T: Send + Sync + Clone + std::fmt::Debug + std::panic::UnwindSafe + std::panic::RefUnwindSafe,
    >() {
    }
    assert::<Schema>();
};

// Only this private DTO can temporarily hold unchecked input. Both the public
// Serde implementation and from_toml cross the same validated conversion.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct RawSchema {
    version: u32,
    #[serde(default)]
    modes: Vec<Mode>,
    #[serde(default)]
    rules: Vec<Rule>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Mode {
    name: String,
    when: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct Rule {
    id: String,
    #[serde(default = "identity")]
    select: String,
    #[serde(rename = "assert")]
    assertion: String,
    message: String,
    message_query: Option<String>,
    #[serde(default = "line_query")]
    line: String,
    #[serde(default)]
    severity: Severity,
    #[serde(default)]
    modes: Vec<String>,
    #[serde(default)]
    min_matches: usize,
}

#[derive(Debug, Clone)]
struct CompiledMode {
    mode: Mode,
    when: Program,
}

#[derive(Debug, Clone)]
struct CompiledRule {
    rule: Rule,
    select: Program,
    assertion: Program,
    line: Program,
    message_query: Option<Program>,
}

fn identity() -> String {
    ".".into()
}
fn line_query() -> String {
    ".line // null".into()
}

impl Schema {
    /// Decode TOML and validate every rule, including inactive modes.
    pub fn from_toml(source: &str) -> Result<Self, Error> {
        let raw: RawSchema = toml::from_str(source).map_err(|e| Error::Schema(e.to_string()))?;
        Self::try_from(raw)
    }

    /// Validate source using only the schema's predicates and diagnostics.
    pub fn validate(&self, source: &str) -> Result<Validation, Error> {
        let document = parse(source)?;
        // Every mode and selector reads the whole document. Convert it for jaq
        // once, when the first of them runs, instead of once per program.
        let mut whole = LazyInput::new(&document.value);
        let mut mode = None;
        for candidate in &self.modes {
            if boolean(&candidate.when, &candidate.mode.when, whole.get()?)? {
                mode = Some(candidate.mode.name.clone());
                break;
            }
        }
        let mut diagnostics = Vec::new();
        if mode.is_none() && !self.modes.is_empty() {
            diagnostics.push(Diagnostic {
                rule_id: "oq.schema.mode".into(),
                severity: Severity::Error,
                line: Some(1),
                message: "No schema document mode matches".into(),
            });
            return Ok(Validation { mode, diagnostics });
        }
        for compiled in &self.rules {
            let rule = &compiled.rule;
            if !rule.modes.is_empty() && !mode.as_ref().is_some_and(|m| rule.modes.contains(m)) {
                continue;
            }
            let selected = compiled.select.run_input(whole.get()?)?;
            if selected.len() < rule.min_matches {
                diagnostics.push(Diagnostic {
                    rule_id: rule.id.clone(),
                    severity: rule.severity,
                    line: None,
                    message: rule.message.clone(),
                });
            }
            for node in selected {
                // The assertion, line, and message programs share one
                // conversion of the node; the assertion always runs first.
                let mut node = LazyInput::new(&node);
                if single_result(compiled.assertion.run_input(node.get()?)?)?
                    .as_bool()
                    .ok_or_else(|| {
                        Error::Schema(format!("rule {} predicate must emit one boolean", rule.id))
                    })?
                {
                    continue;
                }
                let line = single_result(compiled.line.run_input(node.get()?)?)?;
                let line = if line.is_null() {
                    None
                } else {
                    Some(
                        line.as_u64()
                            .and_then(|n| usize::try_from(n).ok())
                            .filter(|&n| n > 0)
                            .ok_or_else(|| {
                                Error::Schema(format!(
                                    "rule {} line must be a positive integer or null",
                                    rule.id
                                ))
                            })?,
                    )
                };
                let message = match &compiled.message_query {
                    Some(program) => single_result(program.run_input(node.get()?)?)?
                        .as_str()
                        .map(str::to_owned)
                        .ok_or_else(|| {
                            Error::Schema(format!(
                                "rule {} message_query must return a string",
                                rule.id
                            ))
                        })?,
                    None => rule.message.clone(),
                };
                diagnostics.push(Diagnostic {
                    rule_id: rule.id.clone(),
                    severity: rule.severity,
                    line,
                    message,
                });
            }
        }
        Ok(Validation { mode, diagnostics })
    }
}

impl TryFrom<RawSchema> for Schema {
    type Error = Error;

    // Checks run in declaration order and stop at the first failure. Compiling
    // each program here both validates its syntax and produces the program
    // that every later validation reuses. All programs share one parse of the
    // jq prelude.
    fn try_from(raw: RawSchema) -> Result<Self, Self::Error> {
        if raw.version != 1 {
            return Err(Error::Schema("only schema version 1 is supported".into()));
        }
        let prelude = Prelude::new();
        let mut names = BTreeSet::new();
        let mut modes = Vec::with_capacity(raw.modes.len());
        for mode in raw.modes {
            if mode.name.trim().is_empty() || !names.insert(mode.name.clone()) {
                return Err(Error::Schema(
                    "mode names must be nonempty and unique".into(),
                ));
            }
            let when = Program::compile_with(&prelude, &mode.when)
                .map_err(|e| Error::Schema(format!("mode {}: {e}", mode.name)))?;
            modes.push(CompiledMode { mode, when });
        }
        let mut ids = BTreeSet::new();
        let mut rules = Vec::with_capacity(raw.rules.len());
        for rule in raw.rules {
            if rule.id.trim().is_empty()
                || rule.message.trim().is_empty()
                || !ids.insert(rule.id.clone())
            {
                return Err(Error::Schema(
                    "rule ids must be unique and nonempty; messages must be nonempty".into(),
                ));
            }
            if rule.modes.iter().any(|m| !names.contains(m)) {
                return Err(Error::Schema(format!(
                    "rule {} references an unknown mode",
                    rule.id
                )));
            }
            let compile = |code: &str| {
                Program::compile_with(&prelude, code)
                    .map_err(|e| Error::Schema(format!("rule {}: {e}", rule.id)))
            };
            let select = compile(&rule.select)?;
            let assertion = compile(&rule.assertion)?;
            let line = compile(&rule.line)?;
            let message_query = rule.message_query.as_deref().map(compile).transpose()?;
            rules.push(CompiledRule {
                select,
                assertion,
                line,
                message_query,
                rule,
            });
        }
        Ok(Self { modes, rules })
    }
}

fn single_result(values: Vec<Value>) -> Result<Value, Error> {
    let [value] = values.as_slice() else {
        return Err(Error::Schema(
            "expression must emit exactly one value".into(),
        ));
    };
    Ok(value.clone())
}

fn boolean(program: &Program, code: &str, input: &Input) -> Result<bool, Error> {
    single_result(program.run_input(input)?)?
        .as_bool()
        .ok_or_else(|| Error::Schema(format!("predicate must emit one boolean: {code}")))
}

/// A program input converted on first use and then shared.
///
/// Converting lazily keeps the order of observable failures unchanged: a
/// value is converted exactly when the first program that reads it runs, as
/// it was when every program converted its own input.
struct LazyInput<'a> {
    value: &'a Value,
    input: Option<Input>,
}

impl<'a> LazyInput<'a> {
    fn new(value: &'a Value) -> Self {
        Self { value, input: None }
    }

    fn get(&mut self) -> Result<&Input, Error> {
        if self.input.is_none() {
            self.input = Some(Input::new(self.value)?);
        }
        Ok(self.input.as_ref().expect("the input was converted above"))
    }
}

/// Load a TOML schema and validate an Org source string.
pub fn validate(source: &str, schema_toml: &str) -> Result<Validation, Error> {
    Schema::from_toml(schema_toml)?.validate(source)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::expression::COMPILATIONS;

    fn compilations() -> usize {
        COMPILATIONS.with(std::cell::Cell::get)
    }

    // Counts the programs a schema declares straight from its TOML, apart from
    // the loader: one per mode, three per rule (select, assert, and line, which
    // default when omitted), and one per message_query.
    fn declared_programs(toml_source: &str) -> usize {
        let value: toml::Value = toml::from_str(toml_source).unwrap();
        let count = |key: &str| {
            value
                .get(key)
                .and_then(toml::Value::as_array)
                .map_or(0, Vec::len)
        };
        let queries = value
            .get("rules")
            .and_then(toml::Value::as_array)
            .map_or(0, |rules| {
                rules
                    .iter()
                    .filter(|rule| rule.get("message_query").is_some())
                    .count()
            });
        count("modes") + 3 * count("rules") + queries
    }

    #[test]
    fn schema_programs_compile_once_at_load_and_are_reused_by_every_validation() {
        let fixtures = [
            include_str!("../../../tests/fixtures/inline.org"),
            include_str!("../../../tests/fixtures/wiki.org"),
            include_str!("../../../tests/fixtures/split.org"),
            include_str!("../../../tests/fixtures/refinement.org"),
            include_str!("../../../tests/fixtures/rich.org"),
            "#+TITLE: Wrong\n* Work\n** A1: First\n:PROPERTIES:\n:state: broken\n:END:\n",
        ];
        for toml_source in [
            include_str!("../../../tests/fixtures/shapes.schema.toml"),
            include_str!("../../../tests/fixtures/journal.schema.toml"),
        ] {
            let declared = declared_programs(toml_source);
            assert!(declared > 0);
            let start = compilations();
            let schema = Schema::from_toml(toml_source).unwrap();
            assert_eq!(compilations() - start, declared);
            let clone = schema.clone();
            let mut diagnostics = 0;
            for _ in 0..10 {
                for source in fixtures {
                    diagnostics += schema.validate(source).unwrap().diagnostics.len();
                    diagnostics += clone.validate(source).unwrap().diagnostics.len();
                }
            }
            assert!(diagnostics > 0, "the fixtures must exercise failing rules");
            assert_eq!(
                compilations() - start,
                declared,
                "validation and cloning must not recompile programs"
            );
        }
    }

    #[test]
    fn schema_loader_still_compiles_every_program_and_rejects_invalid_ones() {
        // The loader's single compilation pass is also its syntax check, for
        // every program position, including rules of a mode that never matches.
        for (field, program) in [
            ("select", "select = '.['\n"),
            ("assert", "assert = '.['\n"),
            ("line", "line = '.['\n"),
            ("message_query", "message_query = '.['\n"),
        ] {
            let assertion = if field == "assert" {
                ""
            } else {
                "assert = 'true'\n"
            };
            let source = format!(
                "version = 1\n[[modes]]\nname = 'never'\nwhen = 'false'\n[[modes]]\nname = 'always'\nwhen = 'true'\n[[rules]]\nid = 'inactive'\nmodes = ['never']\nmessage = 'm'\n{assertion}{program}"
            );
            let error = Schema::from_toml(&source).unwrap_err().to_string();
            assert!(
                error.starts_with("invalid schema: rule inactive: invalid expression:"),
                "{field}: {error}"
            );
        }
        let error = Schema::from_toml("version = 1\n[[modes]]\nname = 'm'\nwhen = '.['\n")
            .unwrap_err()
            .to_string();
        assert!(
            error.starts_with("invalid schema: mode m: invalid expression:"),
            "{error}"
        );
    }
}
