//! Stores generated logs in columns and checks every stored value against a
//! fresh decode of its record, and every block summary against the values.

#[cfg(test)]
mod stored {
    use bytesift_core::columns::store_all;
    use bytesift_core::csv::header_end;
    use bytesift_core::{
        choose_fields, find_records, record_fields, Cell, CsvHeader, Format, Key, Level,
        RecordRule, StoredKind, BLOCK_RECORDS,
    };
    use bytesift_gen::{generate, OutputFormat};

    fn check(format: Format, data: &[u8]) {
        let (start, header) = match format {
            Format::Csv => {
                let end = header_end(data, true).unwrap();
                (end, Some(CsvHeader::parse(&data[..end - 1])))
            }
            _ => (0, None),
        };
        let body = &data[start..];
        let rule = RecordRule::for_format(format);
        let records: Vec<&[u8]> = find_records(body, 0, usize::MAX, true, rule)
            .into_iter()
            .map(|r| &body[r])
            .collect();
        let fields = choose_fields(records.iter().copied(), format, header.as_ref());
        let chosen: Vec<_> = fields.iter().map(|f| (f.name.as_str(), f.kind)).collect();
        assert_eq!(
            chosen,
            [
                ("ts", StoredKind::Time),
                ("level", StoredKind::Level),
                ("service", StoredKind::Category),
                ("status", StoredKind::SmallInt),
                ("latency_ms", StoredKind::SmallInt),
                ("path", StoredKind::Category),
                ("message", StoredKind::Category),
            ],
            "{format:?}"
        );
        let store = store_all(records.iter().copied(), &fields, format);
        assert_eq!(store.rows(), records.len());

        for (row, record) in records.iter().enumerate() {
            let decoded: Vec<_> = record_fields(record, format).map(Result::unwrap).collect();
            for (col, spec) in fields.iter().enumerate() {
                let value = decoded
                    .iter()
                    .find(|f| match &f.key {
                        Key::Name(n) => n == &spec.name,
                        Key::Column(c) => Some(*c) == spec.column,
                    })
                    .map(|f| f.value)
                    .unwrap();
                let want = match spec.kind {
                    StoredKind::Time => Cell::Time(value.timestamp().unwrap()),
                    StoredKind::Level => {
                        Cell::Level(Level::parse(value.text().as_bytes()).unwrap())
                    }
                    StoredKind::SmallInt => Cell::Number(value.number().unwrap()),
                    StoredKind::Number => Cell::Number(f64::from(value.number().unwrap() as f32)),
                    StoredKind::Category => {
                        let text = value.text().into_owned();
                        assert_eq!(store.cell(row, col), Some(Cell::Text(&text)));
                        continue;
                    }
                };
                assert_eq!(
                    store.cell(row, col),
                    Some(want),
                    "{format:?} row {row} {}",
                    spec.name
                );
            }
        }

        let blocks = store.blocks();
        assert_eq!(blocks.len(), records.len().div_ceil(BLOCK_RECORDS));
        for (b, summary) in blocks.iter().enumerate() {
            let rows = b * BLOCK_RECORDS..((b + 1) * BLOCK_RECORDS).min(records.len());
            let times: Vec<i64> = rows
                .clone()
                .filter_map(|r| match store.cell(r, 0) {
                    Some(Cell::Time(t)) => Some(t),
                    _ => None,
                })
                .collect();
            let lo = *times.iter().min().unwrap();
            let hi = *times.iter().max().unwrap();
            assert_eq!(summary.time, Some((lo, hi)));
            let levels = rows.clone().fold(0u8, |acc, r| match store.cell(r, 1) {
                Some(Cell::Level(l)) => acc | l.bit(),
                _ => acc,
            });
            assert_eq!(summary.levels, levels);
            let statuses: Vec<f64> = rows
                .filter_map(|r| match store.cell(r, 3) {
                    Some(Cell::Number(n)) => Some(n),
                    _ => None,
                })
                .collect();
            let range = statuses
                .iter()
                .fold((f64::MAX, f64::MIN), |(l, h), &n| (l.min(n), h.max(n)));
            assert_eq!(summary.ranges[3], Some(range));
            assert_eq!(summary.ranges[2], None);
        }
        assert!(store
            .stats()
            .all(|s| s.missing == 0 && s.overflowed == 0 && s.out_of_range == 0));
        // 15 bytes of values and 7 missing-marker bits per record, plus the
        // unfilled part of each column's last page, which in a sample this
        // small is up to 4 more bytes per record.
        let per_record = store.heap_bytes() as f64 / records.len() as f64;
        assert!(per_record < 21.0, "{per_record} bytes per record");
    }

    /// Values missing in every block, the first and last rows of blocks
    /// included, must read back as missing.
    #[test]
    fn missing_values_stay_missing_in_every_block() {
        use bytesift_core::FieldSpec;
        let fields = [
            FieldSpec {
                name: "n".into(),
                column: None,
                kind: StoredKind::SmallInt,
            },
            FieldSpec {
                name: "s".into(),
                column: None,
                kind: StoredKind::Category,
            },
        ];
        let rows = 3 * BLOCK_RECORDS + 10;
        let gap = |r: usize| r % 997 == 0 || r % BLOCK_RECORDS == 0 || r % BLOCK_RECORDS == 4095;
        let lines: Vec<String> = (0..rows)
            .map(|r| match gap(r) {
                true => "{\"other\":1}".to_string(),
                false => format!("{{\"n\":{},\"s\":\"v{}\"}}", r % 100, r % 7),
            })
            .collect();
        let store = store_all(lines.iter().map(|l| l.as_bytes()), &fields, Format::Jsonl);
        for r in 0..rows {
            let want = (!gap(r)).then_some(Cell::Number((r % 100) as f64));
            assert_eq!(store.cell(r, 0), want, "row {r}");
            assert_eq!(store.cell(r, 1).is_none(), gap(r), "row {r}");
        }
    }

    #[test]
    fn jsonl_columns_match_their_records() {
        let mut data = Vec::new();
        generate(OutputFormat::Jsonl, 3, 3_000_000, &mut data).unwrap();
        check(Format::Jsonl, &data);
    }

    #[test]
    fn csv_columns_match_their_records() {
        let mut data = Vec::new();
        generate(OutputFormat::Csv, 3, 3_000_000, &mut data).unwrap();
        check(Format::Csv, &data);
    }
}
