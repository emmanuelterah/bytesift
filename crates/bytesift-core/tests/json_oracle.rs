//! Checks the JSON field reader against serde_json on random objects: keys and
//! strings with every kind of escape, numbers, literals, nested values and
//! random whitespace.

// A test module, so the test-only allowances (such as `unwrap`) apply.
#[cfg(test)]
mod oracle {
    use bytesift_core::json::JsonFields;
    use bytesift_core::{Key, Kind};
    use serde_json::Value as Json;

    /// xorshift64*: enough randomness for test data, and repeatable.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 >> 12;
            self.0 ^= self.0 << 25;
            self.0 ^= self.0 >> 27;
            self.0.wrapping_mul(0x2545_F491_4F6C_DD1D)
        }

        fn below(&mut self, n: u64) -> u64 {
            self.next() % n
        }
    }

    /// Text mixing ASCII, quotes, backslashes, control characters, accents and
    /// characters outside the Basic Multilingual Plane.
    fn text(rng: &mut Rng) -> String {
        const PICKS: &[char] = &[
            'a', 'Z', ' ', '"', '\\', '/', '\n', '\t', '\u{1}', 'é', '€', '😀', '{', '}', ',',
        ];
        (0..rng.below(12))
            .map(|_| PICKS[rng.below(PICKS.len() as u64) as usize])
            .collect()
    }

    /// A JSON string for `s`, either as serde_json writes it or with every
    /// character as a `\u` escape (surrogate pairs included).
    fn quote(rng: &mut Rng, s: &str) -> String {
        if rng.below(3) > 0 {
            return serde_json::to_string(s).unwrap();
        }
        let mut out = String::from("\"");
        for unit in s.encode_utf16() {
            out.push_str(&format!("\\u{unit:04X}"));
        }
        out.push('"');
        out
    }

    fn value(rng: &mut Rng, depth: u32) -> Json {
        match rng.below(if depth > 2 { 5 } else { 7 }) {
            0 => Json::String(text(rng)),
            1 => Json::from((rng.next() as i64) >> rng.below(64)),
            2 => {
                Json::from((rng.next() as f64 / 7.0) * if rng.below(2) == 0 { -1e-9 } else { 1e9 })
            }
            3 => Json::Bool(rng.below(2) == 0),
            4 => Json::Null,
            5 => Json::Array((0..rng.below(4)).map(|_| value(rng, depth + 1)).collect()),
            _ => Json::Object(
                (0..rng.below(4))
                    .map(|_| (text(rng), value(rng, depth + 1)))
                    .collect(),
            ),
        }
    }

    fn space(rng: &mut Rng) -> &'static str {
        [" ", "", "\t", "\n ", "", ""][rng.below(6) as usize]
    }

    #[test]
    fn matches_serde_json_on_random_objects() {
        let mut rng = Rng(0x5EED_1234_ABCD_0001);
        for case in 0..5000 {
            let pairs: Vec<(String, Json)> = (0..rng.below(8))
                .map(|_| (text(&mut rng), value(&mut rng, 0)))
                .collect();
            let mut record = format!("{}{{", space(&mut rng));
            for (i, (k, v)) in pairs.iter().enumerate() {
                if i > 0 {
                    record.push_str(&format!("{},{}", space(&mut rng), space(&mut rng)));
                }
                let key = quote(&mut rng, k);
                let val = match v {
                    Json::String(s) => quote(&mut rng, s),
                    other => serde_json::to_string(other).unwrap(),
                };
                record.push_str(&format!(
                    "{}{key}{}:{}{val}",
                    space(&mut rng),
                    space(&mut rng),
                    space(&mut rng)
                ));
            }
            record.push_str(&format!("{}}}{}", space(&mut rng), space(&mut rng)));

            let fields: Vec<_> = JsonFields::new(record.as_bytes())
                .collect::<Result<_, _>>()
                .unwrap_or_else(|e| panic!("case {case}: {e} in {record}"));
            assert_eq!(fields.len(), pairs.len(), "case {case}: {record}");
            for (field, (k, v)) in fields.iter().zip(&pairs) {
                let Key::Name(name) = &field.key else {
                    panic!("JSON keys are names")
                };
                assert_eq!(name, k, "case {case}: {record}");
                match (field.value.kind, v) {
                    (Kind::Escaped | Kind::Quoted, Json::String(s)) => {
                        assert_eq!(&field.value.text(), s)
                    }
                    (Kind::Number, Json::Number(n)) => {
                        assert_eq!(field.value.number(), n.as_f64(), "case {case}: {record}")
                    }
                    (Kind::Bool, Json::Bool(b)) => assert_eq!(field.value.text(), b.to_string()),
                    (Kind::Null, Json::Null) => {}
                    (Kind::Object | Kind::Array, nested) => {
                        // Both through serde_json, whose default float parsing can
                        // differ from the value it serialized in the last digit.
                        let parsed: Json = serde_json::from_slice(field.value.raw).unwrap();
                        let expected: Json =
                            serde_json::from_str(&serde_json::to_string(nested).unwrap()).unwrap();
                        assert_eq!(parsed, expected, "case {case}: {record}");
                    }
                    (kind, v) => panic!("case {case}: kind {kind:?} for {v} in {record}"),
                }
            }
        }
    }

    #[test]
    fn rejects_what_serde_json_rejects_at_the_top_level() {
        for bad in [
            "",
            "[]",
            "1",
            "{",
            r#"{"a"}"#,
            r#"{"a":}"#,
            r#"{"a":1,}"#,
            r#"{,}"#,
        ] {
            assert!(
                serde_json::from_str::<serde_json::Map<String, Json>>(bad).is_err(),
                "{bad}"
            );
            let ok = JsonFields::new(bad.as_bytes()).all(|f| f.is_ok());
            assert!(!ok, "accepted {bad:?}");
        }
    }
}
