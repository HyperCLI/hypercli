// SPDX-License-Identifier: Apache-2.0
// Adapted for the HyperCLI Rust SDK.
//! Strict canonical base64url: no padding, no standard alphabet, and a
//! decoder that rejects every non-canonical spelling with one
//! undifferentiated error.
//!
//! The strictness is not cosmetic. Kids and nonces are computed over
//! decoded canonical bytes, and two stacks' decoders must agree or a
//! cross-stack decode difference becomes a partition in what parses
//! (pin P4/P9; fixture F9).

use crate::private::error::Error;

const ALPHABET: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// Encode to canonical base64url without padding.
pub fn encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let word = (u32::from(chunk[0]) << 16)
            | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
            | u32::from(*chunk.get(2).unwrap_or(&0));
        let quanta = [
            ALPHABET[(word >> 18) as usize & 63],
            ALPHABET[(word >> 12) as usize & 63],
            ALPHABET[(word >> 6) as usize & 63],
            ALPHABET[word as usize & 63],
        ];
        let keep = match chunk.len() {
            1 => 2,
            2 => 3,
            _ => 4,
        };
        out.push_str(std::str::from_utf8(&quanta[..keep]).expect("alphabet is ascii"));
    }
    out
}

/// Decode canonical base64url. Padding, characters from the standard
/// alphabet (`+`, `/`, `=`), a trailing short quantum, and non-canonical
/// trailing bits are all rejected with the same [`Error::Encoding`] —
/// never a distinct signal.
pub fn decode(text: &str) -> Result<Vec<u8>, Error> {
    let bytes = text.as_bytes();
    if bytes.is_empty() || bytes.len() % 4 == 1 {
        return Err(Error::Encoding);
    }
    let mut out = Vec::with_capacity(bytes.len() * 3 / 4);
    let group_count = bytes.len().div_ceil(4);
    for (index, group) in bytes.chunks(4).enumerate() {
        let last = index + 1 == group_count;
        if group.len() != 4 && !last {
            return Err(Error::Encoding);
        }
        let mut word: u32 = 0;
        for symbol in group {
            word = (word << 6) | u32::from(decode_symbol(*symbol)?);
        }
        // A short final quantum carries its payload in the high bits; the
        // low slack bits must be zero for the encoding to be canonical.
        let (byte_count, slack_bits) = match group.len() {
            4 => (3, 0),
            3 => (2, 2),
            2 => (1, 4),
            _ => return Err(Error::Encoding),
        };
        if slack_bits > 0 && (word & ((1 << slack_bits) - 1)) != 0 {
            return Err(Error::Encoding);
        }
        // The word occupies the high 6*len bits of the 24-bit packing.
        let packed = word << (24 - 6 * group.len());
        out.extend_from_slice(&packed.to_be_bytes()[1..]);
        out.truncate(out.len() - (3 - byte_count));
    }
    Ok(out)
}

fn decode_symbol(symbol: u8) -> Result<u8, Error> {
    match symbol {
        b'A'..=b'Z' => Ok(symbol - b'A'),
        b'a'..=b'z' => Ok(symbol - b'a' + 26),
        b'0'..=b'9' => Ok(symbol - b'0' + 52),
        b'-' => Ok(62),
        b'_' => Ok(63),
        _ => Err(Error::Encoding),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn round_trips_canonical_values() {
        for case in [
            &b"f"[..],
            b"fo",
            b"foo",
            b"foob",
            b"fooba",
            b"foobar",
            &[0u8; 32],
            &[0xff; 48],
        ] {
            let encoded = encode(case);
            assert!(!encoded.contains('='));
            assert_eq!(decode(&encoded).expect("canonical"), case);
        }
    }

    #[test]
    fn rejects_padding_and_standard_alphabet() {
        assert!(decode("").is_err());
        assert!(decode("QQ==").is_err());
        assert!(decode("QQ=").is_err());
        assert!(decode("a+b/").is_err());
        assert!(decode("AA=A").is_err());
    }

    #[test]
    fn rejects_non_canonical_trailing_bits() {
        // The canonical one-byte spellings: the second char carries the
        // low 2 bits of the byte plus zero slack (so it is one of
        // A/E/I/M at the first slot). "QQ" -> 'A'; "RA" -> 'D'.
        assert_eq!(decode("QQ").expect("canonical"), vec![b'A']);
        assert_eq!(decode("RA").expect("canonical"), vec![b'D']);
        // Non-zero trailing bits in the same lengths: refused.
        assert!(decode("QR").is_err());
        assert!(decode("QS").is_err());
        // Two-byte spellings: "QUI" -> "AB"; a non-canonical trailing
        // pair is refused.
        assert_eq!(decode("QUI").expect("canonical"), vec![b'A', b'B']);
        assert!(decode("QUJ").is_err());
    }

    #[test]
    fn rejects_stray_lengths() {
        assert!(decode("A").is_err());
        assert!(decode("AAAAA").is_err());
    }
}
