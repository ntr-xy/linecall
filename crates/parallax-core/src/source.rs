//! Source locator: which stream a feed watches. It is kept out of the spec (streams rotate their ids; the spec names
//! the camera by its view), so the oracle stores it on the Feed and snapshots it onto each Round.
//!
//! ```text
//! binary  platform:u8 || id_len:u8 || id[32]   (34 bytes; the id's bytes, then zeros)
//! text    "<platform name>:<id>"                 e.g. youtube:ErHJBXTmm2Q
//! ```
//!
//! A [`SourceLocator`] can only be built through a check, so every one holds a known platform and an id of exactly
//! that platform's length and alphabet. A refusal names the first check that fails, in this order:
//!
//! - binary: length, platform code, id_len ≤ 32, zero padding, then the id;
//! - text: a `:` separator, platform name (split at the first `:`), then the id;
//! - the id: every byte in the platform's alphabet, then the platform's length.
//!
//! Locked by `vectors/source.json`, which `@parallax/core` (packages/core/src/source.ts, also the JSON form) passes too.
//!
//! On chain: this crate stays Borsh-free, so a program declares its own account struct with the binary form's fields
//! (`platform: u8, id_len: u8, id: [u8; SOURCE_ID_CAPACITY]`, the layout above) and converts through
//! [`SourceLocator::from_parts`] on the way in and [`Platform::code`] of [`SourceLocator::platform`],
//! [`SourceLocator::id_len`] and [`SourceLocator::id_field`] on the way out.

use core::fmt::{self, Write};
use core::str::FromStr;

/// Length of the binary form.
pub const SOURCE_LEN: usize = 2 + SOURCE_ID_CAPACITY;
/// Bytes reserved for an id in the binary form.
pub const SOURCE_ID_CAPACITY: usize = 32;

/// A streaming platform. The u8 code is the binary form's first byte (append-only; codes never change).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum Platform {
    /// A YouTube live stream; the id is the 11-character video id.
    YouTube = 1,
}

impl Platform {
    pub const ALL: [Platform; 1] = [Self::YouTube];

    pub const fn code(self) -> u8 {
        self as u8
    }

    /// The name in the text and JSON forms.
    pub const fn name(self) -> &'static str {
        match self {
            Self::YouTube => "youtube",
        }
    }

    /// The exact length of this platform's ids, in bytes (one byte per character: every alphabet is ASCII).
    pub const fn id_len(self) -> usize {
        match self {
            Self::YouTube => 11,
        }
    }

    /// Whether `b` may appear in this platform's ids.
    pub const fn allows(self, b: u8) -> bool {
        match self {
            Self::YouTube => b.is_ascii_alphanumeric() || b == b'_' || b == b'-',
        }
    }

    pub fn from_code(code: u8) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.code() == code)
    }

    pub fn from_name(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|p| p.name() == name)
    }
}

// Every platform's ids fit the binary form, and every alphabet is ASCII, so a checked id is one character per byte.
const _: () = {
    let mut i = 0;
    while i < Platform::ALL.len() {
        let p = Platform::ALL[i];
        assert!(p.id_len() <= SOURCE_ID_CAPACITY);
        let mut b = 0x80u8;
        loop {
            assert!(!p.allows(b));
            if b == u8::MAX {
                break;
            }
            b += 1;
        }
        i += 1;
    }
};

/// Why a locator was refused.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum SourceError {
    /// The binary form is not [`SOURCE_LEN`] bytes.
    Length { len: usize },
    /// The text form has no `:` between platform and id.
    NoSeparator,
    /// The platform code or name is not one this version knows.
    UnknownPlatform,
    /// `id_len` exceeds [`SOURCE_ID_CAPACITY`], or the id is not its platform's length.
    IdLength { len: usize },
    /// Byte `index` of the binary id field, at or after `id_len`, is not zero.
    Padding { index: usize },
    /// Byte `index` of the id is outside its platform's alphabet.
    IdChar { index: usize },
}

/// A checked source locator.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub struct SourceLocator {
    platform: Platform,
    id_len: u8,
    id: [u8; SOURCE_ID_CAPACITY],
}

impl SourceLocator {
    /// A locator for `id` on `platform`.
    pub fn new(platform: Platform, id: &str) -> Result<Self, SourceError> {
        let id = id.as_bytes();
        check_id(platform, id)?;
        let mut field = [0u8; SOURCE_ID_CAPACITY];
        field[..id.len()].copy_from_slice(id);
        Ok(Self { platform, id_len: id.len() as u8, id: field })
    }

    /// From the binary form's fields, as an on-chain account stores them.
    pub fn from_parts(platform: u8, id_len: u8, id: [u8; SOURCE_ID_CAPACITY]) -> Result<Self, SourceError> {
        let platform = Platform::from_code(platform).ok_or(SourceError::UnknownPlatform)?;
        let len = id_len as usize;
        if len > SOURCE_ID_CAPACITY {
            return Err(SourceError::IdLength { len });
        }
        if let Some(at) = id[len..].iter().position(|&b| b != 0) {
            return Err(SourceError::Padding { index: len + at });
        }
        check_id(platform, &id[..len])?;
        Ok(Self { platform, id_len, id })
    }

    /// From the binary form.
    pub fn decode(bytes: &[u8]) -> Result<Self, SourceError> {
        let bytes: &[u8; SOURCE_LEN] = bytes.try_into().map_err(|_| SourceError::Length { len: bytes.len() })?;
        let mut id = [0u8; SOURCE_ID_CAPACITY];
        id.copy_from_slice(&bytes[2..]);
        Self::from_parts(bytes[0], bytes[1], id)
    }

    /// The binary form.
    pub fn encode(&self) -> [u8; SOURCE_LEN] {
        let mut out = [0u8; SOURCE_LEN];
        out[0] = self.platform.code();
        out[1] = self.id_len;
        out[2..].copy_from_slice(&self.id);
        out
    }

    /// From the text form `<platform name>:<id>`.
    pub fn parse(text: &str) -> Result<Self, SourceError> {
        let (name, id) = text.split_once(':').ok_or(SourceError::NoSeparator)?;
        Self::new(Platform::from_name(name).ok_or(SourceError::UnknownPlatform)?, id)
    }

    pub fn platform(&self) -> Platform {
        self.platform
    }

    /// The binary form's `id_len` field.
    pub fn id_len(&self) -> u8 {
        self.id_len
    }

    /// The binary form's `id` field: the id's bytes, then zeros.
    pub fn id_field(&self) -> &[u8; SOURCE_ID_CAPACITY] {
        &self.id
    }

    /// The id's bytes, without the padding: ASCII characters of the platform's alphabet.
    pub fn id_bytes(&self) -> &[u8] {
        &self.id[..self.id_len as usize]
    }
}

/// The text form.
impl fmt::Display for SourceLocator {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.platform.name())?;
        f.write_char(':')?;
        // Each byte is an ASCII character (alphabets are checked ASCII at compile time above).
        self.id_bytes().iter().try_for_each(|&b| f.write_char(char::from(b)))
    }
}

impl FromStr for SourceLocator {
    type Err = SourceError;

    fn from_str(text: &str) -> Result<Self, SourceError> {
        Self::parse(text)
    }
}

/// The one id rule: every byte in the platform's alphabet, then exactly the platform's length.
fn check_id(platform: Platform, id: &[u8]) -> Result<(), SourceError> {
    if let Some(index) = id.iter().position(|&b| !platform.allows(b)) {
        return Err(SourceError::IdChar { index });
    }
    if id.len() != platform.id_len() {
        return Err(SourceError::IdLength { len: id.len() });
    }
    Ok(())
}
