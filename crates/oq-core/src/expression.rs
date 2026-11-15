use crate::Error;
use jaq_core::load::parse::Def;
use jaq_core::load::{Arena, File, Loader};
use jaq_core::{Ctx, Vars, data};
use jaq_json::Val;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use std::sync::Arc;

/// A compiled, owned jq program reusable across every selected schema node.
///
/// jaq's compiled filter implements neither `Clone` nor `Debug`, so the filter
/// is shared through an `Arc`: cloning a program, and therefore a loaded
/// schema, never recompiles it. The filter holds only owned terms and native
/// function pointers, so it is `Send` and `Sync`; `schema.rs` asserts that at
/// compile time.
#[derive(Clone)]
pub(crate) struct Program(Arc<jaq_core::Filter<data::JustLut<Val>>>);

impl std::fmt::Debug for Program {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Program").finish_non_exhaustive()
    }
}

// Counts compilations on the current thread so unit tests can prove that a
// loaded schema compiles each program exactly once. Tests run on separate
// threads, so a thread-local count is not disturbed by concurrent tests.
#[cfg(test)]
thread_local! {
    pub(crate) static COMPILATIONS: std::cell::Cell<usize> = const { std::cell::Cell::new(0) };
}

/// The jq definitions every program may call: jaq's core, standard, and JSON
/// definitions, minus the logging helpers, plus jq's `IN`.
///
/// jaq parses its definition sources on every call to `defs()` and compiles
/// every prelude definition into every program, although a typical schema
/// program calls only a handful of them. A `Prelude` parses the sources once,
/// so a schema shares one parse among all of its programs, and hands each
/// program only the definitions it can reach.
///
/// Leaving out a definition the program cannot reach does not change the
/// compiled program. jaq resolves a call by name and arity among the local
/// definitions, then the earlier prelude definitions, then native functions,
/// and a prelude definition can only call itself and earlier siblings. The
/// reachable set therefore keeps every definition whose name is written in the
/// program, together with every definition whose name is written in a kept
/// definition, so each call resolves exactly as it would with the whole prelude
/// (including definitions that shadow a native function of the same name), and
/// the kept definitions keep their relative order. Names are matched as words
/// of the program text, including words inside strings and comments, which can
/// only keep more definitions than the program calls.
pub(crate) struct Prelude {
    defs: Vec<Def<&'static str>>,
    /// Indices into `defs` of every definition with a given name, any arity.
    by_name: BTreeMap<&'static str, Vec<usize>>,
    /// For each definition, the indices of the definitions its body names.
    calls: Vec<Vec<usize>>,
    /// Definitions kept for every program because their name is not a jq word
    /// that [`words`] could find. jaq's current definitions have none; this
    /// guards against a future dependency version adding one.
    always: Vec<usize>,
}

impl Prelude {
    pub(crate) fn new() -> Self {
        let defs: Vec<Def<&'static str>> = jaq_core::defs()
            .chain(jaq_std::defs().filter(|d| !["debug", "stderr", "halt_error"].contains(&d.name)))
            .chain(jaq_json::defs())
            .chain(extra_defs())
            .collect();
        let mut by_name: BTreeMap<&'static str, Vec<usize>> = BTreeMap::new();
        let mut always = Vec::new();
        for (index, def) in defs.iter().enumerate() {
            by_name.entry(def.name).or_default().push(index);
            if !is_word(def.name) {
                always.push(index);
            }
        }
        // jaq's parsed terms implement `Debug`, which writes every called name
        // and string format verbatim, as a quoted string. Scanning that text
        // finds each name the body can call without depending on the layout of
        // jaq's syntax tree.
        let calls = defs
            .iter()
            .map(|def| {
                let mut called = BTreeSet::new();
                words(&format!("{:?}", def.body), |word| {
                    if let Some(indices) = by_name.get(word) {
                        called.extend(indices.iter().copied());
                    }
                });
                called.into_iter().collect()
            })
            .collect();
        Self {
            defs,
            by_name,
            calls,
            always,
        }
    }

    /// The definitions `code` can reach, in prelude order.
    fn reachable(&self, code: &str) -> impl Iterator<Item = Def<&'static str>> + '_ {
        let mut kept = BTreeSet::new();
        let mut pending: Vec<usize> = self.always.clone();
        words(code, |word| {
            if let Some(indices) = self.by_name.get(word) {
                pending.extend(indices.iter().copied());
            }
        });
        while let Some(index) = pending.pop() {
            if kept.insert(index) {
                pending.extend(self.calls[index].iter().copied());
            }
        }
        kept.into_iter().map(|index| self.defs[index].clone())
    }
}

