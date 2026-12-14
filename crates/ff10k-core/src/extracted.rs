//! The extracted-text store (`extracted-text.json`): text recognised in images and PDFs, keyed by
//! vault path. The plugin writes it; the golden runner and the CLI read it through here.

use serde::Deserialize;

#[derive(Deserialize)]
struct Store {
    #[serde(default)]
    entries: std::collections::BTreeMap<String, Entry>,
}

#[derive(Deserialize)]
struct Entry {
    #[serde(default)]
    mtime: f64,
    #[serde(default)]
    status: String,
    #[serde(default)]
    text: String,
}

/// `(path, mtime, text)` of every entry with status `ok`, in path order; `empty` and `failed`
/// entries are skipped.
pub fn load_extracted_store(json: &str) -> Result<Vec<(String, f64, String)>, serde_json::Error> {
    let store: Store = serde_json::from_str(json)?;
    Ok(store.entries.into_iter().filter(|(_, e)| e.status == "ok").map(|(p, e)| (p, e.mtime, e.text)).collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn loads_only_ok_entries() {
        let json = r#"{"version":1,"entries":{
            "a/x.png":{"mtime":2,"size":1,"engine":"e","langs":"eng","status":"ok","text":"hello","extractedAt":3},
            "b.png":{"mtime":2,"size":1,"engine":"e","langs":"eng","status":"empty","text":"","extractedAt":3},
            "c.pdf":{"mtime":2,"size":1,"engine":"e","langs":"","status":"failed","text":"","extractedAt":3}}}"#;
        assert_eq!(load_extracted_store(json).unwrap(), vec![("a/x.png".to_string(), 2.0, "hello".to_string())]);
        assert!(load_extracted_store("{").is_err());
    }
}
