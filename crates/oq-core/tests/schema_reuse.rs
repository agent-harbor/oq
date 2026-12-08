//! One loaded schema validating many real fixture documents must report exactly
//! what a freshly loaded schema reports for each of them. No mocks are used.
use oq_core::{Schema, validate};
use serde_json::{Value, json};

const SHAPES: &str = include_str!("../../../tests/fixtures/shapes.schema.toml");
const JOURNAL: &str = include_str!("../../../tests/fixtures/journal.schema.toml");

fn report(result: Result<oq_core::Validation, oq_core::Error>) -> Value {
    match result {
        Ok(validation) => serde_json::to_value(validation).unwrap(),
        Err(error) => json!({"error": error.to_string()}),
    }
}

#[test]
fn reused_schema_reports_identical_diagnostics_for_every_fixture() {
    let journal: Vec<Value> =
        serde_json::from_str(include_str!("../../../tests/fixtures/journal-cases.json")).unwrap();
    // (name, schema, document, exact expected report when pinned)
    let mut cases: Vec<(String, &str, String, Option<Value>)> = [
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
    ]
    .into_iter()
    .map(|(name, source)| (name.into(), SHAPES, source.into(), None))
    .collect();
    for case in &journal {
        cases.push((
            case["name"].to_string(),
            JOURNAL,
            case["source"].as_str().unwrap().into(),
            Some(case["report"].clone()),
        ));
    }
    // Exact reports for documents with failing rules, as pinned by the engine
    // tests before the schema began caching compiled programs.
    cases.push((
        "invalid state".into(),
        SHAPES,
        "#+TITLE: Wrong\n* Work\n** A1: First\n:PROPERTIES:\n:state: broken\n:END:\n".into(),
        Some(json!({"mode":"inline","diagnostics":[
            {"rule_id":"title.suffix","severity":"warning","line":1,"message":"Title should end with Roadmap"},
            {"rule_id":"work.state","severity":"error","line":5,"message":"Invalid state for A1: First"}
        ]})),
    ));
    cases.push((
        "malformed drawer".into(),
        SHAPES,
        "* Work\n:PROPERTIES:\n:state: active\nnot a property\n".into(),
        Some(json!({"mode":"inline","diagnostics":[
            {"rule_id":"title.required","severity":"error","line":1,"message":"Missing #+TITLE"},
            {"rule_id":"title.suffix","severity":"warning","line":null,"message":"Title should end with Roadmap"},
            {"rule_id":"drawer.closed","severity":"error","line":2,"message":"Malformed property drawer"}
        ]})),
    ));
    let shapes = Schema::from_toml(SHAPES).unwrap();
    let journal_schema = Schema::from_toml(JOURNAL).unwrap();
    let mut failing = 0;
    // Interleave documents and repeat them so that state left behind by one
    // validation would surface in a later one.
    for round in 0..3 {
        for (name, schema_source, source, expected) in &cases {
            let schema = if *schema_source == SHAPES {
                &shapes
            } else {
                &journal_schema
            };
            let reused = report(schema.validate(source));
            assert_eq!(
                reused,
                report(validate(source, schema_source)),
                "{name} round {round}"
            );
            if let Some(expected) = expected {
                assert_eq!(&reused, expected, "{name} round {round}");
            }
            failing += reused["diagnostics"].as_array().map_or(0, Vec::len);
        }
    }
    assert!(failing > 0, "the fixtures must exercise failing rules");
}

#[test]
fn reused_schema_reports_identical_evaluation_errors() {
    // Evaluation errors are returned in place of a report; a reused schema must
    // return the same error, and keep working for the next document.
    for (schema_source, source) in [
        (
            "version=1\n[[rules]]\nid='x'\nassert='empty'\nmessage='bad'",
            "* A\n",
        ),
        (
            "version=1\n[[rules]]\nid='x'\nassert='.title'\nmessage='bad'",
            "* A\n",
        ),
        (
            "version=1\n[[rules]]\nid='pattern'\nassert='test(\"[\")'\nmessage='bad pattern'",
            "* A\n",
        ),
        (
            "version=1\n[[rules]]\nid='x'\nassert='false'\nline='\"one\"'\nmessage='bad'",
            "* A\n",
        ),
        (
            "version=1\n[[rules]]\nid='x'\nassert='false'\nmessage='m'\nmessage_query='1'",
            "* A\n",
        ),
        (
            "version=1\n[[modes]]\nname='m'\nwhen='1'\n[[rules]]\nid='x'\nassert='true'\nmessage='m'",
            "* A\n",
        ),
    ] {
        let schema = Schema::from_toml(schema_source).unwrap();
        for _ in 0..2 {
            let reused = report(schema.validate(source));
            assert!(reused.get("error").is_some(), "{schema_source}");
            assert_eq!(
                reused,
                report(validate(source, schema_source)),
                "{schema_source}"
            );
        }
    }
}
