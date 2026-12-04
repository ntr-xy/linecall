//! Outcome of one verifier's reading of one window. The string names are the Reading JSON `status`;
//! the u8 codes are what the commitment and the oracle's Commit account carry. Table locked by `vectors/status.json`.

/// What a verifier observed for a window.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[repr(u8)]
pub enum ReadingStatus {
    /// The window was read; the value is meaningful.
    Ok = 0,
    /// The camera view did not match the spec's reference view.
    ViewMismatch = 1,
    /// Segments covering the window were unavailable or invalid.
    MissingSegments = 2,
    /// The stream could not be resolved at all.
    FeedDown = 3,
}

impl ReadingStatus {
    pub const ALL: [ReadingStatus; 4] = [Self::Ok, Self::ViewMismatch, Self::MissingSegments, Self::FeedDown];

    pub const fn code(self) -> u8 {
        self as u8
    }

    /// The Reading JSON name.
    pub const fn name(self) -> &'static str {
        match self {
            Self::Ok => "ok",
            Self::ViewMismatch => "view_mismatch",
            Self::MissingSegments => "missing_segments",
            Self::FeedDown => "feed_down",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct UnknownStatus(pub u8);

impl TryFrom<u8> for ReadingStatus {
    type Error = UnknownStatus;

    fn try_from(code: u8) -> Result<Self, UnknownStatus> {
        Self::ALL.into_iter().find(|s| s.code() == code).ok_or(UnknownStatus(code))
    }
}
