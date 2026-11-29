//! Answers from memory checked against reading every record: on generated
//! logs, and on a file made to be awkward in every way the store can be.
//! Yes must match, no must not, and only maybe is left to the records.

#[cfg(test)]
mod memory {
    use bytesift_core::columns::store_all;
    use bytesift_core::csv::header_end;
    use bytesift_core::schema::{survey_fields, timestamp_field};
    use bytesift_core::search::{answer, matches, plan, Checker, Schema};
    use bytesift_core::{
        chosen_specs, find_records, ColumnStore, CsvHeader, FieldSpec, Format, Query, RecordRule,
        StoredKind, BLOCK_RECORDS,
    };
    use bytesift_gen::{generate, OutputFormat};

    struct File {
        records: Vec<Vec<u8>>,
        format: Format,
        header: Option<CsvHeader>,
        store: ColumnStore,
        timestamp: Option<String>,
    }

    impl File {
        /// Keeps the fields the automatic choice picks.
        fn chosen(data: &[u8], format: Format) -> File {
            let (start, header) = match format {
                Format::Csv => {
                    let end = header_end(data, true).unwrap();
                    (end, Some(CsvHeader::parse(&data[..end - 1])))
                }
                _ => (0, None),
            };
            let body = &data[start..];
            let records: Vec<Vec<u8>> =
                find_records(body, 0, usize::MAX, true, RecordRule::for_format(format))
                    .into_iter()
                    .map(|r| body[r].to_vec())
                    .collect();
            let candidates =
                survey_fields(records.iter().map(Vec::as_slice), format, header.as_ref());
            let timestamp = timestamp_field(&candidates).map(|c| c.name.clone());
            let store = store_all(
                records.iter().map(Vec::as_slice),
                &chosen_specs(&candidates),
                format,
            );
            File {
                records,
                format,
                header,
                store,
                timestamp,
            }
        }

        /// Keeps exactly `fields`, as JSON lines.
        fn kept(lines: &[String], fields: &[(&str, StoredKind)], timestamp: &str) -> File {
            Self::kept_as(Format::Jsonl, lines, fields, timestamp)
        }

        /// Keeps exactly `fields` of records in `format`.
        fn kept_as(
            format: Format,
            lines: &[String],
            fields: &[(&str, StoredKind)],
            timestamp: &str,
        ) -> File {
            let records: Vec<Vec<u8>> = lines.iter().map(|l| l.as_bytes().to_vec()).collect();
            let specs: Vec<FieldSpec> = fields
                .iter()
                .map(|&(name, kind)| FieldSpec {
                    name: name.into(),
                    column: None,
                    kind,
                })
                .collect();
            let store = store_all(records.iter().map(Vec::as_slice), &specs, format);
            File {
                records,
                format,
                header: None,
                store,
                timestamp: Some(timestamp.into()),
            }
        }

        /// Checks memory's answer to `search` against every record, and
        /// returns how many rows were left as maybe.
        fn check(&self, search: &str) -> usize {
            let query = Query::parse(search).unwrap().unwrap();
            let schema = Schema {
                format: self.format,
                header: self.header.as_ref(),
                timestamp: self.timestamp.as_deref(),
            };
            let plan = plan(&query, &schema).unwrap();
            let found = answer(&plan, &self.store);
            let checker = Checker::new(&plan, self.format);
            for (row, record) in self.records.iter().enumerate() {
                let truth = matches(&plan, record, self.format);
                assert!(
                    !truth || checker.passes(record),
                    "{search:?}: the quick check turned away matching row {row}: {}",
                    String::from_utf8_lossy(record)
                );
                assert_eq!(checker.matches(record), truth, "{search:?}: row {row}");
                let (yes, maybe) = (found.yes.contains(row), found.maybe.contains(row));
                assert!(
                    !(yes && maybe),
                    "{search:?}: row {row} is both yes and maybe"
                );
                assert!(
                    truth == yes || maybe,
                    "{search:?}: row {row} is {} from memory but {} by its record: {}",
                    if yes { "yes" } else { "no" },
                    truth,
                    String::from_utf8_lossy(record)
                );
            }
            found.maybe.count()
        }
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