/// Whether `name` has the shape jaq's lexer gives a filter or format name,
/// `[a-zA-Z_][a-zA-Z0-9_]*` with an optional leading `@`, which [`words`]
/// always reports when the name occurs in a text.
fn is_word(name: &str) -> bool {
    let name = name.strip_prefix('@').unwrap_or(name);
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// Report every maximal run of `[a-zA-Z0-9_]` in `text`, and additionally the
/// run with its `@` when one precedes it, so both `test` and the format
/// `@base64` are found. Over-reporting is harmless; see [`Prelude`].
///
/// jaq's lexer ends a number before a letter, so `1map` is the two tokens `1`
/// and `map` while this scan reports only `1map`. That never hides a call: jq
/// has no juxtaposition, so a name directly after a number is either a keyword
/// such as `and` or a parse error, which jaq reports before resolving any name.
fn words(text: &str, mut found: impl FnMut(&str)) {
    let bytes = text.as_bytes();
    let word = |b: u8| b.is_ascii_alphanumeric() || b == b'_';
    let mut index = 0;
    while index < bytes.len() {
        if !word(bytes[index]) {
            index += 1;
            continue;
        }
        let start = index;
        while index < bytes.len() && word(bytes[index]) {
            index += 1;
        }
        // Runs are ASCII-delimited, so every boundary is a character boundary.
        found(&text[start..index]);
        if start > 0 && bytes[start - 1] == b'@' {
            found(&text[start - 1..index]);
        }
    }
}

/// A program input converted to jaq's value representation.
///
/// Converting serialises the JSON value and parses it with jaq's own JSON
/// reader, exactly as every program run did before inputs were shared. jaq
/// values are immutable and reference-counted, so one converted input can be
/// passed to any number of programs and cloning it copies no data.
#[derive(Clone)]
pub(crate) struct Input(Val);

impl Input {
    pub(crate) fn new(value: &Value) -> Result<Self, Error> {
        let bytes = serde_json::to_vec(value).map_err(|e| Error::Document(e.to_string()))?;
        jaq_json::read::parse_single(&bytes)
            .map(Self)
            .map_err(|e| Error::Document(format!("{e:?}")))
    }
}

impl Program {
    /// Compile `code` against the definitions it can reach in `prelude`.
    pub(crate) fn compile_with(prelude: &Prelude, code: &str) -> Result<Self, Error> {
        #[cfg(test)]
        COMPILATIONS.with(|count| count.set(count.get() + 1));
        let arena = Arena::default();
        let loader = Loader::new(prelude.reachable(code));
        let modules = loader
            .load(&arena, File { code, path: () })
            .map_err(|e| Error::Expression(format!("{e:?}")))?;
        // Exclude process environment, clock, and logging effects so native and
        // import-free WASM execution have the same deterministic boundary.
        let funs = jaq_core::funs()
            .chain(jaq_std::funs().filter(|(name, _, _)| {
                !["env", "now", "debug_empty", "stderr_empty"].contains(name)
            }))
            .chain(jaq_json::funs());
        let filter = jaq_core::Compiler::default()
            .with_funs(funs)
            .compile(modules)
            .map_err(|e| Error::Expression(format!("{e:?}")))?;
        Ok(Self(Arc::new(filter)))
    }

    pub(crate) fn run(&self, input: &Value) -> Result<Vec<Value>, Error> {
        self.run_input(&Input::new(input)?)
    }

    /// Run against an already converted input, which several programs may share.
    pub(crate) fn run_input(&self, input: &Input) -> Result<Vec<Value>, Error> {
        let context = Ctx::<data::JustLut<Val>>::new(&self.0.lut, Vars::new([]));
        let mut out = Vec::new();
        for value in self.0.id.run((context, input.0.clone())) {
            if out.len() >= 100_000 {
                return Err(Error::Expression("output exceeds 100000 values".into()));
            }
            // jaq's CLI-oriented unwrap_valr exits the process on halt. An
            // embeddable library must handle control flow without that helper.
            let value = match value {
                Ok(value) => value,
                Err(exception) => {
                    let message = match exception.get_err() {
                        Ok(error) => error.to_string(),
                        Err(control) => match control.get_halt() {
                            Ok(code) => {
                                format!("halt({code}) is not permitted in the embedded engine")
                            }
                            Err(_) => "unhandled jq control flow".into(),
                        },
                    };
                    return Err(Error::Expression(message));
                }
            };
            out.push(
                serde_json::from_str(&value.to_string())
                    .map_err(|e| Error::Expression(format!("non-JSON query result: {e}")))?,
            );
        }
        Ok(out)
    }
}

pub(crate) fn evaluate(code: &str, input: &Value) -> Result<Vec<Value>, Error> {
    Program::compile_with(&Prelude::new(), code)?.run(input)
}

fn extra_defs() -> impl Iterator<Item = Def<&'static str>> {
    // jq's stream membership helper is not in jaq-std's current definitions.
    jaq_core::load::parse("def IN(s): . as $x | any(s; . == $x);", |p| p.defs())
        .expect("the built-in membership definition is valid jq")
        .into_iter()
}

