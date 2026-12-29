//! 协商参数不能被同一对象中后出现的同名字段覆盖，包括转义后的同名键。
use serde::{
    Deserialize, Deserializer,
    de::{Error, MapAccess, SeqAccess, Visitor},
};
use serde_json::{Map, Value};
use std::fmt;

pub fn settings<'de, D: Deserializer<'de>>(input: D) -> Result<Option<Value>, D::Error> {
    Ok(Option::<Unique>::deserialize(input)?.map(|inner| inner.0))
}

pub fn parse(input: &[u8]) -> crate::Result<Value> {
    serde_json::from_slice::<Unique>(input)
        .map(|inner| inner.0)
        .map_err(|_| "BAD_MESSAGE")
}

struct Unique(Value);

impl<'de> Deserialize<'de> for Unique {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        input.deserialize_any(Strict).map(Self)
    }
}

struct Strict;

impl<'de> Visitor<'de> for Strict {
    type Value = Value;

    fn expecting(&self, formatter: &mut fmt::Formatter) -> fmt::Result {
        formatter.write_str("JSON with unique object keys")
    }

    fn visit_unit<E>(self) -> Result<Value, E> {
        Ok(Value::Null)
    }
    fn visit_bool<E>(self, v: bool) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_str<E>(self, v: &str) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_u64<E>(self, v: u64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_i64<E>(self, v: i64) -> Result<Value, E> {
        Ok(v.into())
    }
    fn visit_f64<E>(self, v: f64) -> Result<Value, E> {
        Ok(v.into())
    }

    fn visit_seq<A: SeqAccess<'de>>(self, mut seq: A) -> Result<Value, A::Error> {
        let mut values = Vec::new();
        while let Some(Unique(value)) = seq.next_element()? {
            values.push(value);
        }
        Ok(Value::Array(values))
    }

    fn visit_map<A: MapAccess<'de>>(self, mut object: A) -> Result<Value, A::Error> {
        let mut values = Map::new();
        while let Some(key) = object.next_key::<String>()? {
            if values.contains_key(&key) {
                return Err(A::Error::custom("DUPLICATE_FIELD"));
            }
            values.insert(key, object.next_value::<Unique>()?.0);
        }
        Ok(Value::Object(values))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn recursively_checks_session_and_start_fields() {
        assert!(parse(br#"{"session":[{"x":1,"\u0078":2}]}"#).is_err());
        let sample = br#"{"session":[null,"id",true,-1,2,0.12998254763140617]}"#;
        assert_eq!(parse(sample), Ok(serde_json::from_slice(sample).unwrap()));
        let start = br#"{"type":"start","mode":"turn","url":"wss://example.org","version":1,"settings":{"k_user":1,"k_user":2}}"#;
        assert!(serde_json::from_slice::<crate::wire::Start>(start).is_err());
    }
}