    /// Random searches built from `conditions`, combined with AND, OR and NOT.
    fn searches(rng: &mut Rng, conditions: &[&str], count: usize) -> Vec<String> {
        fn one(rng: &mut Rng, conditions: &[&str], depth: usize) -> String {
            if depth == 0 || rng.below(3) == 0 {
                let c = rng.pick(conditions);
                return if rng.below(4) == 0 {
                    format!("NOT {c}")
                } else {
                    c.to_string()
                };
            }
            let parts: Vec<String> = (0..2 + rng.below(2))
                .map(|_| one(rng, conditions, depth - 1))
                .collect();
            let joined = parts.join(if rng.below(2) == 0 { " AND " } else { " OR " });
            if rng.below(4) == 0 {
                format!("NOT ({joined})")
            } else {
                format!("({joined})")
            }
        }
        (0..count).map(|_| one(rng, conditions, 3)).collect()
    }

    const GENERATED: &[&str] = &[
        "status >= 500",
        "status == 200",
        "status != 201",
        "status IN (404, 502, 503)",
        "status == \"500\"",
        "status > \"x\"",
        "status CONTAINS \"0\"",
        "status EXISTS",
        "latency_ms > 1200",
        "latency_ms <= 15",
        "latency_ms > 1.5s",
        "latency_ms == true",
        "level == \"ERROR\"",
        "level != \"INFO\"",
        "level IN (\"WARN\", \"ERROR\")",
        "level == \"error\"",
        "level ICONTAINS \"err\"",
        "level > \"INFO\"",
        "service == \"auth\"",
        "service IN (\"healthcheck\", \"probe\")",
        "service CONTAINS \"gate\"",
        "service ICONTAINS \"LEDGER\"",
        "service < \"b\"",
        "path == \"/healthz\"",
        "path CONTAINS \"/api/v2/\"",
        "message CONTAINS \"timeout\"",
        "message == \"request completed\"",
        "@ts >= \"2026-11-28T09:00:00Z\"",
        "@ts < \"2026-11-28T08:30:00Z\"",
        "@ts == \"2026-11-28T08:00:00Z\"",
        "ts > \"2026-11-28T10:00:00Z\"",
        "ts > 1764316800",
        "ts == \"junk\"",
        "ts != \"junk\"",
        "trace_id CONTAINS \"ab\"",
        "trace_id =~ \"^[0-9a-f]{4}7\"",
        "path =~ \"^/api/v2/pay\"",
        "path !~ \"health\"",
        "message =~ \"(?i)CONNECTION (reset|refused)\"",
        "status =~ \"^5\\d\\d$\"",
        "level =~ \"^(WARN|ERROR)$\"",
        "nothing EXISTS",
        "\"timeout\"",
        "\"payments\"",
    ];

    /// Searches only on kept fields, with values memory can settle.
    const SETTLED: &[&str] = &[
        "status >= 500 AND latency_ms > 1200",
        "level == \"ERROR\" OR level == \"FATAL\"",
        "NOT service IN (\"healthcheck\", \"probe\") AND status != 200",
        "@ts >= \"2026-11-28T09:00:00Z\" AND path CONTAINS \"payments\"",
        "message ICONTAINS \"TIMEOUT\" OR latency_ms < 10",
        "NOT (level == \"INFO\" OR service == \"auth\")",
    ];

    fn generated(format: OutputFormat, core: Format, seed: u64) {
        let mut data = Vec::new();
        generate(format, seed, 4_000_000, &mut data).unwrap();
        let file = File::chosen(&data, core);
        assert!(file.store.rows() > 4 * BLOCK_RECORDS);
        for search in SETTLED {
            assert_eq!(
                file.check(search),
                0,
                "{search:?} should be settled from memory"
            );
        }
        let mut rng = Rng(seed * 7919 + 1);
        for search in searches(&mut rng, GENERATED, 120) {
            file.check(&search);
        }
    }

    #[test]
    fn generated_json_lines() {
        generated(OutputFormat::Jsonl, Format::Jsonl, 11);
    }

    #[test]
    fn generated_csv() {
        generated(OutputFormat::Csv, Format::Csv, 12);
    }

    #[test]
    fn whole_blocks_are_skipped_from_their_summaries() {
        let mut data = Vec::new();
        generate(OutputFormat::Jsonl, 13, 4_000_000, &mut data).unwrap();
        let file = File::chosen(&data, Format::Jsonl);
        let blocks = file.store.blocks().len();
        let query = Query::parse("@ts < \"2026-11-28T08:10:00Z\"")
            .unwrap()
            .unwrap();
        let schema = Schema {
            format: Format::Jsonl,
            header: None,
            timestamp: Some("ts"),
        };
        let found = answer(&plan(&query, &schema).unwrap(), &file.store);
        assert!(
            found.skipped_blocks >= blocks - 1,
            "{} of {blocks} skipped",
            found.skipped_blocks
        );
        assert_eq!(file.check("@ts < \"2026-11-28T08:10:00Z\""), 0);
    }

