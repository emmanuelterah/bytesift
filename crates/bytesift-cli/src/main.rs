//! `bytesift index <file>`     index a file, print records, time and MB/s
//! `bytesift row <file> <n>`   print record n (0-based)
//! `bytesift sniff <file>`     print the detected format
//!
//! Reads in 4 MB chunks, the same size the browser shards use, so native and
//! WASM numbers are comparable.

use bytesift_core::{nth_record, sniff, NewlineIndexer, SparseIndex};
use std::fs::File;
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::process::ExitCode;
use std::time::Instant;

const CHUNK: usize = 4 * 1024 * 1024;

fn main() -> ExitCode {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let result = match args
        .iter()
        .map(String::as_str)
        .collect::<Vec<_>>()
        .as_slice()
    {
        ["index", path] => cmd_index(path),
        ["row", path, n] => match n.parse::<u64>() {
            Ok(n) => cmd_row(path, n),
            Err(_) => Err(io::Error::other(
                "row number must be a non-negative integer",
            )),
        },
        ["sniff", path] => cmd_sniff(path),
        _ => {
            eprintln!("usage:\n  bytesift index <file>\n  bytesift row <file> <n>\n  bytesift sniff <file>");
            return ExitCode::from(2);
        }
    };
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("error: {e}");
            ExitCode::FAILURE
        }
    }
}

fn build_index(path: &str) -> io::Result<(SparseIndex, f64)> {
    let mut f = File::open(path)?;
    let mut buf = vec![0u8; CHUNK];
    let mut ix = NewlineIndexer::new(0);
    let t0 = Instant::now();
    loop {
        let n = f.read(&mut buf)?;
        if n == 0 {
            break;
        }
        ix.push(&buf[..n]);
    }
    let idx = ix.finish();
    Ok((idx, t0.elapsed().as_secs_f64()))
}

fn cmd_index(path: &str) -> io::Result<()> {
    let (idx, secs) = build_index(path)?;
    let mb = idx.end as f64 / (1024.0 * 1024.0);
    let mut out = io::stdout().lock();
    writeln!(out, "bytes       {}", idx.end)?;
    writeln!(out, "records     {}", idx.records)?;
    writeln!(out, "checkpoints {}", idx.checkpoints.len())?;
    writeln!(
        out,
        "index heap  {:.1} KB",
        idx.heap_bytes() as f64 / 1024.0
    )?;
    writeln!(out, "elapsed     {:.3} s", secs)?;
    writeln!(out, "throughput  {:.0} MB/s", mb / secs.max(1e-9))?;
    Ok(())
}

fn cmd_row(path: &str, row: u64) -> io::Result<()> {
    let (idx, _) = build_index(path)?;
    let (off, skip) = idx
        .locate(row)
        .ok_or_else(|| io::Error::other(format!("row {row} out of range (0..{})", idx.records)))?;
    let mut f = File::open(path)?;
    f.seek(SeekFrom::Start(off))?;
    let mut window = 64 * 1024;
    loop {
        let mut buf = Vec::with_capacity(window);
        (&mut f).take(window as u64).read_to_end(&mut buf)?;
        let at_eof = off + buf.len() as u64 >= idx.end;
        if let Some(rec) = nth_record(&buf, skip, at_eof) {
            io::stdout().write_all(rec)?;
            io::stdout().write_all(b"\n")?;
            return Ok(());
        }
        if at_eof {
            return Err(io::Error::other("record not found before end of file"));
        }
        window *= 4;
        f.seek(SeekFrom::Start(off))?;
    }
}

fn cmd_sniff(path: &str) -> io::Result<()> {
    let mut f = File::open(path)?;
    let mut buf = Vec::with_capacity(1 << 20);
    (&mut f).take(1 << 20).read_to_end(&mut buf)?;
    println!("{}", sniff(&buf).as_str());
    Ok(())
}
