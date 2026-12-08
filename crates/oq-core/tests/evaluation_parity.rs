//! Pins the exact bytes of validation reports, query results, and errors for a
//! corpus of real fixture documents, fixture schemas, edge-case schemas, and jq
//! programs that exercise the standard library. The expected output in
//! `tests/fixtures/evaluation-parity.json` was recorded from the engine before
//! it began sharing converted program inputs and compiling each program
//! against only the prelude definitions it can reach, so any change in what a
//! program sees or how a call resolves shows up as a byte difference. No mocks
//! are used.
use oq_core::{Schema, query, validate};
use serde_json::Value;

const SHAPES: &str = include_str!("../../../tests/fixtures/shapes.schema.toml");
const JOURNAL: &str = include_str!("../../../tests/fixtures/journal.schema.toml");
const EXPECTED: &str = include_str!("../../../tests/fixtures/evaluation-parity.json");

fn documents() -> Vec<(String, String)> {
    let mut documents: Vec<(String, String)> = [
        (
            "inline.org",
            include_str!("../../../tests/fixtures/inline.org"),
        ),
        ("wiki.org", include_str!("../../../tests/fixtures/wiki.org")),
        (
            "split.org",
            include_str!("../../../tests/fixtures/split.org"),
        ),
        (
            "refinement.org",
            include_str!("../../../tests/fixtures/refinement.org"),
        ),
        ("rich.org", include_str!("../../../tests/fixtures/rich.org")),
        ("empty", ""),
        ("one heading", "* A\n"),
        (
            "invalid state",
            "#+TITLE: Wrong\n* Work\n** A1: First\n:PROPERTIES:\n:state: broken\n:END:\n",
        ),
        (
            "malformed drawer",
            "* Work\n:PROPERTIES:\n:state: active\nnot a property\n",
        ),
    ]
    .into_iter()
    .map(|(name, source)| (name.to_owned(), source.to_owned()))
    .collect();
    let journal: Vec<Value> =
        serde_json::from_str(include_str!("../../../tests/fixtures/journal-cases.json")).unwrap();
    for case in journal {
        documents.push((
            format!("journal {}", case["name"].as_str().unwrap()),
            case["source"].as_str().unwrap().to_owned(),
        ));
    }
    documents
}