    /// One awkward record for row `r`.
    fn awkward(r: usize, rng: &mut Rng) -> String {
        let base = 1_795_824_000_000i64 + r as i64 * 1_000;
        let ts = match r % 53 {
            0 => "null".to_string(),
            1 => "\"not a time\"".to_string(),
            2 => format!("{}", base / 1000),
            // Far from the block's first time: can't be stored.
            3 => format!(
                "\"{}\"",
                bytesift_core::format_timestamp(base + 40 * 86_400_000)
            ),
            _ => format!("\"{}\"", bytesift_core::format_timestamp(base)),
        };
        let level = [
            "\"INFO\"",
            "\"info\"",
            "\"ERROR\"",
            "\"error\"",
            "50",
            "\"Warn\"",
            "\"weird\"",
            "\"WARN\"",
        ][rng.below(8)];
        let n = match rng.below(12) {
            0 => "\"500\"".to_string(),
            1 => "null".to_string(),
            2 => "1200.0001".to_string(),
            3 => "16777217".to_string(),
            4 => "-0.0".to_string(),
            5 => "\"abc\"".to_string(),
            6 => "1e3".to_string(),
            7 => "3.4e39".to_string(),
            _ => format!("{}", rng.below(2000)),
        };
        let small = match rng.below(10) {
            0 => "70000".to_string(),
            1 => "\"7\"".to_string(),
            2 => "true".to_string(),
            _ => format!("{}", rng.below(600)),
        };
        let text = match rng.below(9) {
            0 => "\"caf\\u00e9\"".to_string(),
            1 => "\"say \\\"hi\\\"\"".to_string(),
            2 => "500".to_string(),
            3 => "true".to_string(),
            4 => format!("\"v{}\"", r % 500),
            _ => ["\"auth\"", "\"api-gateway\"", "\"x\""][rng.below(3)].to_string(),
        };
        let mut fields = vec![
            format!("\"ts\":{ts}"),
            format!("\"level\":{level}"),
            format!("\"n\":{n}"),
            format!("\"small\":{small}"),
            format!("\"text\":{text}"),
            format!(
                "\"http\":{{\"status\":{},\"m\":\"GET\"}}",
                200 + rng.below(4) * 100
            ),
            format!("\"flag\":{}", ["true", "false", "\"true\""][rng.below(3)]),
        ];
        if rng.below(5) == 0 {
            fields.push("\"http.status\":999".to_string());
        }
        if rng.below(7) == 0 {
            fields.insert(0, format!("\"n\":{}", rng.below(5)));
        }
        let drop = rng.below(9);
        if drop < fields.len() && drop != 0 {
            fields.remove(drop);
        }
        let line = format!("{{{}}}", fields.join(","));
        match r % 97 {
            0 => line.replace(",\"text\"", ",\"text\" "),
            1 => line[..line.len() / 2].to_string(),
            _ => line,
        }
    }

    const AWKWARD: &[&str] = &[
        "n > 1200",
        "n >= 1200.0001",
        "n == 1200.0001",
        "n == 16777217",
        "n != 16777217",
        "n == 0",
        "n == 500",
        "n == \"500\"",
        "n < -1",
        "n > 1e38",
        "n == \"abc\"",
        "n != \"abc\"",
        "n CONTAINS \"5\"",
        "n EXISTS",
        "small > 300",
        "small == 7",
        "small == 70000",
        "small IN (1, 2, 3, 70000)",
        "small == true",
        "small != false",
        "level == \"ERROR\"",
        "level == \"error\"",
        "level == 50",
        "level == \"Warn\"",
        "level ICONTAINS \"warn\"",
        "level != \"INFO\"",
        "level > \"a\"",
        "level EXISTS",
        "text == \"café\"",
        "text == \"say \\\"hi\\\"\"",
        "text == 500",
        "text == true",
        "text CONTAINS \"v1\"",
        "text ICONTAINS \"AUTH\"",
        "text EXISTS",
        "@ts >= \"2026-11-28T02:00:00Z\"",
        "@ts < \"2026-11-28T00:10:00Z\"",
        "ts == \"not a time\"",
        "ts != \"not a time\"",
        "ts > 1795824200",
        "ts EXISTS",
        "http.status == 300",
        "http.status == 999",
        "`http.status` EXISTS",
        "http.m == \"GET\"",
        "flag == true",
        "flag == \"true\"",
        "\"café\"",
        "\"say \\\"hi\"",
        "text =~ \"^caf\"",
        "text =~ \"é\"",
        "n =~ \"^-?0\"",
        "level =~ \"(?i)^err\"",
        "ts !~ \"Z$\"",
        "http.m =~ \"^G\"",
        "missing EXISTS",
    ];

