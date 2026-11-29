//! Reading searches: standard forms, every kind of mistake, limits, and
//! thousands of generated searches read back from their standard form.

#[cfg(test)]
mod read {
    use bytesift_core::query::{Problem, MAX_CONDITIONS, MAX_DEPTH, MAX_QUERY_BYTES};
    use bytesift_core::{Query, QueryError};

    fn standard(search: &str) -> String {
        match Query::parse(search) {
            Ok(Some(q)) => q.standard().to_string(),
            other => panic!("{search:?} should read, got {other:?}"),
        }
    }

    fn error(search: &str) -> QueryError {
        match Query::parse(search) {
            Err(e) => e,
            Ok(q) => panic!("{search:?} should fail, got {q:?}"),
        }
    }

    /// Fails unless `search` fails with `problem`, pointing at `at`.
    fn fails(search: &str, problem: Problem, at: &str) {
        let e = error(search);
        assert_eq!(e.problem, problem, "{search:?}");
        assert_eq!(
            &search[e.span.clone()],
            at,
            "{search:?}: span of {:?}",
            e.problem
        );
    }

    #[test]
    fn the_documented_examples_read() {
        let cases = [
            (
                "status >= 500 AND latency_ms > 1200",
                "latency_ms > 1200 AND status >= 500",
            ),
            (
                r#"path =~ "^/api/v2/payments" message CONTAINS "timeout""#,
                r#"message CONTAINS "timeout" AND path =~ "^/api/v2/payments""#,
            ),
            (
                concat!(
                    r#"(level == "ERROR" OR level == "FATAL") AND "#,
                    r#"NOT service IN ("healthcheck", "probe")"#
                ),
                concat!(
                    r#"NOT service IN ("healthcheck", "probe") AND "#,
                    r#"(level == "ERROR" OR level == "FATAL")"#
                ),
            ),
            (
                r#""connection reset" @ts >= "2026-11-28T14:30:00Z""#,
                r#""connection reset" AND @ts >= "2026-11-28T14:30:00.000Z""#,
            ),
        ];
        for (search, want) in cases {
            assert_eq!(standard(search), want);
        }
    }

    #[test]
    fn searches_that_mean_the_same_read_the_same() {
        let same = [
            ("a == 1 b == 2", "b == 2 AND a == 1"),
            ("x and y Or z", "z OR (y AND x)"),
            ("NOT (a == 1 OR b == 2)", "NOT a == 1 AND NOT b == 2"),
            ("NOT NOT a EXISTS", "a EXISTS"),
            ("s IN (502)", "s == 502"),
            ("s IN (2, 1, 2)", "s in (1, 2)"),
            ("latency > 2s", "latency > 2000"),
            ("latency > 1.5m", "latency > 90000ms"),
            ("x == 1e3", "x == 1000.0"),
            ("x == -0", "x == 0"),
            ("@ts > 1764340200", "@ts > \"2025-11-28T17:30:00+03:00\""),
            (
                "@ts > 2026-11-28T14:30:00Z",
                "@ts > \"2026-11-28 14:30:00\"",
            ),
            ("a OR a OR (a)", "a"),
            ("x == TRUE", "x == true"),
        ];
        for (a, b) in same {
            assert_eq!(standard(a), standard(b), "{a:?} and {b:?}");
        }
        assert_ne!(
            standard("NOT s == 1"),
            standard("s != 1"),
            "they differ for missing fields"
        );
        assert_ne!(
            standard("`a.b` EXISTS"),
            standard("a.b EXISTS"),
            "a key with a dot vs a path"
        );
        assert_ne!(standard("x CONTAINS \"A\""), standard("x ICONTAINS \"A\""));
    }

    #[test]
    fn blank_searches_are_no_search() {
        for blank in ["", "   ", "\t\n"] {
            assert!(Query::parse(blank).unwrap().is_none());
        }
    }

