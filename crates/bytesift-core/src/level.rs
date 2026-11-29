//! Log levels, read from the many ways loggers write them.

/// The seven levels every log level is mapped onto, from least to most severe.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
#[repr(u8)]
pub enum Level {
    /// `trace`, `trc`, 10.
    Trace = 0,
    /// `debug`, `dbg`, 20.
    Debug = 1,
    /// `info`, `inf`, `information`, `informational`, `notice`, 30.
    Info = 2,
    /// `warn`, `wrn`, `warning`, 40.
    Warn = 3,
    /// `error`, `err`, `eror`, 50.
    Error = 4,
    /// `fatal`, `ftl`, `critical`, `crit`, `panic`, `emerg`, `emergency`,
    /// `alert`, 60.
    Fatal = 5,
    /// A level field whose value is none of the above.
    Other = 6,
}

impl Level {
    /// All levels, in order.
    pub const ALL: [Level; 7] = [
        Level::Trace,
        Level::Debug,
        Level::Info,
        Level::Warn,
        Level::Error,
        Level::Fatal,
        Level::Other,
    ];

    /// Reads any spelling listed on the variants, in any case. The numbers
    /// are pino's and bunyan's. `None` if `text` is not a level.
    pub fn parse(text: &[u8]) -> Option<Level> {
        let mut lower = [0u8; 16];
        let text = text.trim_ascii();
        let slot = lower.get_mut(..text.len())?;
        slot.copy_from_slice(text);
        slot.make_ascii_lowercase();
        Some(match &*slot {
            b"trace" | b"trc" | b"10" => Level::Trace,
            b"debug" | b"dbg" | b"20" => Level::Debug,
            b"info" | b"inf" | b"information" | b"informational" | b"notice" | b"30" => Level::Info,
            b"warn" | b"wrn" | b"warning" | b"40" => Level::Warn,
            b"error" | b"err" | b"eror" | b"50" => Level::Error,
            b"fatal" | b"ftl" | b"critical" | b"crit" | b"panic" | b"emerg" | b"emergency"
            | b"alert" | b"60" => Level::Fatal,
            _ => return None,
        })
    }

    /// Lower-case name.
    pub fn as_str(self) -> &'static str {
        match self {
            Level::Trace => "trace",
            Level::Debug => "debug",
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
            Level::Fatal => "fatal",
            Level::Other => "other",
        }
    }

    /// Inverse of `level as u8`; `None` above 6.
    pub fn from_u8(n: u8) -> Option<Level> {
        Level::ALL.get(usize::from(n)).copied()
    }

    /// This level's bit in a set of levels kept as one byte.
    pub fn bit(self) -> u8 {
        1 << (self as u8)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_common_spellings() {
        for (text, want) in [
            ("INFO", Level::Info),
            (" Warning ", Level::Warn),
            ("err", Level::Error),
            ("CRITICAL", Level::Fatal),
            ("notice", Level::Info),
            ("50", Level::Error),
        ] {
            assert_eq!(Level::parse(text.as_bytes()), Some(want), "{text}");
        }
        for not_level in [
            "",
            "infos",
            "200",
            "informational!",
            "x".repeat(40).as_str(),
        ] {
            assert_eq!(Level::parse(not_level.as_bytes()), None, "{not_level}");
        }
    }

    #[test]
    fn byte_form_round_trips() {
        for level in Level::ALL {
            assert_eq!(Level::from_u8(level as u8), Some(level));
        }
        assert_eq!(Level::from_u8(7), None);
    }
}
