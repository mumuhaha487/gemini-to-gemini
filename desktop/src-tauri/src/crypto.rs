use hmac::{Hmac, Mac};
use serde_json::Value;
use sha2::{Digest, Sha256};

type HmacSha256 = Hmac<Sha256>;

/// Derives the shared HMAC key (`SHA256(salt + ":" + secret)`) matching Master `bridge-store.mjs`.
pub fn derive_mac_key(salt: &str, host_secret: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(format!("{salt}:{host_secret}").as_bytes());
    hex::encode(hasher.finalize())
}

fn canonicalize_value(val: &Value) -> String {
    match val {
        Value::Null => "null".to_string(),
        Value::Bool(b) => if *b { "true" } else { "false" }.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => serde_json::to_string(s).unwrap_or_else(|_| "\"\"".to_string()),
        Value::Array(arr) => {
            let items: Vec<String> = arr.iter().map(canonicalize_value).collect();
            format!("[{}]", items.join(","))
        }
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let parts: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let k_json = serde_json::to_string(k).unwrap_or_else(|_| "\"\"".to_string());
                    let v_json = canonicalize_value(&map[k]);
                    format!("{k_json}:{v_json}")
                })
                .collect();
            format!("{{{}}}", parts.join(","))
        }
    }
}

/// Canonical JSON serialization with lexicographically sorted object keys,
/// 100% wire-compatible with Node `bridge-store.mjs` `canonicalizeArgs`:
/// top-level `null` serializes as `"{}"`, while nested `null` inside objects or arrays serializes as `"null"`.
pub fn canonicalize_json(val: &Value) -> String {
    match val {
        Value::Null => "{}".to_string(),
        other => canonicalize_value(other),
    }
}

/// Computes `HMAC-SHA256(mac_key, call_id\ntimestamp\nnonce\naction\ncanonicalArgs)`.
pub fn compute_bridge_hmac(
    mac_key: &str,
    call_id: &str,
    timestamp: &str,
    nonce: &str,
    action: &str,
    args: &Value,
) -> String {
    let args_str = match args {
        Value::String(s) => s.clone(),
        other => canonicalize_json(other),
    };
    let payload = format!("{call_id}\n{timestamp}\n{nonce}\n{action}\n{args_str}");
    let mut mac =
        HmacSha256::new_from_slice(mac_key.as_bytes()).expect("HMAC accepts key of any size");
    mac.update(payload.as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

/// Constant-time comparison for hex signatures.
pub fn constant_time_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.is_empty() || ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (x, y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn canonicalize_and_hmac_are_deterministic_and_sorted() {
        let a = json!({ "b": 2, "a": 1 });
        let b = json!({ "a": 1, "b": 2 });
        assert_eq!(canonicalize_json(&a), "{\"a\":1,\"b\":2}");
        assert_eq!(canonicalize_json(&a), canonicalize_json(&b));

        // Top-level null -> "{}", nested null in object & array -> "null" (100% Node parity)
        assert_eq!(canonicalize_json(&Value::Null), "{}");
        assert_eq!(
            canonicalize_json(&json!({ "status": "timeout", "exit_code": null })),
            "{\"exit_code\":null,\"status\":\"timeout\"}"
        );
        assert_eq!(
            canonicalize_json(&json!([null, { "a": null, "b": [null, 1] }])),
            "[null,{\"a\":null,\"b\":[null,1]}]"
        );

        let key = derive_mac_key("salt123", "secret456");
        assert_eq!(key.len(), 64);
        let sig1 = compute_bridge_hmac(&key, "c1", "1700000000000", "n1", "ping", &a);
        let sig2 = compute_bridge_hmac(&key, "c1", "1700000000000", "n1", "ping", &b);
        assert!(constant_time_eq(&sig1, &sig2));
        assert!(!constant_time_eq(&sig1, "0000"));
    }
}