/// Schemas whose programs fail, emit unusual values, or depend on the exact
/// JSON form of a selected node.
fn schemas() -> Vec<(&'static str, String)> {
    let rule = |body: &str| format!("version = 1\n[[rules]]\nid = 'r'\nmessage = 'm'\n{body}\n");
    let mut schemas = vec![
        ("shapes", SHAPES.to_owned()),
        ("journal", JOURNAL.to_owned()),
        ("no rules", "version = 1\n".to_owned()),
        (
            "mode not boolean",
            "version = 1\n[[modes]]\nname = 'm'\nwhen = '1'\n".to_owned(),
        ),
        (
            "mode empty",
            "version = 1\n[[modes]]\nname = 'm'\nwhen = 'empty'\n".to_owned(),
        ),
        (
            "mode never",
            "version = 1\n[[modes]]\nname = 'm'\nwhen = 'false'\n[[rules]]\nid = 'r'\nmessage = 'm'\nassert = 'error(\"unreached\")'\n".to_owned(),
        ),
        (
            "mode error",
            "version = 1\n[[modes]]\nname = 'm'\nwhen = '.children[0].title | test(\"(\")'\n".to_owned(),
        ),
        (
            "inactive rule",
            "version = 1\n[[modes]]\nname = 'a'\nwhen = '.title == null'\n[[modes]]\nname = 'b'\nwhen = 'true'\n[[rules]]\nid = 'r'\nmodes = ['b']\nmessage = 'm'\nassert = 'false'\nline = '.title_line'\n".to_owned(),
        ),
    ];
    for (name, body) in [
        ("assert empty", "assert = 'empty'"),
        ("assert two", "assert = 'true, false'"),
        ("assert string", "assert = '.title'"),
        ("assert error", "assert = 'error(\"boom\")'"),
        ("assert object error", "assert = 'error({a: 1})'"),
        ("assert halt", "assert = 'halt'"),
        ("assert bad pattern", "assert = 'test(\"[\")'"),
        ("line string", "assert = 'false'\nline = '\"one\"'"),
        ("line zero", "assert = 'false'\nline = '0'"),
        ("line negative", "assert = 'false'\nline = '-3'"),
        ("line float", "assert = 'false'\nline = '1.5'"),
        ("line integral float", "assert = 'false'\nline = '2.0'"),
        (
            "line big",
            "assert = 'false'\nline = '100000000000000000000'",
        ),
        ("line two", "assert = 'false'\nline = '1, 2'"),
        ("message number", "assert = 'false'\nmessage_query = '1'"),
        ("message empty", "assert = 'false'\nmessage_query = 'empty'"),
        (
            "message node json",
            "select = '.children[0]?'\nassert = 'false'\nmessage_query = 'tojson'\nline = '.line'",
        ),
        (
            "unsorted object",
            "select = '{b: 1, a: 2, c: {z: 1, y: [3, {q: 1, p: 2}]}}'\nassert = 'false'\nline = 'null'\nmessage_query = '[keys_unsorted, (.c | keys_unsorted), tojson] | tojson'",
        ),
        (
            "numbers",
            "select = '1.0, 2, -0, 0.1 + 0.2, 1e300, 100000000000000000000, 3.0e2, -1.5e-7'\nassert = 'false'\nline = 'null'\nmessage_query = '[tojson, type, (. == 1), (. | floor | tostring)] | tojson'",
        ),
        ("infinite", "select = 'infinite'\nassert = 'true'"),
        ("nan", "select = 'nan'\nassert = 'true'"),
        ("too many", "select = 'range(100001)'\nassert = 'true'"),
        (
            "min matches",
            "select = '.children[]?'\nmin_matches = 4\nassert = 'true'",
        ),
        (
            "strings",
            "select = '\"caf\\u00e9\", \"\\u0000\", \"a\\\"b\", \"\u{1F600}\"'\nassert = 'false'\nline = 'null'\nmessage_query = '[tojson, length, utf8bytelength, explode] | tojson'",
        ),
        (
            "headings",
            "select = '.children[] | recurse(.children[]?)'\nassert = '(.properties | length) > 0'\nmessage_query = '\"\\(.title) \\(.level) \\(.items | length) \\([.content[].text] | join(\"|\"))\"'",
        ),
        (
            "items",
            "select = '.. | objects | select(has(\"checkbox\"))'\nassert = '.checkbox == \"X\"'\nmessage_query = '\"\\(.text_plain) \\(.fields | to_entries | map(\"\\(.key)=\\(.value)\") | join(\",\"))\"'",
        ),
        (
            "paths",
            "assert = 'false'\nmessage_query = '[paths(type == \"number\")] | length | tostring'",
        ),
    ] {
        schemas.push((name, rule(body)));
    }
    schemas
}