#[cfg(test)]
mod tests {
    use super::*;

    // The reference: the same compilation with the whole prelude, as every
    // program was compiled before definitions were selected per program.
    fn compile_with_whole_prelude(prelude: &Prelude, code: &str) -> Result<(), String> {
        let arena = Arena::default();
        let modules = Loader::new(prelude.defs.iter().cloned())
            .load(&arena, File { code, path: () })
            .map_err(|e| format!("{e:?}"))?;
        let funs = jaq_core::funs()
            .chain(jaq_std::funs().filter(|(name, _, _)| {
                !["env", "now", "debug_empty", "stderr_empty"].contains(name)
            }))
            .chain(jaq_json::funs());
        jaq_core::Compiler::default()
            .with_funs(funs)
            .compile(modules)
            .map(|_: jaq_core::Filter<data::JustLut<Val>>| ())
            .map_err(|e| format!("{e:?}"))
    }

    #[test]
    fn every_prelude_definition_compiles_with_only_the_definitions_it_reaches() {
        // A definition whose transitive dependencies were not all kept would
        // fail to compile with an undefined-filter error.
        let prelude = Prelude::new();
        assert!(prelude.defs.len() > 100, "{}", prelude.defs.len());
        assert!(prelude.always.is_empty(), "every jaq name is a word");
        for def in &prelude.defs {
            let args = vec!["."; def.args.len()].join("; ");
            let code = if args.is_empty() {
                def.name.to_owned()
            } else {
                format!("{}({args})", def.name)
            };
            assert_eq!(
                compile_with_whole_prelude(&prelude, &code),
                Ok(()),
                "{code} (reference)"
            );
            assert!(
                Program::compile_with(&prelude, &code).is_ok(),
                "{code} must compile with its reachable definitions"
            );
        }
    }

    #[test]
    fn compile_errors_match_the_whole_prelude_exactly() {
        let prelude = Prelude::new();
        for code in [
            ".[",
            "undefined_function(1)",
            "ltrimst(\"x\")",
            "def ltrimstr: 1; ltrimstr(\"x\"; 2)",
            "map(.; .)",
            "IN",
            "$undefined",
            "include \"x\"; .",
            "env",
            "debug",
            "@unknown_format",
            "def f: g; f",
        ] {
            let pruned = match Program::compile_with(&prelude, code) {
                Ok(_) => panic!("{code} must not compile"),
                Err(Error::Expression(message)) => message,
                Err(other) => panic!("{code}: {other}"),
            };
            assert_eq!(
                Err(pruned),
                compile_with_whole_prelude(&prelude, code),
                "{code}"
            );
        }
    }

    #[test]
    fn programs_reach_only_the_definitions_they_name() {
        let prelude = Prelude::new();
        let names = |code: &str| -> BTreeSet<&str> {
            prelude.reachable(code).map(|def| def.name).collect()
        };
        assert!(names(".title").is_empty());
        // IN is defined through any/2, which is defined in terms of other
        // definitions; all of them are kept.
        let membership = names(".x | IN(1, 2)");
        assert!(
            membership.contains("IN") && membership.contains("any"),
            "{membership:?}"
        );
        assert!(membership.len() < prelude.defs.len() / 4, "{membership:?}");
        // Formats keep their `@`; words in strings and comments are kept too.
        assert!(names(".a | @base64d").contains("@base64d"));
        assert!(names("\"map\" # splits").is_superset(&BTreeSet::from(["map", "splits"])));
    }

    #[test]
    fn words_reports_runs_and_format_names() {
        let mut found = Vec::new();
        words("@base64 x.y_z(1;$v)@ é9", |w| found.push(w.to_owned()));
        assert_eq!(found, ["base64", "@base64", "x", "y_z", "1", "v", "9"]);
        assert!(is_word("map") && is_word("@sh") && is_word("_x1"));
        assert!(!is_word("!empty") && !is_word("") && !is_word("1x") && !is_word("@"));
    }
}