    #[test]
    fn an_awkward_file() {
        let mut rng = Rng(0xA11C_E5ED);
        let rows = 5 * BLOCK_RECORDS + 123;
        let lines: Vec<String> = (0..rows).map(|r| awkward(r, &mut rng)).collect();
        let file = File::kept(
            &lines,
            &[
                ("ts", StoredKind::Time),
                ("level", StoredKind::Level),
                ("n", StoredKind::Number),
                ("small", StoredKind::SmallInt),
                ("text", StoredKind::Category),
                ("flag", StoredKind::Category),
            ],
            "ts",
        );
        for search in AWKWARD {
            file.check(search);
        }
        for search in searches(&mut rng, AWKWARD, 150) {
            file.check(&search);
        }
    }

    /// Bare keys, which mean true; quoted values with escapes; repeated and
    /// missing keys.
    fn logfmt_line(r: usize, rng: &mut Rng) -> String {
        let mut parts = vec![format!(
            "ts=2026-11-28T00:{:02}:{:02}Z",
            (r / 60) % 60,
            r % 60
        )];
        parts.push(["level=info", "level=ERROR", "level=\"warn\"", "lvl=x"][rng.below(4)].into());
        parts.push(match rng.below(6) {
            0 => "msg=\"connection \\\"reset\\\" by peer\"".to_string(),
            1 => "msg=\"caf\\u00e9 closed\"".to_string(),
            2 => "msg=timeout".to_string(),
            _ => format!("msg=\"request {} done\"", rng.below(50)),
        });
        if rng.below(3) == 0 {
            parts.push("debug".into());
        }
        if rng.below(4) == 0 {
            parts.push(format!(
                "debug={}",
                ["true", "false", "\"true\""][rng.below(3)]
            ));
        }
        parts.push(format!("status={}", [200, 404, 500, 503][rng.below(4)]));
        if rng.below(5) == 0 {
            parts.push("status=999".into());
        }
        parts.join(" ")
    }

    const LOGFMT: &[&str] = &[
        "debug == true",
        "debug == \"true\"",
        "debug != true",
        "debug EXISTS",
        "NOT debug EXISTS",
        "msg CONTAINS \"reset\"",
        "msg == \"timeout\"",
        "msg =~ \"^caf\"",
        "\"\\\"reset\\\"\"",
        "\"café\"",
        "\"timeout\"",
        "status == 500",
        "status >= 500",
        "level == \"warn\"",
        "level ICONTAINS \"ERR\"",
        "@ts >= \"2026-11-28T00:30:00Z\"",
    ];

    #[test]
    fn logfmt_records() {
        let mut rng = Rng(0x1060_F417);
        let lines: Vec<String> = (0..3 * BLOCK_RECORDS)
            .map(|r| logfmt_line(r, &mut rng))
            .collect();
        let file = File::kept_as(
            Format::Logfmt,
            &lines,
            &[
                ("ts", StoredKind::Time),
                ("level", StoredKind::Level),
                ("status", StoredKind::SmallInt),
            ],
            "ts",
        );
        for search in LOGFMT {
            file.check(search);
        }
        for search in searches(&mut rng, LOGFMT, 100) {
            file.check(&search);
        }
    }

    #[test]
    fn a_text_column_that_fills_up() {
        let mut rng = Rng(0xF111);
        let lines: Vec<String> = (0..140_000)
            .map(|r| match rng.below(4) {
                0 => "{\"other\":1}".to_string(),
                1 => format!("{{\"text\":\"same{}\"}}", r % 3),
                _ => format!("{{\"text\":\"v{r}\"}}"),
            })
            .collect();
        let file = File::kept(&lines, &[("text", StoredKind::Category)], "ts");
        assert!(
            file.store.stats().any(|s| s.overflowed > 0),
            "the column should fill up"
        );
        for search in [
            "text == \"v69999\"",
            "text == \"same1\"",
            "text != \"same1\"",
            "text CONTAINS \"9\"",
            "text EXISTS",
            "NOT text EXISTS",
        ] {
            file.check(search);
        }
    }

    #[test]
    fn searches_that_cant_be_planned_say_why() {
        let query = Query::parse("x == 1 AND @ts > 1764316800")
            .unwrap()
            .unwrap();
        let schema = Schema {
            format: Format::Jsonl,
            header: None,
            timestamp: None,
        };
        let error = plan(&query, &schema).unwrap_err();
        assert_eq!(
            error.to_string(),
            "this file has no timestamp field for @ts"
        );
        assert_eq!(error.span, 11..27);
    }
}