    #[test]
    fn text_in_quotes_keeps_backslashes_that_escape_nothing() {
        assert_eq!(standard(r#"p =~ "\d+\.json""#), r#"p =~ "\d+\.json""#);
        assert_eq!(standard(r#"x == "say \"hi\"""#), r#"x == "say \"hi\"""#);
        assert_eq!(standard(r#"x == "a\\""#), r#"x == "a\\""#);
        assert_eq!(standard(r#"x == "\\\\""#), r#"x == "\\\\""#);
        assert_eq!(standard(r#"x == "\q""#), standard(r#"x == "\\q""#));
    }

    #[test]
    fn field_names_that_need_backticks_get_them() {
        assert_eq!(standard("`in` EXISTS"), "`in` EXISTS");
        assert_eq!(standard("`@ts` EXISTS"), "`@ts` EXISTS");
        assert_eq!(standard("`a b` EXISTS"), "`a b` EXISTS");
        assert_eq!(standard("`plain` EXISTS"), "plain EXISTS");
        assert_eq!(standard("@timestamp EXISTS"), "@timestamp EXISTS");
        assert_eq!(standard("prénom EXISTS"), "prénom EXISTS");
    }

    #[test]
    fn mistakes_point_at_the_exact_word() {
        use Problem::*;
        fails("status >= ", MissingValue(">="), ">=");
        fails("status >> 500", MissingValue(">"), ">");
        fails("(level == \"ERROR\"", UnclosedBracket, "(");
        fails("path CONTAINS \"unterminated", UnclosedText, "\"");
        fails("`unterminated EXISTS", UnclosedBackticks, "`");
        fails("`` EXISTS", EmptyBackticks, "``");
        fails("AND status == 1", NothingBefore("AND"), "AND");
        fails("x or", NothingAfter("OR"), "or");
        fails("x AND AND y", NothingAfter("AND"), "AND");
        fails("x AND )", NothingAfter("AND"), "AND");
        fails("NOT", NothingAfter("NOT"), "NOT");
        fails("status = 500", SingleEquals, "=");
        fails("wow!", LoneBang, "!");
        fails("a\u{7}b", UnexpectedChar('\u{7}'), "\u{7}");
        fails("a, b", CommaOutsideList, ",");
        fails("status == 500 )", UnopenedBracket, ")");
        fails(")", UnopenedBracket, ")");
        fails("x ( )", EmptyBrackets, "( )");
        fails(
            "contains \"x\"",
            KeywordWithoutField("CONTAINS"),
            "contains",
        );
        fails("user logged in", InNeedsBrackets, "in");
        fails("== 5", OperatorWithoutField, "==");
        fails("\"status\" == 500", QuotedFieldName, "\"status\"");
        fails("`status`", BackticksWithoutCondition, "`status`");
        fails("cats NOT IN (1)", NotAfterField, "NOT");
        fails("a:b == 1", BadFieldName, "a:b");
        fails("http.st:atus == 1", BadFieldName, "st:atus");
        fails("a..b == 1", EmptyNamePart, "..");
        fails(".a == 1", EmptyNamePart, ".");
        fails("level == ERROR", NeedsQuotes, "ERROR");
        fails("latency > 12xs", BadUnit("xs".into()), "xs");
        fails("x == 1.2.3", BadNumber, "1.2.3");
        fails("x == 1e999", NumberTooLarge, "1e999");
        fails("x == 1e999h", NumberTooLarge, "1e999h");
        fails("x CONTAINS 5", NeedsText("CONTAINS"), "5");
        fails("x ICONTAINS", NeedsText("ICONTAINS"), "ICONTAINS");
        fails("x =~ y", NeedsText("=~"), "y");
        fails("x CONTAINS \"\"", EmptyText, "\"\"");
        fails("\"\"", EmptyText, "\"\"");
        fails("x IN ()", EmptyList, "()");
        fails("x IN (1,)", MissingListValue, ",");
        fails("x IN (1", UnclosedList, "(");
        fails("x IN (1 2)", MissingComma, "2");
        fails("x IN (AND)", MissingValue("IN"), "AND");
        fails("@ts > \"yesterday\"", NotATime, "\"yesterday\"");
        fails("@ts > 2s", NotATime, "2s");
        fails(
            "@ts CONTAINS \"x\"",
            TimeNeedsComparison("CONTAINS"),
            "CONTAINS",
        );
        fails("@ts =~ \"x\"", TimeNeedsComparison("=~"), "=~");
    }

    #[test]
    fn a_regular_expression_may_be_empty() {
        assert_eq!(standard("x =~ \"\""), "x =~ \"\"");
    }

    #[test]
    fn limits_are_enforced_where_they_are_crossed() {
        let deep = format!("{}x{}", "(".repeat(MAX_DEPTH), ")".repeat(MAX_DEPTH));
        assert!(Query::parse(&deep).is_ok());
        let too_deep = format!(
            "{}x{}",
            "(".repeat(MAX_DEPTH + 1),
            ")".repeat(MAX_DEPTH + 1)
        );
        let e = error(&too_deep);
        assert_eq!(
            e.problem,
            Problem::TooDeep {
                max_depth: MAX_DEPTH
            }
        );
        assert_eq!(e.span, MAX_DEPTH..MAX_DEPTH + 1);
        let nots = format!("{}x", "NOT ".repeat(MAX_DEPTH + 1));
        assert_eq!(
            error(&nots).problem,
            Problem::TooDeep {
                max_depth: MAX_DEPTH
            }
        );

        let many = vec!["w"; MAX_CONDITIONS].join(" ");
        assert!(Query::parse(&many).is_ok());
        let e = error(&format!("{many} last"));
        assert_eq!(
            e.problem,
            Problem::TooManyConditions {
                max: MAX_CONDITIONS
            }
        );
        let list = format!("x IN ({})", vec!["1"; MAX_CONDITIONS].join(","));
        assert_eq!(
            error(&list).problem,
            Problem::TooManyConditions {
                max: MAX_CONDITIONS
            }
        );

        let long = format!("\"{}é\"", "a".repeat(MAX_QUERY_BYTES - 2));
        let e = error(&long);
        assert_eq!(
            e.problem,
            Problem::TooLong {
                max_bytes: MAX_QUERY_BYTES
            }
        );
        assert!(long.is_char_boundary(e.span.start) && e.span.end == long.len());
    }

    /// A small xorshift generator, so failures can be replayed from a seed.
    struct Rng(u64);

    impl Rng {
        fn next(&mut self) -> u64 {
            self.0 ^= self.0 << 13;
            self.0 ^= self.0 >> 7;
            self.0 ^= self.0 << 17;
            self.0
        }

        fn below(&mut self, n: usize) -> usize {
            (self.next() % n as u64) as usize
        }

        fn pick<'a>(&mut self, items: &[&'a str]) -> &'a str {
            items[self.below(items.len())]
        }
    }

    const NAMES: &[&str] = &[
        "status",
        "level",
        "http.status",
        "a.b.c",
        "@timestamp",
        "$x",
        "prénom",
        "`in`",
        "`a b`",
        "`@ts`",
        "`x.y`",
        "my-field",
        "_id",
    ];
    const TEXTS: &[&str] = &[
        "\"a\"",
        "\"say \\\"hi\\\"\"",
        "\"\\d+\\.json\"",
        "\"a\\\\\"",
        "\"\\\\\\\\\"",
        "\"é ü\"",
        "\"(x) AND y\"",
        "\"`\"",
    ];
    const VALUES: &[&str] = &[
        "0",
        "-1",
        "500",
        "1.5",
        "1e21",
        "2.5e-7",
        "150ms",
        "2s",
        "1.5m",
        "3h",
        "true",
        "FALSE",
        "\"500\"",
        "\"ERROR\"",
        "-0",
    ];
    const TIMES: &[&str] = &[
        "\"2026-11-28T14:30:00Z\"",
        "1764340200",
        "\"2026-11-28 14:30:00.123+03:00\"",
    ];

    fn condition(rng: &mut Rng) -> String {
        let name = rng.pick(NAMES);
        match rng.below(9) {
            0 => rng.pick(TEXTS).to_string(),
            1 => ["timeout", "reset", "500", "a-b", "x.y"][rng.below(5)].to_string(),
            2 => format!("{name} EXISTS"),
            3 => format!(
                "{name} {} {}",
                rng.pick(&["CONTAINS", "icontains"]),
                rng.pick(TEXTS)
            ),
            4 => format!("{name} {} {}", rng.pick(&["=~", "!~"]), rng.pick(TEXTS)),
            5 => {
                let values: Vec<_> = (0..1 + rng.below(4)).map(|_| rng.pick(VALUES)).collect();
                format!("{name} IN ({})", values.join(", "))
            }
            6 => format!("@ts {} {}", rng.pick(&["<", ">=", "=="]), rng.pick(TIMES)),
            _ => {
                let op = rng.pick(&["==", "!=", ">", ">=", "<", "<="]);
                format!("{name} {op} {}", rng.pick(VALUES))
            }
        }
    }

    fn search(rng: &mut Rng, depth: usize) -> String {
        if depth == 0 || rng.below(3) == 0 {
            return condition(rng);
        }
        let parts: Vec<_> = (0..2 + rng.below(3))
            .map(|_| search(rng, depth - 1))
            .collect();
        let joined = match rng.below(3) {
            0 => parts.join(" OR "),
            1 => parts.join(" AND "),
            _ => parts.join(" "),
        };
        match rng.below(3) {
            0 => format!("NOT ({joined})"),
            _ => format!("({joined})"),
        }
    }

    #[test]
    fn standard_forms_read_back_as_themselves() {
        let mut rng = Rng(0x5EED_1234_ABCD_0001);
        for _ in 0..5_000 {
            let text = search(&mut rng, 4);
            let first = standard(&text);
            assert_eq!(standard(&first), first, "from {text:?}");
            let again = Query::from_standard(&first).unwrap().unwrap();
            assert_eq!(again.standard(), first);
        }
    }

    #[test]
    fn any_input_gives_a_search_or_an_error_inside_the_text() {
        let pieces = [
            "(", ")", "\"", "`", ",", "=", "==", "!", "!=", "=~", "<", ">=", " ", "AND", "or",
            "NOT", "in", "IN", "exists", "contains", "x", "@ts", "1", "-", "2s", "1e9", "é", "\\",
            ".", "\t", "\u{0}", "\u{2028}", "🙂",
        ];
        let mut rng = Rng(0xF00D_0000_0000_0042);
        for _ in 0..50_000 {
            let text: String = (0..rng.below(12)).map(|_| rng.pick(&pieces)).collect();
            if let Err(e) = Query::parse(&text) {
                assert!(
                    e.span.start <= e.span.end && e.span.end <= text.len(),
                    "{text:?}: {e:?}"
                );
                assert!(text.is_char_boundary(e.span.start) && text.is_char_boundary(e.span.end));
                assert!(!e.problem.to_string().is_empty());
            }
        }
    }
}
