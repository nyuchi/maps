//! JSON helpers that print like JavaScript's `JSON.stringify`.

use serde_json::{Map, Number, Value};

/// A number that prints as JavaScript prints it: a whole value has no ".0".
#[must_use]
pub fn num(n: f64) -> Value {
    if n.is_finite() && n.fract() == 0.0 && n.abs() < 9.0e15 {
        // The cast is exact: the value is whole and well inside i64.
        #[allow(clippy::cast_possible_truncation)]
        return Value::Number(Number::from(n as i64));
    }
    Number::from_f64(n).map_or(Value::Null, Value::Number)
}

/// Compact serialisation (no spaces), keys in insertion order.
///
/// # Panics
/// Never: a `Value` always serialises.
#[must_use]
pub fn to_string(value: &Value) -> String {
    serde_json::to_string(value).expect("a Value always serialises")
}

/// An object from ordered pairs.
#[must_use]
pub fn object<const N: usize>(pairs: [(&str, Value); N]) -> Value {
    let mut map = Map::new();
    for (k, v) in pairs {
        map.insert(k.to_string(), v);
    }
    Value::Object(map)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn whole_numbers_have_no_fraction() {
        assert_eq!(to_string(&num(180.0)), "180");
        assert_eq!(to_string(&num(-0.0)), "0");
        assert_eq!(to_string(&num(-85.0511)), "-85.0511");
        assert_eq!(to_string(&num(0.1)), "0.1");
    }
}
