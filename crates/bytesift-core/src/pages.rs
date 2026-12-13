//! Arrays that grow a fixed-size page at a time.
//!
//! WebAssembly memory is never given back, so a `Vec` doubling from 64 MB to
//! 128 MB would keep 192 MB reserved for good. Pages only ever add what they
//! need, and the waste is under one page per array.

/// Values per page: one block of records, so a page of `u32` is 16 KB and a
/// small file doesn't reserve much per column.
pub const PAGE: usize = 4096;

/// A growable array of `T` stored in fixed pages of `N` values.
#[derive(Debug, Clone, Default)]
pub struct Pages<T, const N: usize = PAGE> {
    pages: Vec<Box<[T]>>,
    len: usize,
}

impl<T: Copy + Default, const N: usize> Pages<T, N> {
    /// No pages until the first push.
    pub fn new() -> Self {
        Self {
            pages: Vec::new(),
            len: 0,
        }
    }

    /// Appends `value`, adding a page when the last one is full.
    pub fn push(&mut self, value: T) {
        let slot = self.len % N;
        if slot == 0 {
            self.pages.push(vec![T::default(); N].into_boxed_slice());
        }
        if let Some(cell) = self.pages.last_mut().and_then(|p| p.get_mut(slot)) {
            *cell = value;
        }
        self.len += 1;
    }

    /// `None` past the end.
    pub fn get(&self, index: usize) -> Option<T> {
        if index >= self.len {
            return None;
        }
        self.pages.get(index / N)?.get(index % N).copied()
    }

    /// Overwrites a value already pushed; does nothing past the end.
    pub fn set(&mut self, index: usize, value: T) {
        if index < self.len {
            if let Some(cell) = self
                .pages
                .get_mut(index / N)
                .and_then(|p| p.get_mut(index % N))
            {
                *cell = value;
            }
        }
    }

    /// Values pushed.
    pub fn len(&self) -> usize {
        self.len
    }

    /// Nothing pushed yet.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// Heap bytes held, whole pages included.
    pub fn heap_bytes(&self) -> usize {
        self.pages.len() * N * core::mem::size_of::<T>()
            + self.pages.capacity() * core::mem::size_of::<Box<[T]>>()
    }

    /// The filled part of page `index`; `None` past the last page.
    pub fn page(&self, index: usize) -> Option<&[T]> {
        let filled = self.len.checked_sub(index * N)?.min(N);
        self.pages.get(index)?.get(..filled)
    }

    /// Every value in order.
    pub fn iter(&self) -> impl Iterator<Item = T> + '_ {
        self.pages
            .iter()
            .flat_map(|p| p.iter().copied())
            .take(self.len)
    }
}

/// One bit per record, set where a value is missing. A page is one block's
/// bits: 64 words of 64.
#[derive(Debug, Clone, Default)]
pub struct Bits {
    words: Pages<u64, { PAGE / 64 }>,
    len: usize,
}

impl Bits {
    /// Empty.
    pub fn new() -> Self {
        Self::default()
    }

    /// Appends one bit.
    pub fn push(&mut self, set: bool) {
        let bit = self.len % 64;
        if bit == 0 {
            self.words.push(0);
        }
        if set {
            let word = self.len / 64;
            let old = self.words.get(word).unwrap_or(0);
            self.words.set(word, old | (1 << bit));
        }
        self.len += 1;
    }

    /// False past the end.
    pub fn get(&self, index: usize) -> bool {
        index < self.len
            && self
                .words
                .get(index / 64)
                .is_some_and(|w| w & (1 << (index % 64)) != 0)
    }

    /// The words holding bits `index * PAGE` up to the next page, bit `i` of
    /// word `w` being bit `w * 64 + i` of the page; `None` past the end.
    pub fn page(&self, index: usize) -> Option<&[u64]> {
        self.words.page(index)
    }

    /// How many bits are set.
    pub fn count(&self) -> usize {
        self.words.iter().map(|w| w.count_ones() as usize).sum()
    }

    /// Heap bytes held.
    pub fn heap_bytes(&self) -> usize {
        self.words.heap_bytes()
    }

    /// Bits pushed.
    pub fn len(&self) -> usize {
        self.len
    }

    /// Nothing pushed yet.
    pub fn is_empty(&self) -> bool {
        self.len == 0
    }

    /// The words holding every bit, in order, for saving.
    pub fn words(&self) -> impl Iterator<Item = u64> + '_ {
        self.words.iter()
    }

    /// `len` bits from the words [`words`](Self::words) gave, bits past `len`
    /// cleared; `None` if there are too few or too many words.
    pub fn from_words(words: impl IntoIterator<Item = u64>, len: usize) -> Option<Self> {
        let mut out = Self::default();
        for word in words {
            out.words.push(word);
        }
        if out.words.len() != len.div_ceil(64) {
            return None;
        }
        if len % 64 != 0 {
            let last = out.words.len() - 1;
            let w = out.words.get(last).unwrap_or(0);
            out.words.set(last, w & ((1u64 << (len % 64)) - 1));
        }
        out.len = len;
        Some(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_grow_without_moving_old_values() {
        let mut p: Pages<u32> = Pages::new();
        for i in 0..(PAGE as u32 * 2 + 5) {
            p.push(i);
        }
        assert_eq!(p.len(), PAGE * 2 + 5);
        assert_eq!(p.get(PAGE), Some(PAGE as u32));
        assert_eq!(p.get(PAGE * 2 + 5), None);
        assert_eq!(p.iter().count(), PAGE * 2 + 5);
        p.set(3, 99);
        assert_eq!(p.get(3), Some(99));
        assert_eq!(p.heap_bytes() / (PAGE * 4), 3);
    }

    #[test]
    fn pages_hand_out_their_filled_part() {
        let mut p: Pages<u8, 4> = Pages::new();
        for i in 0..6 {
            p.push(i);
        }
        assert_eq!(p.page(0), Some(&[0, 1, 2, 3][..]));
        assert_eq!(p.page(1), Some(&[4, 5][..]));
        assert_eq!(p.page(2), None);
    }

    #[test]
    fn bits_record_each_position() {
        let mut b = Bits::new();
        for i in 0..200 {
            b.push(i % 3 == 0);
        }
        assert!(b.get(0) && !b.get(1) && b.get(198) && !b.get(200));
        assert_eq!(b.count(), 67);
    }

    #[test]
    fn bits_past_the_first_page_are_kept() {
        let mut b = Bits::new();
        for i in 0..3 * PAGE + 7 {
            b.push(i % 1000 == 999);
        }
        for i in 0..3 * PAGE + 7 {
            assert_eq!(b.get(i), i % 1000 == 999, "bit {i}");
        }
        assert_eq!(b.count(), (3 * PAGE + 7) / 1000);
    }

    #[test]
    fn set_reaches_every_page_of_small_pages() {
        let mut p: Pages<u8, 4> = Pages::new();
        for _ in 0..10 {
            p.push(0);
        }
        p.set(9, 7);
        assert_eq!(p.get(9), Some(7));
    }
}