/// jq programs that call into the standard library, including formats,
/// definitions that shadow native functions, and deliberately invalid ones.
const PROGRAMS: &[&str] = &[
    "keys, keys_unsorted",
    "[.children[] | .title] | map(ascii_downcase) | join(\",\")",
    "[.. | strings] | length",
    "[paths] | length",
    "[leaf_paths] | length",
    "to_entries | map(.key)",
    "with_entries(select(.key | startswith(\"t\"))) | keys",
    "walk(if type == \"string\" then ascii_upcase else . end) | .title",
    "[.children[] | .title | test(\"^W\"), (match(\"o\") | .offset)]",
    "[.children[].title | capture(\"(?<first>.)\")]",
    "[.children[].title | sub(\"o\"; \"0\"), gsub(\"[aeiou]\"; \"_\")]",
    "[.children[].title | splits(\"o\")]",
    "[.children[].title | ltrimstr(\"W\"), rtrimstr(\"k\"), explode, (explode | implode)]",
    ".title | @base64, (@base64 | @base64d), @html, @uri, @sh, @json, @text",
    "[.children[] | [.title, .level]] | @csv, @tsv",
    "\"\\(.title) has \\(.children | length) headings\"",
    "@json \"title: \\(.title)\"",
    "[.children[] | .level] | add, min, max, (add / length), sort, unique, reverse",
    "[.children[] | {t: .title, l: .level}] | group_by(.l) | map(length)",
    "[.children[] | {t: .title, l: .level}] | sort_by(.t), min_by(.l), max_by(.l), unique_by(.l)",
    "[limit(3; repeat(1))], first(range(5)), [range(0; 10; 3)], nth(2; range(5))",
    "[.children[].title] | IN([\"Work\"]), any(. == \"Work\"), all(length > 0)",
    "[.children[].title] | index(\"Work\"), (tojson | fromjson), tostring",
    "[1, [2, [3]]] | flatten, flatten(1), (.[1] | contains([2])), inside([1, [2, [3]], 4])",
    "[1, 2] | combinations(2)",
    "[[1, 2], [3, 4]] | transpose, (.[0] | indices(2))",
    "{\"a\": 1} | has(\"a\"), (\"a\" | in({\"a\": 1})), getpath([\"a\"]), setpath([\"b\"]; 2), delpaths([[\"a\"]]), del(.a)",
    "\"12\" | tonumber, (12 | tostring), (\"1.5\" | tonumber | floor), (16 | sqrt), (2 | pow(.; 10)), (10 | log10)",
    "infinite, -infinite, (nan | isnan), ([1, nan] | sort | tojson), isinfinite(infinite), isnormal(1)",
    "reduce range(5) as $x (0; . + $x), [foreach range(5) as $x (0; . + $x)]",
    "label $out | range(10) | if . > 2 then break $out else . end",
    "try error(\"x\") catch ., (try error({a: 1}) catch .a), ([.[]?] | length)",
    ".[] as [$a] ?// $a | $a | type",
    "[splits(\", *\"; null)]?, ($__loc__ | .line)",
    "[recurse(if . < 3 then . + 1 else empty end)] | length",
    "0 | [until(. > 4; . + 1), [while(. < 3; . + 1)]]",
    "\"2015-03-05T23:51:47Z\" | fromdateiso8601 | todateiso8601",
    "1425599507 | gmtime | mktime, strftime(\"%Y\")",
    "[\"a\", \"b\"] | @text \"\\(.)\", (map(ascii) | length)?",
    "getpath([\"children\", 0, \"title\"]) | ascii_downcase | ltrimstr(\"w\")",
    "tojson | length",
    "$ENV",
    "env",
    "now",
    "debug",
    "stderr",
    "halt_error",
    "input",
    "halt",
    "halt(3)",
    ".title | error",
    "error(null)",
    "undefined_function(1)",
    "map(.; .)",
    ".[",
    "def f: f; 1",
    "def map(f): 7; [1] | map(. + 1)",
    "def length: 9; [1, 2] | length",
    "include \"x\"; .",
    "import \"x\" as x; .",
    "range(100001)",
    "# a comment naming map and splits\n.title",
];

fn render(result: Result<String, oq_core::Error>) -> String {
    match result {
        Ok(output) => output,
        Err(error) => format!("error: {error}"),
    }
}

fn outputs() -> Vec<(String, String)> {
    let documents = documents();
    let mut outputs = Vec::new();
    for (schema_name, schema_source) in schemas() {
        let loaded = Schema::from_toml(&schema_source);
        for (document_name, source) in &documents {
            let fresh = render(
                validate(source, &schema_source)
                    .map(|validation| serde_json::to_string(&validation).unwrap()),
            );
            if let Ok(schema) = &loaded {
                let reused = render(
                    schema
                        .validate(source)
                        .map(|validation| serde_json::to_string(&validation).unwrap()),
                );
                assert_eq!(fresh, reused, "{schema_name} / {document_name}");
            }
            outputs.push((format!("validate {schema_name} / {document_name}"), fresh));
        }
    }
    for program in PROGRAMS {
        for (document_name, source) in &documents[..5] {
            let output = render(query(source, program).map(|values| {
                values
                    .iter()
                    .map(|value| serde_json::to_string(value).unwrap())
                    .collect::<Vec<_>>()
                    .join("\n")
            }));
            outputs.push((format!("query {program} / {document_name}"), output));
        }
    }
    outputs
}

#[test]
fn reports_query_results_and_errors_are_byte_identical_to_the_recorded_engine() {
    let actual = outputs();
    let expected: Vec<(String, String)> = serde_json::from_str(EXPECTED).unwrap();
    assert_eq!(actual.len(), expected.len(), "case count");
    let mut differences = Vec::new();
    for ((key, output), (expected_key, expected_output)) in actual.iter().zip(&expected) {
        assert_eq!(key, expected_key, "case order");
        if output != expected_output {
            differences.push(format!(
                "{key}\n  expected: {expected_output}\n  actual:   {output}"
            ));
        }
    }
    assert!(
        differences.is_empty(),
        "{} of {} cases differ:\n{}",
        differences.len(),
        actual.len(),
        differences.join("\n")
    );
    // The corpus must keep exercising failures as well as successes.
    let errors = actual
        .iter()
        .filter(|(_, output)| output.starts_with("error: "))
        .count();
    assert!(errors > 50 && errors < actual.len() - 50, "{errors} errors");
}
